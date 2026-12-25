"""Exact Python mirror of the TypeScript real-time combat engine.

This is the server's copy of ``frontend/src/engine/realtimeEngine.ts``. It exists so a
submitted replay can be re-run tick for tick and the score recomputed: a client claim is
never trusted (``puku.md`` §5).

Fidelity rules for this module:

- integer arithmetic only, floored at every step, in the order the contract states
- randomness comes only from :func:`mulberry32_next`, whose state lives inside the
  fight state
- no clock, no globals, no I/O: every function is pure and returns the next state
- the order of operations inside one tick is fixed and mirrors the TypeScript engine
  exactly: actions, movement, timers, hero projectiles, villain, settle

Any change here that is not made in the TypeScript engine as well breaks replay
parity, and ``contracts/parity_vectors.json`` is what catches it.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any, cast

from app.services.sim_engine import (
    ABILITY_SLOTS,
    EngineError,
    calc_cap_reflect,
    calc_damage,
    calc_mitigated,
    calc_score,
    find_body_part,
    find_hero,
    find_villain,
    hero_stats_at,
    next_percent,
    perk_for,
    rank_for_score,
    villain_stats,
)
from app.services.sim_engine import _clamp_percent as clamp_percent

#: One engine event, shaped exactly like the TypeScript ``RtEvent`` objects.
Event = dict[str, Any]

#: Names this module intentionally re-exports from the shared turn-based engine.
__all__ = ["EngineError", "find_hero", "find_villain", "hero_stats_at"]


# --- Fight state -----------------------------------------------------------


@dataclass(frozen=True)
class RtHero:
    """One party member mid-fight."""

    id: str
    hero_id: str
    name: str
    tier: int
    max_hp: int
    hp: int
    atk: int
    def_: int
    spd: int
    crit: int
    energy: int
    shield: int
    reflect_pct: int
    reflect_cap: int
    cooldowns: dict[str, int]
    perk_id: str
    x: int
    y: int
    move_x: int
    move_y: int
    dash_ticks: int
    dash_x: int
    dash_y: int
    iframe_ticks: int
    guard_ticks: int
    guard_cooldown: int


@dataclass(frozen=True)
class RtTelegraph:
    """A villain attack that has been announced and has not landed yet."""

    pattern_id: str
    kind: str
    power_pct: int
    ticks_left: int
    x: int
    y: int
    half_width: int
    radius: int
    travel_ticks: int
    unblockable: bool


@dataclass(frozen=True)
class RtShot:
    """A hero ability travelling from the hero to the villain."""

    hero_id: str
    slot: str
    part_id: str
    ticks_left: int


@dataclass(frozen=True)
class RtVillain:
    """The enemy mid-fight."""

    id: str
    villain_id: str
    name: str
    max_hp: int
    hp: int
    atk: int
    def_: int
    spd: int
    crit: int
    shield: int
    armor_pips: int
    break_pips: int
    stagger_ticks: int
    rage: int
    overload_ticks: int
    weaknesses: tuple[str, ...]
    phase: int
    move_index: int
    collapse_countdown: int | None
    invulnerable: bool
    attack_timer: int
    pattern_index: int


@dataclass(frozen=True)
class RtState:
    """Everything the engine needs to resolve the next tick."""

    rules: dict[str, Any]
    seed: int
    prng: int
    villain_id: str
    difficulty_id: str
    tick: int
    heroes: tuple[RtHero, ...]
    field_index: int
    villain: RtVillain
    synergy_gauge: int
    team_up_cooldowns: dict[str, int]
    status: str
    damage_taken: bool
    pending_phase_transition: bool
    telegraph: RtTelegraph | None
    shots: tuple[RtShot, ...]
    swap_cooldown: int
    dodges: int
    guards: int


def _int(source: dict[str, Any], key: str, path: str) -> int:
    value = source[key]
    if isinstance(value, bool) or not isinstance(value, int):
        raise EngineError(f"{path}.{key} must be an integer")
    return value


def _realtime(rules: dict[str, Any]) -> dict[str, Any]:
    return cast(dict[str, Any], rules["combat"]["realtime"])


def create_rt_fight(
    rules: dict[str, Any],
    villain_id: str,
    heroes: list[dict[str, Any]],
    difficulty_id: str,
    seed: int,
) -> RtState:
    """Build the opening state for a real-time fight."""
    max_heroes = _int(rules["game"], "max_heroes_per_run", "game")
    if not 1 <= len(heroes) <= max_heroes:
        raise EngineError(f"a run takes 1..{max_heroes} heroes, got {len(heroes)}")
    if not any(entry["id"] == difficulty_id for entry in rules["difficulty"]):
        raise EngineError(f"unknown difficulty {difficulty_id}")

    villain = find_villain(rules, villain_id)
    if villain is None:
        raise EngineError(f"unknown villain {villain_id}")

    hero_rules = _realtime(rules)["hero"]
    start_x = _int(hero_rules, "start_x", "realtime.hero")
    start_y = _int(hero_rules, "start_y", "realtime.hero")

    party: list[RtHero] = []
    for index, setup in enumerate(heroes):
        hero = find_hero(rules, setup["hero_id"])
        if hero is None:
            raise EngineError(f"unknown hero {setup['hero_id']}")
        stats = hero_stats_at(hero, setup["tier"])
        party.append(
            RtHero(
                id=f"hero_{index}",
                hero_id=hero["id"],
                name=hero["name"],
                tier=_int(stats, "tier", "tier"),
                max_hp=_int(stats, "hp", "tier"),
                hp=_int(stats, "hp", "tier"),
                atk=_int(stats, "atk", "tier"),
                def_=_int(stats, "def", "tier"),
                spd=_int(stats, "spd", "tier"),
                crit=_int(stats, "crit", "tier"),
                energy=_int(rules["game"], "energy_start", "game"),
                shield=0,
                reflect_pct=0,
                reflect_cap=0,
                cooldowns={"basic": 0, "skill": 0, "ult": 0},
                perk_id=hero["s_rank_perk"]["id"],
                x=start_x,
                y=start_y,
                move_x=0,
                move_y=0,
                dash_ticks=0,
                dash_x=0,
                dash_y=0,
                iframe_ticks=0,
                guard_ticks=0,
                guard_cooldown=0,
            )
        )

    return RtState(
        rules=rules,
        seed=seed,
        prng=seed & 0xFFFFFFFF,
        villain_id=villain_id,
        difficulty_id=difficulty_id,
        tick=0,
        heroes=tuple(party),
        field_index=0,
        villain=_to_rt_villain(villain, 1, rules),
        synergy_gauge=_int(rules["combat"]["synergy"], "min", "synergy"),
        team_up_cooldowns={},
        status="ongoing",
        damage_taken=False,
        pending_phase_transition=False,
        telegraph=None,
        shots=(),
        swap_cooldown=0,
        dodges=0,
        guards=0,
    )


def _to_rt_villain(villain: dict[str, Any], phase: int, rules: dict[str, Any]) -> RtVillain:
    stats = villain_stats(villain, phase)
    max_hp = _int(villain, "hp", "villain") if villain["baron"] else _int(stats, "hp", "phase")
    return RtVillain(
        id="villain",
        villain_id=villain["id"],
        name=villain["name"],
        max_hp=max_hp,
        hp=max_hp,
        atk=_int(stats, "atk", "stats"),
        def_=_int(stats, "def", "stats"),
        spd=_int(stats, "spd", "stats"),
        crit=_int(stats, "crit", "stats"),
        shield=0,
        armor_pips=0,
        break_pips=_int(stats, "break_pips", "stats"),
        stagger_ticks=0,
        rage=0,
        overload_ticks=0,
        weaknesses=tuple(str(tag) for tag in stats["weaknesses"]),
        phase=phase,
        move_index=0,
        collapse_countdown=None,
        invulnerable=False,
        attack_timer=_int(_realtime(rules)["villain"], "attack_interval_ticks", "realtime.villain"),
        pattern_index=0,
    )


# --- Queries ---------------------------------------------------------------


def field_hero(state: RtState) -> RtHero:
    """The hero currently on the field."""
    return state.heroes[state.field_index]


def rt_ability_for(hero: RtHero, slot: str, rules: dict[str, Any]) -> dict[str, Any]:
    """The ability a hero has in a slot."""
    definition = find_hero(rules, hero.hero_id)
    if definition is None:
        raise EngineError(f"unknown hero {hero.hero_id}")
    return cast(dict[str, Any], definition["kit"][slot])


def can_cast(state: RtState, slot: str) -> bool:
    """Whether the field hero may cast this slot right now."""
    if state.status != "ongoing" or state.pending_phase_transition:
        return False
    hero = field_hero(state)
    if hero.hp <= 0 or hero.cooldowns[slot] > 0:
        return False
    return hero.energy >= _int(rt_ability_for(hero, slot, state.rules), "energy_cost", "ability")


def can_dash(state: RtState) -> bool:
    """Whether the field hero may dash right now."""
    hero = field_hero(state)
    return (
        state.status == "ongoing"
        and hero.hp > 0
        and hero.dash_ticks == 0
        and hero.iframe_ticks == 0
    )


def can_guard(state: RtState) -> bool:
    """Whether the field hero may raise a guard right now."""
    hero = field_hero(state)
    return state.status == "ongoing" and hero.hp > 0 and hero.guard_cooldown == 0


def can_rt_team_up(state: RtState, synergy_id: str) -> bool:
    """Whether a Team-Up may be fired right now."""
    team_up = state.rules["combat"]["team_up"]
    synergy = next((entry for entry in state.rules["synergies"] if entry["id"] == synergy_id), None)
    if synergy is None or state.status != "ongoing" or state.pending_phase_transition:
        return False
    if state.team_up_cooldowns.get(synergy_id, 0) > 0:
        return False
    if state.synergy_gauge < _int(team_up, "gauge_cost", "team_up"):
        return False
    if team_up["requires_full_gauge"] and state.synergy_gauge < _int(
        state.rules["combat"]["synergy"], "max", "synergy"
    ):
        return False
    present = {hero.hero_id for hero in state.heroes if hero.hp > 0}
    return all(hero_id in present for hero_id in synergy["heroes"])


def can_rt_swap(state: RtState, index: int) -> bool:
    """Whether the hero at this party index may be swapped in right now."""
    if state.status != "ongoing" or state.pending_phase_transition or state.swap_cooldown > 0:
        return False
    if not 0 <= index < len(state.heroes):
        return False
    return state.heroes[index].hp > 0 and index != state.field_index


def rt_villain_move(state: RtState) -> dict[str, Any] | None:
    """The villain's current move for a Doom phase; barons have none."""
    villain = find_villain(state.rules, state.villain.villain_id)
    if villain is None or villain["baron"]:
        return None
    phase = next((entry for entry in villain["phases"] if entry["id"] == state.villain.phase), None)
    if phase is None or not phase["moves"]:
        return None
    return cast(dict[str, Any], phase["moves"][state.villain.move_index % len(phase["moves"])])


