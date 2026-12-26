"""Exact Python mirror of the TypeScript real-time duel engine.

This is the server's copy of ``frontend/src/engine/realtimeEngine.ts``. It exists so a
submitted replay can be re-run tick for tick and the score recomputed: a client claim is
never trusted (``puku.md`` §5).

Fidelity rules for this module:

- integer arithmetic only, floored at every step, in the order the contract states
- randomness comes only from :func:`next_percent`, whose state lives inside the fight state
- no clock, no globals, no I/O: every function is pure and returns the next state
- the order of operations inside one tick is fixed and mirrors the TypeScript engine
  exactly: actions, timers, entry strike, hero attacks, villain, settle

Any change here that is not made in the TypeScript engine as well breaks replay parity,
and ``contracts/rt_parity_vectors.json`` is what catches it.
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
    create_prng,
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
    """The one hero in the duel."""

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
    charges: dict[str, int]
    attack_levels: dict[str, int]
    perk_id: str
    side: str
    x: int
    y: int
    jump_ticks: int
    #: Ticks until the hero may start another cast.
    cast_lock: int
    crouching: bool
    tools: tuple[str, ...]
    upgrades: tuple[str, ...]


@dataclass(frozen=True)
class RtTelegraph:
    """A villain attack that has been announced and has not landed yet."""

    pattern_id: str
    kind: str
    power_pct: int
    ticks_left: int
    total_ticks: int
    x: int
    y: int
    half_width: int
    radius: int
    travel_ticks: int
    launched: bool
    unblockable: bool


@dataclass(frozen=True)
class RtShot:
    """A hero ability travelling from the hero to the villain."""

    hero_id: str
    slot: str
    part_id: str
    ticks_left: int
    total_ticks: int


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
    stun_ticks: int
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
    hero: RtHero
    villain: RtVillain
    status: str
    damage_taken: bool
    pending_phase_transition: bool
    entry_attack_pending: bool
    telegraph: RtTelegraph | None
    shots: tuple[RtShot, ...]
    dodges: int
    jumps: int
    crouches: int
    casts: int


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
    """Build the opening state of a duel."""
    if len(heroes) != 1:
        raise EngineError(f"a duel takes exactly 1 hero, got {len(heroes)}")
    if not any(entry["id"] == difficulty_id for entry in rules["difficulty"]):
        raise EngineError(f"unknown difficulty {difficulty_id}")

    villain = find_villain(rules, villain_id)
    if villain is None:
        raise EngineError(f"unknown villain {villain_id}")

    setup = heroes[0]
    hero = find_hero(rules, setup["hero_id"])
    if hero is None:
        raise EngineError(f"unknown hero {setup['hero_id']}")

    store = rules["progression"]["store"]
    tools = tuple(str(tool) for tool in setup.get("tools", []))
    if len(tools) > int(store["tools_per_fight"]):
        raise EngineError(f"a hero carries at most {store['tools_per_fight']} tools")
    known_tools = {str(entry["id"]) for entry in store["tools"]}
    for tool_id in tools:
        if tool_id not in known_tools:
            raise EngineError(f"unknown tool {tool_id}")
    upgrades = tuple(str(upgrade) for upgrade in setup.get("upgrades", []))
    known_upgrades = {str(entry["id"]) for entry in store["upgrades"]}
    for upgrade_id in upgrades:
        if upgrade_id not in known_upgrades:
            raise EngineError(f"unknown upgrade {upgrade_id}")

    entry = _realtime(rules)["entry"]
    side = str(setup.get("side", entry["default_side"]))
    if side not in [str(value) for value in entry["sides"]]:
        raise EngineError(f"unknown entry side {side}")

    return RtState(
        rules=rules,
        seed=seed,
        prng=create_prng(seed),
        villain_id=villain_id,
        difficulty_id=difficulty_id,
        tick=0,
        hero=_to_rt_hero(hero, setup, side, entry, tools, upgrades, rules),
        villain=_to_rt_villain(villain, 1, rules),
        status="ongoing",
        damage_taken=False,
        pending_phase_transition=False,
        entry_attack_pending=True,
        telegraph=None,
        shots=(),
        dodges=0,
        jumps=0,
        crouches=0,
        casts=0,
    )


def _upgrade_total(rules: dict[str, Any], owned: tuple[str, ...], effect: str) -> int:
    """The sum of every owned upgrade with this effect."""
    total = 0
    for upgrade_id in owned:
        for entry in rules["progression"]["store"]["upgrades"]:
            if entry["id"] == upgrade_id and entry["effect"] == effect:
                total += int(entry["amount"])
    return total


def _to_rt_hero(
    hero: dict[str, Any],
    setup: dict[str, Any],
    side: str,
    entry: dict[str, Any],
    tools: tuple[str, ...],
    upgrades: tuple[str, ...],
    rules: dict[str, Any],
) -> RtHero:
    stats = hero_stats_at(hero, setup["tier"])
    attack_levels = _validate_attack_levels(hero, setup.get("attack_levels"))
    max_hp = int(stats["hp"]) * (100 + _upgrade_total(rules, upgrades, "hp_pct")) // 100
    return RtHero(
        id="hero_0",
        hero_id=hero["id"],
        name=hero["name"],
        tier=_int(stats, "tier", "tier"),
        max_hp=max_hp,
        hp=max_hp,
        atk=int(stats["atk"]) * (100 + _upgrade_total(rules, upgrades, "atk_pct")) // 100,
        def_=int(stats["def"]) * (100 + _upgrade_total(rules, upgrades, "def_pct")) // 100,
        spd=_int(stats, "spd", "tier"),
        crit=_int(stats, "crit", "tier") + _upgrade_total(rules, upgrades, "crit_pct"),
        energy=_int(rules["game"], "energy_start", "game"),
        shield=0,
        reflect_pct=0,
        reflect_cap=0,
        cooldowns={"basic": 0, "skill": 0, "ult": 0},
        charges={slot: _int(hero["kit"][slot], "charges", "ability") for slot in ABILITY_SLOTS},
        attack_levels=attack_levels,
        perk_id=hero["s_rank_perk"]["id"],
        side=side,
        x=_int(entry["hero_x"], side, "entry.hero_x"),
        y=_int(entry, "hero_y", "entry"),
        jump_ticks=0,
        cast_lock=0,
        crouching=False,
        tools=tools,
        upgrades=upgrades,
    )


def _validate_attack_levels(hero: dict[str, Any], supplied: Any) -> dict[str, int]:
    """Every attack starts at level one unless the authorized setup names a level."""
    if supplied is None:
        supplied = {}
    if not isinstance(supplied, dict):
        raise EngineError("attack_levels must be an object")
    unknown = set(supplied) - set(ABILITY_SLOTS)
    if unknown:
        raise EngineError(f"unknown attack level slot {sorted(unknown)[0]}")
    levels: dict[str, int] = {}
    for slot in ABILITY_SLOTS:
        level = supplied.get(slot, 1)
        maximum = _int(hero["kit"][slot], "max_level", "ability")
        if not isinstance(level, int) or isinstance(level, bool) or level < 1 or level > maximum:
            raise EngineError(f"attack level {level!r} is outside {slot}'s 1..{maximum}")
        levels[slot] = level
    return levels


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
        stun_ticks=0,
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
    """The hero on the field. There is exactly one."""
    return state.hero


def rt_ability_for(hero: RtHero, slot: str, rules: dict[str, Any]) -> dict[str, Any]:
    """The ability the hero has in a slot."""
    definition = find_hero(rules, hero.hero_id)
    if definition is None:
        raise EngineError(f"unknown hero {hero.hero_id}")
    return cast(dict[str, Any], definition["kit"][slot])


def rt_ability_power(hero: RtHero, ability: dict[str, Any], slot: str) -> int:
    """Base power increased by the attack's authorized level using integer floor division."""
    level = hero.attack_levels[slot]
    return (
        _int(ability, "power_pct", "ability")
        * (100 + (level - 1) * _int(ability, "level_power_bonus_pct", "ability"))
        // 100
    )