def is_rt_broken(state: RtState) -> bool:
    """A Broken villain takes break damage and cannot start an attack."""
    return state.villain.stagger_ticks > 0


def rt_turns_taken(state: RtState) -> int:
    """Whole turns the fight has lasted, rounded up. This is what scoring reads."""
    turn_ticks = _int(_realtime(state.rules), "turn_ticks", "realtime")
    return -(-state.tick // turn_ticks)


# --- The tick --------------------------------------------------------------


def step_rt(state: RtState, actions: list[dict[str, Any]]) -> tuple[RtState, list[Event]]:
    """Advance the fight by one tick, applying this tick's actions in order."""
    if state.status != "ongoing":
        raise EngineError("the fight is over")

    events: list[Event] = []
    working = state

    for action in actions:
        working = _apply_action(working, action, events)
    working = _move_hero(working)
    working = _tick_timers(working, events)
    working = _advance_shots(working, events)
    working = _advance_villain(working, events)
    working = _settle(working, events)

    return replace(working, tick=working.tick + 1), events


# --- Actions ---------------------------------------------------------------


def _with_hero(state: RtState, hero_id: str, patch: dict[str, Any]) -> RtState:
    return replace(
        state,
        heroes=tuple(
            replace(hero, **patch) if hero.id == hero_id else hero for hero in state.heroes
        ),
    )


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, value))


def _clamp_energy(energy: int, rules: dict[str, Any]) -> int:
    return max(0, min(_int(rules["game"], "energy_max", "game"), energy))


def _apply_action(state: RtState, action: dict[str, Any], events: list[Event]) -> RtState:
    kind = action.get("kind")
    hero_rules = _realtime(state.rules)["hero"]

    if kind == "phase_complete":
        return replace(
            state,
            villain=replace(state.villain, invulnerable=False),
            pending_phase_transition=False,
        )

    if kind == "move":
        return _with_hero(
            state, field_hero(state).id, {"move_x": action["dx"], "move_y": action["dy"]}
        )

    if kind == "dash":
        if not can_dash(state):
            raise EngineError("dash is not available")
        hero = field_hero(state)
        events.append({"type": "dash_started", "hero_id": hero.id})
        return _with_hero(
            state,
            hero.id,
            {
                "dash_ticks": _int(hero_rules, "dash_ticks", "realtime.hero"),
                "dash_x": action["dx"],
                "dash_y": action["dy"],
                "iframe_ticks": _int(hero_rules, "iframe_ticks", "realtime.hero"),
            },
        )

    if kind == "guard":
        if not can_guard(state):
            raise EngineError("guard is not available")
        hero = field_hero(state)
        events.append({"type": "guard_raised", "hero_id": hero.id})
        return replace(
            _with_hero(
                state,
                hero.id,
                {
                    "guard_ticks": _int(hero_rules, "guard_ticks", "realtime.hero"),
                    "guard_cooldown": _int(hero_rules, "guard_cooldown_ticks", "realtime.hero"),
                },
            ),
            guards=state.guards + 1,
        )

    if kind == "swap":
        index = action["hero"]
        if not can_rt_swap(state, index):
            raise EngineError(f"swap to {index} is not available")
        incoming = state.heroes[index]
        outgoing = field_hero(state)
        cooldown = _int(state.rules["combat"]["hot_swap"], "cooldown_turns", "hot_swap") * _int(
            _realtime(state.rules), "turn_ticks", "realtime"
        )
        events.append({"type": "swapped", "hero_id": incoming.id})
        return replace(
            state,
            field_index=index,
            swap_cooldown=cooldown,
            heroes=tuple(
                replace(hero, x=outgoing.x, y=outgoing.y) if hero.id == incoming.id else hero
                for hero in state.heroes
            ),
        )

    if kind == "cast":
        slot = action["slot"]
        if not can_cast(state, slot):
            raise EngineError(f"cannot cast {slot}")
        hero = field_hero(state)
        ability = rt_ability_for(hero, slot, state.rules)
        part = find_body_part(state.rules, action.get("part"))
        turn_ticks = _int(_realtime(state.rules), "turn_ticks", "realtime")
        travel = _int(
            _realtime(state.rules)["projectile"], "hero_travel_ticks", "realtime.projectile"
        )
        events.append(
            {
                "type": "cast",
                "hero_id": hero.id,
                "ability_id": ability["id"],
                "part_id": part["id"],
            }
        )
        events.append({"type": "projectile_launched", "hero_id": hero.id, "ticks": travel})
        energy = hero.energy - _int(ability, "energy_cost", "ability")
        energy += _int(ability, "energy_gain", "ability")
        return replace(
            _with_hero(
                state,
                hero.id,
                {
                    "energy": _clamp_energy(energy, state.rules),
                    "cooldowns": {
                        **hero.cooldowns,
                        slot: _int(ability, "cooldown_turns", "ability") * turn_ticks,
                    },
                },
            ),
            shots=(
                *state.shots,
                RtShot(hero_id=hero.id, slot=slot, part_id=part["id"], ticks_left=travel),
            ),
        )

    if kind == "team_up":
        return _perform_team_up(state, action["synergy_id"], events)

    raise EngineError(f"unknown action kind {kind!r}")