def rt_tool_for(state: RtState, tool_id: str) -> dict[str, Any] | None:
    """The tool the hero carries, or None when it does not carry it."""
    if tool_id not in state.hero.tools:
        return None
    for tool in state.rules["progression"]["store"]["tools"]:
        if tool["id"] == tool_id:
            return cast(dict[str, Any], tool)
    return None


def can_cast(state: RtState, slot: str) -> bool:
    """Whether the hero may cast this slot right now."""
    if state.status != "ongoing" or state.pending_phase_transition:
        return False
    hero = state.hero
    if hero.hp <= 0 or hero.cast_lock > 0 or hero.cooldowns[slot] > 0 or hero.charges[slot] <= 0:
        return False
    return hero.energy >= _int(rt_ability_for(hero, slot, state.rules), "energy_cost", "ability")


def can_jump(state: RtState) -> bool:
    """Whether the hero may jump right now."""
    return state.status == "ongoing" and state.hero.hp > 0 and state.hero.jump_ticks == 0


def can_crouch(state: RtState, active: bool) -> bool:
    """Whether the hero may take or leave a crouch right now."""
    return (
        state.status == "ongoing"
        and state.hero.hp > 0
        and state.hero.jump_ticks == 0
        and state.hero.crouching != active
    )


def can_use_tool(state: RtState, tool_id: str) -> bool:
    """Whether the hero may spend this tool right now."""
    if state.status != "ongoing" or state.hero.hp <= 0:
        return False
    return rt_tool_for(state, tool_id) is not None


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
    """A Broken villain takes break damage. It still attacks."""
    return state.villain.stagger_ticks > 0