def _perform_team_up(state: RtState, synergy_id: str, events: list[Event]) -> RtState:
    if not can_rt_team_up(state, synergy_id):
        raise EngineError(f"team-up {synergy_id} is not available")
    synergy = next(entry for entry in state.rules["synergies"] if entry["id"] == synergy_id)
    actor = field_hero(state)
    events.append({"type": "team_up_used", "synergy_id": synergy["id"], "actor_id": actor.id})
    working = state

    power_pct = synergy.get("power_pct", 0)
    if power_pct > 0:
        working = _strike_villain(
            working,
            actor,
            {
                "id": synergy["id"],
                "name": synergy["name"],
                "power_pct": power_pct,
                "cooldown_turns": synergy["cooldown_turns"],
                "energy_cost": 0,
                "energy_gain": 0,
                "break_pips": synergy.get("break_pips", 0),
                "target": "all",
            },
            find_body_part(state.rules),
            events,
        )

    shield_hp = synergy.get("shield_hp")
    if shield_hp is not None:
        working = replace(
            working,
            heroes=tuple(
                replace(hero, shield=hero.shield + shield_hp) if hero.hp > 0 else hero
                for hero in working.heroes
            ),
        )
        for hero in working.heroes:
            if hero.hp > 0:
                events.append({"type": "shield_gained", "target_id": hero.id, "amount": shield_hp})

    reflect_pct = synergy.get("reflect_pct")
    reflect_cap = synergy.get("reflect_cap")
    if reflect_pct is not None and reflect_cap is not None:
        working = replace(
            working,
            heroes=tuple(
                replace(hero, reflect_pct=reflect_pct, reflect_cap=reflect_cap)
                if hero.hp > 0 and reflect_pct > hero.reflect_pct
                else hero
                for hero in working.heroes
            ),
        )

    cost = _int(state.rules["combat"]["team_up"], "gauge_cost", "team_up")
    turn_ticks = _int(_realtime(state.rules), "turn_ticks", "realtime")
    working = replace(
        working,
        synergy_gauge=working.synergy_gauge - cost,
        team_up_cooldowns={
            **working.team_up_cooldowns,
            synergy_id: synergy["cooldown_turns"] * turn_ticks,
        },
    )
    events.append({"type": "synergy_changed", "amount": -cost, "total": working.synergy_gauge})
    return working


# --- Movement and timers ---------------------------------------------------


def _move_hero(state: RtState) -> RtState:
    hero = field_hero(state)
    hero_rules = _realtime(state.rules)["hero"]
    dashing = hero.dash_ticks > 0
    speed = (
        _int(hero_rules, "dash_speed", "realtime.hero")
        if dashing
        else _int(hero_rules, "move_speed", "realtime.hero")
    )
    dx = hero.dash_x if dashing else hero.move_x
    dy = hero.dash_y if dashing else hero.move_y

    radius = _int(hero_rules, "radius", "realtime.hero")
    x = _clamp(
        hero.x + dx * speed, radius, _int(hero_rules, "arena_width", "realtime.hero") - radius
    )
    y = _clamp(
        hero.y + dy * speed, radius, _int(hero_rules, "arena_height", "realtime.hero") - radius
    )
    if x == hero.x and y == hero.y:
        return state
    return _with_hero(state, hero.id, {"x": x, "y": y})


def _tick_timers(state: RtState, events: list[Event]) -> RtState:
    heroes: list[RtHero] = []
    for hero in state.heroes:
        if hero.guard_ticks == 1:
            events.append({"type": "guard_ended", "hero_id": hero.id})
        heroes.append(
            replace(
                hero,
                cooldowns={slot: max(0, hero.cooldowns[slot] - 1) for slot in ABILITY_SLOTS},
                dash_ticks=max(0, hero.dash_ticks - 1),
                iframe_ticks=max(0, hero.iframe_ticks - 1),
                guard_ticks=max(0, hero.guard_ticks - 1),
                guard_cooldown=max(0, hero.guard_cooldown - 1),
            )
        )

    return replace(
        state,
        heroes=tuple(heroes),
        team_up_cooldowns={
            key: max(0, value - 1) for key, value in state.team_up_cooldowns.items()
        },
        swap_cooldown=max(0, state.swap_cooldown - 1),
    )


# --- Hero projectiles ------------------------------------------------------


def _advance_shots(state: RtState, events: list[Event]) -> RtState:
    if not state.shots:
        return state

    working = state
    remaining: list[RtShot] = []

    for shot in state.shots:
        if shot.ticks_left > 1:
            remaining.append(replace(shot, ticks_left=shot.ticks_left - 1))
            continue
        hero = next((entry for entry in working.heroes if entry.id == shot.hero_id), None)
        if hero is None:
            continue
        ability = rt_ability_for(hero, shot.slot, working.rules)
        events.append({"type": "ability_landed", "hero_id": hero.id, "ability_id": ability["id"]})
        working = _strike_villain(
            working, hero, ability, find_body_part(working.rules, shot.part_id), events
        )
        working = _apply_hero_self_effects(working, hero.id, ability, events)
        working = _add_synergy(
            working,
            _int(working.rules["combat"]["synergy"]["gain_by_slot"], shot.slot, "gain_by_slot"),
            events,
        )

    return replace(working, shots=tuple(remaining))


def _strike_villain(
    state: RtState,
    actor: RtHero,
    ability: dict[str, Any],
    part: dict[str, Any],
    events: list[Event],
) -> RtState:
    perk = perk_for(state.rules, actor.hero_id)
    bonus = 0
    if is_rt_broken(state) and perk is not None:
        bonus = perk.get("crit_bonus_vs_broken", 0)
    prng, _value, crit = next_percent(state.prng, clamp_percent(actor.crit + bonus))
    working = replace(state, prng=prng)

    if working.villain.invulnerable:
        events.append(
            {
                "type": "damage_dealt",
                "actor_id": actor.id,
                "target_id": working.villain.id,
                "amount": 0,
                "crit": crit,
                "blocked_by_shield": 0,
                "body_part": part["id"],
            }
        )
        return working

    constants = working.rules["constants"]
    damage = calc_damage(
        atk=actor.atk,
        power_pct=_int(ability, "power_pct", "ability"),
        def_=working.villain.def_,
        crit=crit,
        target_broken=is_rt_broken(working),
        crit_mult_pct=_int(constants, "crit_mult_pct", "constants"),
        break_mult_pct=_int(constants, "break_mult_pct", "constants"),
        body_part_pct=_int(part, "damage_pct", "part.damage_pct"),
    )

    blocked = min(working.villain.shield, damage)
    hp_damage = damage - blocked
    villain = replace(
        working.villain,
        hp=max(0, working.villain.hp - hp_damage),
        shield=working.villain.shield - blocked,
    )

    events.append(
        {
            "type": "damage_dealt",
            "actor_id": actor.id,
            "target_id": villain.id,
            "amount": hp_damage,
            "crit": crit,
            "blocked_by_shield": blocked,
            "body_part": part["id"],
        }
    )
    if villain.hp == 0:
        events.append({"type": "combatant_down", "target_id": villain.id})

    working = replace(working, villain=villain)
    extra_pips = 0 if perk is None else perk.get("extra_break_pips", 0)
    pips = (
        _int(ability, "break_pips", "ability")
        + _int(part, "extra_break_pips", "part.extra_break_pips")
        + extra_pips
    )
    working = _add_armor_pips(working, pips, events)

    rage = working.rules["combat"]["rage"]
    return _add_rage(working, _int(rage, "gain_per_hit", "rage"), events)


def _apply_hero_self_effects(
    state: RtState, hero_id: str, ability: dict[str, Any], events: list[Event]
) -> RtState:
    working = state

    shield_hp = ability.get("shield_hp")
    if shield_hp is not None:
        caster = next(hero for hero in working.heroes if hero.id == hero_id)
        working = _with_hero(working, hero_id, {"shield": caster.shield + shield_hp})
        events.append({"type": "shield_gained", "target_id": hero_id, "amount": shield_hp})

    heal_hp = ability.get("heal_hp")
    if heal_hp is not None:
        caster = next(hero for hero in working.heroes if hero.id == hero_id)
        working = _with_hero(working, hero_id, {"hp": min(caster.max_hp, caster.hp + heal_hp)})
        events.append({"type": "healed", "target_id": hero_id, "amount": heal_hp})

    return working


# --- The villain -----------------------------------------------------------


def _advance_villain(state: RtState, events: list[Event]) -> RtState:
    working = state

    if working.villain.overload_ticks > 0:
        remaining = working.villain.overload_ticks - 1
        villain = replace(working.villain, overload_ticks=remaining)
        if remaining == 0:
            events.append({"type": "overload_ended", "target_id": villain.id})
            if working.rules["combat"]["overload"]["resets_rage"]:
                villain = replace(
                    villain, rage=_int(working.rules["combat"]["rage"], "min", "rage")
                )
        working = replace(working, villain=villain)

    if working.telegraph is not None:
        return _advance_telegraph(working, events)

    if working.villain.stagger_ticks > 0:
        remaining = working.villain.stagger_ticks - 1
        if remaining == 0:
            events.append({"type": "stagger_ended", "target_id": working.villain.id})
        return replace(working, villain=replace(working.villain, stagger_ticks=remaining))

    if working.pending_phase_transition:
        return working

    timer = working.villain.attack_timer - 1
    if timer > 0:
        return replace(working, villain=replace(working.villain, attack_timer=timer))

    return _start_telegraph(working, events)