def rt_turns_taken(state: RtState) -> int:
    """Whole turns the fight has lasted, rounded up. This is what scoring reads."""
    turn_ticks = _int(_realtime(state.rules), "turn_ticks", "realtime")
    return -(-state.tick // turn_ticks)


def posture_avoids(rules: dict[str, Any], hero: RtHero, kind: str) -> str | None:
    """The posture that avoids an attack of this kind, or None."""
    postures = _realtime(rules)["postures"]
    if hero.jump_ticks > 0 and kind in postures["jump_avoids"]:
        return "jump"
    if hero.crouching and kind in postures["crouch_avoids"]:
        return "crouch"
    return None


# --- The tick --------------------------------------------------------------


def step_rt(state: RtState, actions: list[dict[str, Any]]) -> tuple[RtState, list[Event]]:
    """Advance the fight by one tick, applying this tick's actions in order."""
    if state.status != "ongoing":
        raise EngineError("the fight is over")

    events: list[Event] = []
    working = state

    for action in actions:
        working = _apply_action(working, action, events)
    working = _tick_timers(working, events)
    working = _resolve_entry_attack(working, events)
    working = _advance_shots(working, events)
    working = _advance_villain(working, events)
    working = _settle(working, events)

    return replace(working, tick=working.tick + 1), events


# --- Actions ---------------------------------------------------------------


def _apply_action(state: RtState, action: dict[str, Any], events: list[Event]) -> RtState:
    kind = action.get("kind")

    if kind == "phase_complete":
        return replace(
            state,
            villain=replace(state.villain, invulnerable=False),
            pending_phase_transition=False,
        )

    if kind == "jump":
        if not can_jump(state):
            raise EngineError("jump is not available")
        events.append({"type": "jump_started", "hero_id": state.hero.id})
        return replace(
            state,
            hero=replace(
                state.hero,
                jump_ticks=_int(_realtime(state.rules)["hero"], "jump_ticks", "realtime.hero"),
                crouching=False,
            ),
            jumps=state.jumps + 1,
        )

    if kind == "crouch":
        active = action["active"]
        if not isinstance(active, bool):
            raise EngineError("crouch.active must be a boolean")
        if not can_crouch(state, active):
            raise EngineError("crouch is not available")
        events.append({"type": "crouch_changed", "hero_id": state.hero.id, "active": active})
        return replace(
            state,
            hero=replace(state.hero, crouching=active),
            crouches=state.crouches + (1 if active else 0),
        )

    if kind == "cast":
        slot = action["slot"]
        if not can_cast(state, slot):
            raise EngineError(f"cannot cast {slot}")
        hero = state.hero
        ability = rt_ability_for(hero, slot, state.rules)
        part = find_body_part(state.rules, action.get("part"))
        travel = _int(ability, "travel_ticks", "ability")
        events.append(
            {
                "type": "cast",
                "hero_id": hero.id,
                "ability_id": ability["id"],
                "archetype": ability["archetype"],
                "part_id": part["id"],
            }
        )
        events.append({"type": "projectile_launched", "hero_id": hero.id, "ticks": travel})
        charges = hero.charges[slot] - 1
        if charges == 0:
            events.append(
                {
                    "type": "attack_reload_started",
                    "hero_id": hero.id,
                    "slot": slot,
                    "ticks": _int(ability, "reload_ticks", "ability"),
                }
            )
        energy = hero.energy - _int(ability, "energy_cost", "ability")
        energy += _int(ability, "energy_gain", "ability")
        return replace(
            state,
            hero=replace(
                hero,
                energy=_clamp_energy(energy, state.rules),
                charges={**hero.charges, slot: charges},
                # The magazine refills as one unit, so the whole reload starts on the last charge.
                cooldowns={
                    **hero.cooldowns,
                    slot: _int(ability, "reload_ticks", "ability") if charges == 0 else 0,
                },
                # Every cast starts the same lock, so no slot can be chained into a stream.
                cast_lock=_int(
                    _realtime(state.rules)["hero"], "cast_interval_ticks", "realtime.hero"
                ),
            ),
            shots=(
                *state.shots,
                RtShot(
                    hero_id=hero.id,
                    slot=slot,
                    part_id=part["id"],
                    ticks_left=travel,
                    total_ticks=travel,
                ),
            ),
            casts=state.casts + 1,
        )

    if kind == "tool":
        return _use_tool(state, action["tool_id"], events)

    raise EngineError(f"unknown action kind {kind!r}")


def _clamp_energy(energy: int, rules: dict[str, Any]) -> int:
    return max(0, min(_int(rules["game"], "energy_max", "game"), energy))


def _use_tool(state: RtState, tool_id: str, events: list[Event]) -> RtState:
    tool = rt_tool_for(state, tool_id)
    if not can_use_tool(state, tool_id) or tool is None:
        raise EngineError(f"tool {tool_id} is not available")
    hero = state.hero
    events.append(
        {"type": "tool_used", "hero_id": hero.id, "tool_id": tool["id"], "effect": tool["effect"]}
    )
    spent = replace(state, hero=replace(hero, tools=tuple(t for t in hero.tools if t != tool_id)))
    amount = _int(tool, "amount", "tool")
    effect = tool["effect"]

    if effect == "heal_pct":
        healed = min(hero.max_hp, hero.hp + hero.max_hp * amount // 100)
        events.append({"type": "healed", "target_id": hero.id, "amount": healed - hero.hp})
        return replace(spent, hero=replace(spent.hero, hp=healed))
    if effect == "shield_hp":
        events.append({"type": "shield_gained", "target_id": hero.id, "amount": amount})
        return replace(spent, hero=replace(spent.hero, shield=hero.shield + amount))
    if effect == "stun_ticks":
        # A stun cancels whatever the villain was winding up.
        return replace(spent, villain=replace(spent.villain, stun_ticks=amount), telegraph=None)
    if effect == "strike_pct":
        return _strike_villain(
            spent,
            spent.hero,
            {
                "id": tool["id"],
                "name": tool["name"],
                "archetype": "blast",
                "travel_ticks": 0,
                "power_pct": amount,
                "cooldown_turns": 0,
                "energy_cost": 0,
                "energy_gain": 0,
                "break_pips": 0,
                "target": "single",
                "pierce_shield": True,
            },
            find_body_part(state.rules),
            events,
        )
    raise EngineError(f"tool {tool_id} has no fight effect")


# --- Timers ----------------------------------------------------------------


def _tick_timers(state: RtState, events: list[Event]) -> RtState:
    cooldowns = {slot: max(0, state.hero.cooldowns[slot] - 1) for slot in ABILITY_SLOTS}
    charges = dict(state.hero.charges)
    for slot in ABILITY_SLOTS:
        if state.hero.cooldowns[slot] > 0 and cooldowns[slot] == 0:
            ability = rt_ability_for(state.hero, slot, state.rules)
            charges[slot] = _int(ability, "charges", "ability")
            events.append({"type": "attack_reloaded", "hero_id": state.hero.id, "slot": slot})
    hero = replace(
        state.hero,
        cooldowns=cooldowns,
        charges=charges,
        jump_ticks=max(0, state.hero.jump_ticks - 1),
        cast_lock=max(0, state.hero.cast_lock - 1),
    )

    villain = state.villain
    if villain.stagger_ticks > 0:
        remaining = villain.stagger_ticks - 1
        if remaining == 0:
            events.append({"type": "stagger_ended", "target_id": villain.id})
        villain = replace(villain, stagger_ticks=remaining)
    if villain.stun_ticks > 0:
        remaining = villain.stun_ticks - 1
        if remaining == 0:
            events.append({"type": "stun_ended", "target_id": villain.id})
        villain = replace(villain, stun_ticks=remaining)

    return replace(state, hero=hero, villain=villain)


# --- The entry strike ------------------------------------------------------


def _resolve_entry_attack(state: RtState, events: list[Event]) -> RtState:
    """Entering the villain's side is an attack that lands a fixed number of ticks in."""
    entry = _realtime(state.rules)["entry"]
    if not state.entry_attack_pending or state.tick < _int(entry, "entry_attack_ticks", "entry"):
        return state

    part = find_body_part(state.rules, entry["entry_attack_part"][state.hero.side])
    events.append(
        {
            "type": "entry_attack_landed",
            "hero_id": state.hero.id,
            "side": state.hero.side,
            "part_id": part["id"],
        }
    )
    working = replace(state, entry_attack_pending=False)
    return _strike_villain(
        working,
        working.hero,
        {
            "id": "entry_strike",
            "name": "Entry Strike",
            "archetype": "melee",
            "travel_ticks": 0,
            "power_pct": _int(entry, "entry_attack_power_pct", "entry"),
            "cooldown_turns": 0,
            "energy_cost": 0,
            "energy_gain": 0,
            "break_pips": _int(entry, "entry_attack_break_pips", "entry"),
            "target": "single",
        },
        part,
        events,
    )


# --- Hero attacks ----------------------------------------------------------


def _advance_shots(state: RtState, events: list[Event]) -> RtState:
    if not state.shots:
        return state

    working = state
    remaining: list[RtShot] = []

    for shot in state.shots:
        if shot.ticks_left > 1:
            remaining.append(replace(shot, ticks_left=shot.ticks_left - 1))
            continue
        base_ability = rt_ability_for(working.hero, shot.slot, working.rules)
        ability = {
            **base_ability,
            "power_pct": rt_ability_power(working.hero, base_ability, shot.slot),
        }
        part = find_body_part(working.rules, shot.part_id)
        strikes = int(ability.get("strikes", 1))
        events.append(
            {
                "type": "ability_landed",
                "hero_id": working.hero.id,
                "ability_id": ability["id"],
                "strikes": strikes,
            }
        )
        # A multi-strike ability splits its power between its strikes, and only the first
        # one carries the armor damage, so a ricochet wears the armor down once.
        strike_power = _int(ability, "power_pct", "ability") // strikes
        for index in range(strikes):
            strike = (
                ability if index == 0 else {**ability, "power_pct": strike_power, "break_pips": 0}
            )
            working = _strike_villain(working, working.hero, strike, part, events)
        working = _apply_hero_self_effects(working, ability, events)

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

    blocked = 0 if ability.get("pierce_shield") else min(working.villain.shield, damage)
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
    state: RtState, ability: dict[str, Any], events: list[Event]
) -> RtState:
    working = state

    shield_hp = ability.get("shield_hp")
    if shield_hp is not None:
        hero = replace(working.hero, shield=working.hero.shield + shield_hp)
        working = replace(working, hero=hero)
        events.append({"type": "shield_gained", "target_id": working.hero.id, "amount": shield_hp})

    heal_hp = ability.get("heal_hp")
    if heal_hp is not None:
        healed = min(working.hero.max_hp, working.hero.hp + heal_hp)
        working = replace(working, hero=replace(working.hero, hp=healed))
        events.append({"type": "healed", "target_id": working.hero.id, "amount": heal_hp})

    return working


# --- The villain -----------------------------------------------------------


def _advance_villain(state: RtState, events: list[Event]) -> RtState:
    """The villain's own clock. Nothing the hero does pauses it but an EMP stun."""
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

    # A telegraph already in the air resolves before a new one can start.
    if working.telegraph is not None:
        return _advance_telegraph(working, events)

    if working.villain.stun_ticks > 0 or working.pending_phase_transition:
        return working

    timer = working.villain.attack_timer - 1
    if timer > 0:
        return replace(working, villain=replace(working.villain, attack_timer=timer))

    return _start_telegraph(working, events)


def _start_telegraph(state: RtState, events: list[Event]) -> RtState:
    hero = state.hero
    patterns = _realtime(state.rules)["patterns"]
    move = rt_villain_move(state)
    named = (
        next((entry for entry in patterns if entry["id"] == move.get("pattern_id")), None)
        if move is not None
        else None
    )
    pattern = named or patterns[state.villain.pattern_index % len(patterns)]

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
        total_ticks=_int(pattern, "telegraph_ticks", "pattern"),
        x=hero.x,
        y=hero.y,
        half_width=pattern.get("half_width", 0),
        radius=pattern.get("radius", 0),
        travel_ticks=pattern.get("travel_ticks", 0),
        launched=False,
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
    hero = state.hero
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
        total_ticks=state.villain.collapse_countdown,
        x=hero.x,
        y=hero.y,
        half_width=0,
        radius=widest,
        travel_ticks=0,
        launched=False,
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

    # The telegraph is over. A volley leaves the villain and lands travel_ticks later;
    # every other shape lands now.
    if telegraph.kind == "volley" and telegraph.travel_ticks > 0 and not telegraph.launched:
        events.append({"type": "villain_projectile_launched", "ticks": telegraph.travel_ticks})
        return replace(
            state,
            telegraph=replace(
                telegraph,
                ticks_left=telegraph.travel_ticks,
                total_ticks=telegraph.travel_ticks,
                launched=True,
            ),
        )

    return _resolve_attack(state, telegraph, events)


def _last_damage_to(target_id: str, events: list[Event]) -> int:
    for event in reversed(events):
        if event["type"] == "damage_dealt" and event["target_id"] == target_id:
            return cast(int, event["amount"])
    return 0


def _resolve_attack(state: RtState, telegraph: RtTelegraph, events: list[Event]) -> RtState:
    """The attack lands on the hero's entry zone; only the right posture avoids it."""
    hero = state.hero
    events.append(
        {
            "type": "attack_landed",
            "pattern_id": telegraph.pattern_id,
            "kind": telegraph.kind,
            "x": telegraph.x,
            "y": telegraph.y,
            "half_width": telegraph.half_width,
            "radius": telegraph.radius,
        }
    )

    avoided = None if telegraph.unblockable else posture_avoids(state.rules, hero, telegraph.kind)
    if avoided is not None:
        events.append({"type": "dodged", "target_id": hero.id, "reason": avoided})
        return replace(state, telegraph=None, dodges=state.dodges + 1)

    worked = _villain_hit(state, hero, telegraph.power_pct, telegraph.unblockable, events)

    if telegraph.pattern_id == state.rules["combat"]["beyonder_collapse"]["move_id"]:
        events.append({"type": "collapse_resolved", "damage": _last_damage_to(hero.id, events)})

    return replace(worked, telegraph=None)


def _villain_hit(
    state: RtState,
    target: RtHero,
    power_pct: int,
    unblockable: bool,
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

    blocked = 0 if unblockable else min(target.shield, damage)
    hp_damage = damage - blocked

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
    reflect_pct = (0 if perk is None else perk.get("reflect_pct", 0)) + target.reflect_pct
    reflect_cap = max(0 if perk is None else perk.get("reflect_cap", 0), target.reflect_cap)
    if reflect_pct > 0 and not villain.invulnerable:
        reflected = calc_cap_reflect(calc_mitigated(damage, target.def_), reflect_pct, reflect_cap)
        if reflected > 0:
            villain = replace(villain, hp=max(0, villain.hp - reflected))
            events.append({"type": "reflected", "target_id": villain.id, "amount": reflected})

    working = replace(
        working,
        hero=hero,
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
            # Broken is a damage window, not a pause: the attack timer keeps running.
            stagger_ticks=_int(
                _realtime(state.rules)["villain"], "stagger_ticks", "realtime.villain"
            ),
            collapse_countdown=countdown,
        ),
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
                    stun_ticks=0,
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

    if working.hero.hp == 0:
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
    "can_crouch",
    "can_jump",
    "can_use_tool",
    "create_rt_fight",
    "field_hero",
    "is_rt_broken",
    "posture_avoids",
    "rt_turns_taken",
    "rt_villain_move",
    "score_rt_fight",
    "step_rt",
]