def _start_telegraph(state: RtState, events: list[Event]) -> RtState:
    hero = field_hero(state)
    patterns = _realtime(state.rules)["patterns"]
    pattern = patterns[state.villain.pattern_index % len(patterns)]

    move = rt_villain_move(state)
    collapse = state.rules["combat"]["beyonder_collapse"]
    is_collapse = move is not None and move["id"] == collapse["move_id"]
    power = (
        _int(state.rules["combat"]["villain_attack"], "baron_power_pct", "villain_attack")
        if move is None
        else _int(move, "power_pct", "move")
    )
    villain_rules = _realtime(state.rules)["villain"]

    villain = replace(
        state.villain,
        attack_timer=_int(villain_rules, "attack_interval_ticks", "realtime.villain"),
        pattern_index=state.villain.pattern_index + 1,
        move_index=state.villain.move_index if move is None else state.villain.move_index + 1,
    )

    if is_collapse:
        return _start_collapse(replace(state, villain=villain), events)

    telegraph = RtTelegraph(
        pattern_id=pattern["id"],
        kind=pattern["kind"],
        power_pct=power,
        ticks_left=_int(pattern, "telegraph_ticks", "pattern"),
        x=hero.x,
        y=hero.y,
        half_width=pattern.get("half_width", 0),
        radius=pattern.get("radius", 0),
        travel_ticks=pattern.get("travel_ticks", 0),
        unblockable=False,
    )
    events.append(
        {
            "type": "telegraph_started",
            "pattern_id": telegraph.pattern_id,
            "kind": telegraph.kind,
            "ticks": telegraph.ticks_left,
        }
    )
    return replace(state, villain=villain, telegraph=telegraph)


def _start_collapse(state: RtState, events: list[Event]) -> RtState:
    hero = field_hero(state)
    villain_rules = _realtime(state.rules)["villain"]
    patterns = _realtime(state.rules)["patterns"]
    widest = max((pattern.get("radius", 0) for pattern in patterns), default=0)

    if state.villain.collapse_countdown is None:
        ticks = _int(villain_rules, "collapse_countdown_ticks", "realtime.villain")
        events.append({"type": "collapse_announced", "ticks": ticks})
        return replace(state, villain=replace(state.villain, collapse_countdown=ticks))

    move = rt_villain_move(state)
    power = (
        _int(state.rules["combat"]["villain_attack"], "baron_power_pct", "villain_attack")
        if move is None
        else _int(move, "power_pct", "move")
    )
    telegraph = RtTelegraph(
        pattern_id=state.rules["combat"]["beyonder_collapse"]["move_id"],
        kind="slam",
        power_pct=power,
        ticks_left=state.villain.collapse_countdown,
        x=hero.x,
        y=hero.y,
        half_width=0,
        radius=widest,
        travel_ticks=0,
        unblockable=True,
    )
    events.append(
        {
            "type": "telegraph_started",
            "pattern_id": telegraph.pattern_id,
            "kind": telegraph.kind,
            "ticks": telegraph.ticks_left,
        }
    )
    return replace(
        state,
        villain=replace(state.villain, collapse_countdown=None),
        telegraph=telegraph,
    )


def _advance_telegraph(state: RtState, events: list[Event]) -> RtState:
    telegraph = state.telegraph
    if telegraph is None:
        return state

    if telegraph.ticks_left > 1:
        ticks_left = telegraph.ticks_left - 1
        if telegraph.pattern_id == state.rules["combat"]["beyonder_collapse"]["move_id"]:
            events.append({"type": "collapse_countdown", "ticks_left": ticks_left})
        return replace(state, telegraph=replace(telegraph, ticks_left=ticks_left))

    if telegraph.kind == "volley" and telegraph.travel_ticks > 0:
        events.append({"type": "villain_projectile_launched", "ticks": telegraph.travel_ticks})
        return replace(state, telegraph=replace(telegraph, ticks_left=telegraph.travel_ticks))

    return _resolve_attack(state, telegraph, events)


def _within_radius(x: int, y: int, cx: int, cy: int, radius: int) -> bool:
    dx = x - cx
    dy = y - cy
    return dx * dx + dy * dy <= radius * radius


def _last_damage_to(target_id: str, events: list[Event]) -> int:
    for event in reversed(events):
        if event["type"] == "damage_dealt" and event["target_id"] == target_id:
            return cast(int, event["amount"])
    return 0


def _resolve_attack(state: RtState, telegraph: RtTelegraph, events: list[Event]) -> RtState:
    hero = field_hero(state)
    events.append(
        {"type": "attack_landed", "pattern_id": telegraph.pattern_id, "kind": telegraph.kind}
    )

    in_zone = (
        abs(hero.y - telegraph.y) <= telegraph.half_width
        if telegraph.kind == "beam"
        else _within_radius(hero.x, hero.y, telegraph.x, telegraph.y, telegraph.radius)
    )

    if not in_zone:
        events.append({"type": "dodged", "target_id": hero.id, "reason": "zone"})
        return replace(state, telegraph=None, dodges=state.dodges + 1)
    if hero.iframe_ticks > 0:
        events.append({"type": "dodged", "target_id": hero.id, "reason": "iframe"})
        return replace(state, telegraph=None, dodges=state.dodges + 1)

    worked = _villain_hit(
        state,
        hero,
        telegraph.power_pct,
        telegraph.unblockable,
        telegraph.kind == "beam",
        events,
    )

    if telegraph.pattern_id == state.rules["combat"]["beyonder_collapse"]["move_id"]:
        events.append({"type": "collapse_resolved", "damage": _last_damage_to(hero.id, events)})

    return replace(worked, telegraph=None)


def _villain_hit(
    state: RtState,
    target: RtHero,
    power_pct: int,
    unblockable: bool,
    beam: bool,
    events: list[Event],
) -> RtState:
    prng, _value, crit = next_percent(state.prng, clamp_percent(state.villain.crit))
    working = replace(state, prng=prng)

    effective_power = power_pct
    if working.villain.overload_ticks > 0:
        overload = working.rules["combat"]["overload"]
        effective_power = power_pct * _int(overload, "power_pct", "overload") // 100

    constants = working.rules["constants"]
    damage = calc_damage(
        atk=working.villain.atk,
        power_pct=effective_power,
        def_=target.def_,
        crit=crit,
        target_broken=False,
        crit_mult_pct=_int(constants, "crit_mult_pct", "constants"),
        break_mult_pct=_int(constants, "break_mult_pct", "constants"),
    )

    guarded = target.guard_ticks > 0
    mitigation = _int(_realtime(working.rules)["hero"], "guard_mitigation_pct", "realtime.hero")
    after_guard = damage * (100 - mitigation) // 100 if guarded else damage
    blocked = 0 if unblockable else min(target.shield, after_guard)
    hp_damage = after_guard - blocked
    if guarded:
        events.append({"type": "guarded", "target_id": target.id, "amount": damage - after_guard})

    hero = replace(target, hp=max(0, target.hp - hp_damage), shield=target.shield - blocked)
    events.append(
        {
            "type": "damage_dealt",
            "actor_id": working.villain.id,
            "target_id": target.id,
            "amount": hp_damage,
            "crit": crit,
            "blocked_by_shield": blocked,
        }
    )
    if hero.hp == 0:
        events.append({"type": "combatant_down", "target_id": hero.id})

    villain = working.villain
    perk = perk_for(working.rules, target.hero_id)
    beam_reflect = 0
    if guarded and beam:
        beam_reflect = _int(working.rules["combat"]["defense"], "beam_reflect_pct", "defense")
    guard_reflect = 0
    if guarded:
        guard_reflect = _int(_realtime(working.rules)["hero"], "guard_reflect_pct", "realtime.hero")

    reflect_pct = target.reflect_pct + beam_reflect + guard_reflect
    reflect_cap = max(target.reflect_cap, 0)
    if perk is not None:
        reflect_pct += perk.get("reflect_pct", 0)
        reflect_cap = max(reflect_cap, perk.get("reflect_cap", 0))
    if beam_reflect > 0:
        reflect_cap = max(
            reflect_cap, _int(working.rules["combat"]["defense"], "beam_reflect_cap", "defense")
        )

    if reflect_pct > 0 and not villain.invulnerable:
        reflected = calc_cap_reflect(calc_mitigated(damage, target.def_), reflect_pct, reflect_cap)
        if reflected > 0:
            villain = replace(villain, hp=max(0, villain.hp - reflected))
            events.append({"type": "reflected", "target_id": villain.id, "amount": reflected})

    working = replace(
        working,
        heroes=tuple(hero if entry.id == target.id else entry for entry in working.heroes),
        villain=villain,
        damage_taken=working.damage_taken or hp_damage > 0,
    )

    if hero.hp == 0:
        rage = working.rules["combat"]["rage"]
        working = _add_rage(working, _int(rage, "gain_per_ally_down", "rage"), events)
    return working


# --- Gauges ----------------------------------------------------------------


def _add_armor_pips(state: RtState, amount: int, events: list[Event]) -> RtState:
    if amount <= 0 or state.villain.hp <= 0:
        return state

    armor = state.rules["combat"]["armor_break"]
    total = state.villain.armor_pips + amount
    events.append(
        {
            "type": "armor_pips_added",
            "target_id": state.villain.id,
            "amount": amount,
            "total": min(total, state.villain.break_pips),
        }
    )

    if total < state.villain.break_pips:
        return replace(state, villain=replace(state.villain, armor_pips=total))

    events.append({"type": "armor_broken", "target_id": state.villain.id})

    delay = _int(armor, "delay_collapse_on_break", "armor_break") * _int(
        _realtime(state.rules), "turn_ticks", "realtime"
    )
    countdown = state.villain.collapse_countdown
    if countdown is not None and delay > 0:
        countdown += delay
        events.append({"type": "collapse_delayed", "ticks_left": countdown})

    return replace(
        state,
        villain=replace(
            state.villain,
            armor_pips=0 if armor["pips_reset_on_break"] else total,
            stagger_ticks=_int(
                _realtime(state.rules)["villain"], "stagger_ticks", "realtime.villain"
            ),
            collapse_countdown=countdown,
        ),
        # A break cancels whatever the villain was winding up.
        telegraph=None,
    )


def _add_rage(state: RtState, amount: int, events: list[Event]) -> RtState:
    rage_rules = state.rules["combat"]["rage"]
    rage_max = _int(rage_rules, "max", "rage")
    total = min(rage_max, state.villain.rage + amount)
    if total == state.villain.rage:
        return state
    events.append(
        {"type": "rage_changed", "target_id": state.villain.id, "amount": amount, "total": total}
    )

    if total < rage_max:
        return replace(state, villain=replace(state.villain, rage=total))

    events.append({"type": "overload_started", "target_id": state.villain.id})
    return replace(
        state,
        villain=replace(
            state.villain,
            rage=total,
            overload_ticks=_int(
                _realtime(state.rules)["villain"], "overload_ticks", "realtime.villain"
            ),
        ),
    )


def _add_synergy(state: RtState, amount: int, events: list[Event]) -> RtState:
    gauge = state.rules["combat"]["synergy"]
    total = min(
        _int(gauge, "max", "synergy"),
        max(_int(gauge, "min", "synergy"), state.synergy_gauge + amount),
    )
    if total == state.synergy_gauge:
        return state
    events.append({"type": "synergy_changed", "amount": amount, "total": total})
    return replace(state, synergy_gauge=total)


# --- End of fight ----------------------------------------------------------


def _phase_count(state: RtState) -> int:
    villain = find_villain(state.rules, state.villain.villain_id)
    if villain is None or villain["baron"]:
        return 1
    return len(villain["phases"])


def _settle(state: RtState, events: list[Event]) -> RtState:
    working = state

    if working.villain.hp == 0 and working.villain.phase < _phase_count(working):
        villain = find_villain(working.rules, working.villain.villain_id)
        if villain is not None and not villain["baron"]:
            next_phase = working.villain.phase + 1
            stats = villain_stats(villain, next_phase)
            invulnerable = working.rules["gates"]["doom_phase_transition"][
                "invulnerable_during_transition"
            ]
            events.append({"type": "phase_transition_started", "phase": next_phase})
            working = replace(
                working,
                villain=replace(
                    working.villain,
                    phase=next_phase,
                    max_hp=_int(stats, "hp", "phase"),
                    hp=_int(stats, "hp", "phase"),
                    atk=_int(stats, "atk", "phase"),
                    def_=_int(stats, "def", "phase"),
                    spd=_int(stats, "spd", "phase"),
                    crit=_int(stats, "crit", "phase"),
                    break_pips=_int(stats, "break_pips", "phase"),
                    weaknesses=tuple(str(tag) for tag in stats["weaknesses"]),
                    armor_pips=0,
                    stagger_ticks=0,
                    move_index=0,
                    collapse_countdown=None,
                    invulnerable=invulnerable,
                    attack_timer=_int(
                        _realtime(working.rules)["villain"],
                        "attack_interval_ticks",
                        "realtime.villain",
                    ),
                ),
                pending_phase_transition=invulnerable,
                telegraph=None,
            )
            events.append({"type": "phase_changed", "phase": next_phase})

    if working.villain.hp == 0:
        events.append({"type": "fight_ended", "status": "won"})
        return replace(working, status="won")

    if all(hero.hp == 0 for hero in working.heroes):
        events.append({"type": "fight_ended", "status": "lost"})
        return replace(working, status="lost")

    return working


# --- Scoring ---------------------------------------------------------------


def score_rt_fight(state: RtState) -> dict[str, Any]:
    """Return ``{score, assist_score, rank}`` for a won real-time fight."""
    if state.status != "won":
        raise EngineError("only a won fight can be scored")
    villain = find_villain(state.rules, state.villain.villain_id)
    if villain is None:
        raise EngineError(f"unknown villain {state.villain.villain_id}")
    difficulty = next(
        (entry for entry in state.rules["difficulty"] if entry["id"] == state.difficulty_id), None
    )
    if difficulty is None:
        raise EngineError(f"unknown difficulty {state.difficulty_id}")

    scoring = state.rules["scoring"]
    score = calc_score(
        base_points=_int(scoring, "base_points", "scoring"),
        par_turns=_int(villain, "par_turns", "villain"),
        turns_taken=rt_turns_taken(state),
        no_damage=not state.damage_taken,
        difficulty_pct=_int(difficulty, "multiplier_pct", "difficulty"),
        points_per_turn_saved=_int(scoring, "points_per_turn_saved", "scoring"),
        par_bonus=_int(scoring, "par_bonus", "scoring"),
        no_damage_bonus=_int(scoring, "no_damage_bonus", "scoring"),
    )

    return {
        "score": score,
        "assist_score": score * _int(scoring, "assist_mult_pct", "scoring") // 100,
        "rank": rank_for_score(score, scoring["rank_cutoffs"]),
    }


__all__ = [
    "Event",
    "RtHero",
    "RtShot",
    "RtState",
    "RtTelegraph",
    "RtVillain",
    "can_cast",
    "can_dash",
    "can_guard",
    "can_rt_swap",
    "can_rt_team_up",
    "create_rt_fight",
    "field_hero",
    "is_rt_broken",
    "rt_turns_taken",
    "rt_villain_move",
    "score_rt_fight",
    "step_rt",
]
