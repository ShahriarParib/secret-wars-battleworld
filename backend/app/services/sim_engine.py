"""Exact Python mirror of the TypeScript deterministic combat engine.

This is the server's copy of ``frontend/src/engine/combatEngine.ts``. It exists so a
submitted replay can be re-run and the score recomputed: a client claim is never
trusted (``puku.md`` §5). The mirror is held to the same golden vectors as the
TypeScript engine — ``contracts/parity_vectors.json`` — so a drift in either
implementation fails CI instead of silently changing what the server accepts.

Fidelity rules for this module:

- integer arithmetic only, floored at every step, in the order the contract states
- randomness comes only from :func:`mulberry32_next`, whose state lives inside the
  fight state
- no clock, no globals, no I/O: every function is pure and returns the next state
- quirks of the TypeScript engine are mirrored deliberately, including the ones that
  look like bugs. Two are noted where they occur:

  1. ``advance_to_next_actor`` rebuilds the hero list from the living combatants, so a
     fallen hero disappears from ``state.heroes`` instead of staying at 0 hp.
  2. ``_pick_hero_target`` draws from the PRNG but discards the advanced state, so
     target selection does not consume randomness.

Changing either one in Python alone would break replay parity with the browser.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any, Final

UINT32_MAX: Final = 0xFFFFFFFF
FLOAT_DIVISOR: Final = 4294967296.0
ABILITY_SLOTS: Final[tuple[str, ...]] = ("basic", "skill", "ult")

#: One engine event, shaped exactly like the TypeScript ``FightEvent`` objects.
Event = dict[str, Any]


class EngineError(ValueError):
    """The engine was asked to do something the contract does not allow."""


# --- Contract accessors ----------------------------------------------------


def _mapping(value: Any, name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise EngineError(f"{name} must be an object")
    return value


def _as_int(value: Any, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise EngineError(f"{name} must be an integer")
    return value


def _as_str(value: Any, name: str) -> str:
    if not isinstance(value, str):
        raise EngineError(f"{name} must be a string")
    return value


def _as_bool(value: Any, name: str) -> bool:
    if not isinstance(value, bool):
        raise EngineError(f"{name} must be a boolean")
    return value


def _int_field(source: dict[str, Any], key: str, path: str) -> int:
    return _as_int(source[key], f"{path}.{key}")


def find_hero(rules: dict[str, Any], hero_id: str) -> dict[str, Any] | None:
    """Return the hero definition, or ``None``."""
    for hero in rules["heroes"]:
        if hero["id"] == hero_id:
            return _mapping(hero, "hero")
    return None


def find_villain(rules: dict[str, Any], villain_id: str) -> dict[str, Any] | None:
    """Return the villain definition, or ``None``."""
    for villain in rules["villains"]:
        if villain["id"] == villain_id:
            return _mapping(villain, "villain")
    return None


def hero_stats_at(hero: dict[str, Any], tier: int) -> dict[str, Any]:
    """Return the stat block for a tier."""
    for entry in hero["tiers"]:
        if entry["tier"] == tier:
            return _mapping(entry, "tier")
    raise EngineError(f"{hero['id']} has no tier {tier}")


def villain_stats(villain: dict[str, Any], phase: int) -> dict[str, Any]:
    """Return the stat block a villain fights with on a phase."""
    if villain["baron"]:
        return villain
    for entry in villain["phases"]:
        if entry["id"] == phase:
            return _mapping(entry, "phase")
    raise EngineError(f"{villain['id']} has no phase {phase}")


def perk_for(rules: dict[str, Any], hero_id: str) -> dict[str, Any] | None:
    """Return a hero's S-rank perk, or ``None`` for an unknown hero."""
    hero = find_hero(rules, hero_id)
    if hero is None:
        return None
    return _mapping(hero["s_rank_perk"], "perk")


# --- PRNG ------------------------------------------------------------------


def _imul_signed(a: int, b: int) -> int:
    """JavaScript ``Math.imul``: the low 32 bits of the product, as a signed int32."""
    product = ((a & UINT32_MAX) * (b & UINT32_MAX)) & UINT32_MAX
    return product - 0x100000000 if product >= 0x80000000 else product


def _imul32(a: int, b: int) -> int:
    """``Math.imul(a, b) >>> 0``: the same bits, read as a uint32."""
    return _imul_signed(a, b) & UINT32_MAX


def create_prng(seed: int) -> int:
    """Normalise any integer seed to a uint32 state."""
    return seed & UINT32_MAX


def mulberry32_next(state: int) -> tuple[int, int]:
    """Advance Mulberry32 by one step, returning ``(new_state, value)``."""
    a = (state + 0x6D2B79F5) & UINT32_MAX
    t = a
    t = _imul32(t ^ (t >> 15), t | 1)
    t = (t ^ ((t + _imul32(t ^ (t >> 7), t | 61)) & UINT32_MAX)) & UINT32_MAX
    value = (t ^ (t >> 14)) & UINT32_MAX
    return a, value


def mulberry32_float(value: int) -> float:
    """Convert a uint32 output to the canonical float in ``[0, 1)``."""
    return (value & UINT32_MAX) / FLOAT_DIVISOR


def mulberry32_sequence(seed: int, count: int) -> list[tuple[int, int]]:
    """Return ``count`` ``(state, value)`` pairs starting from ``seed``."""
    state = create_prng(seed)
    out: list[tuple[int, int]] = []
    for _ in range(count):
        state, value = mulberry32_next(state)
        out.append((state, value))
    return out


def next_int(state: int, max_exclusive: int) -> tuple[int, int, int]:
    """Draw an integer in ``[0, max_exclusive)``. Returns ``(state, value, index)``."""
    if not isinstance(max_exclusive, int) or max_exclusive <= 0:
        raise EngineError(f"maxExclusive must be a positive integer, got {max_exclusive!r}")
    new_state, value = mulberry32_next(state)
    return new_state, value, value % max_exclusive


def next_percent(state: int, percent: int) -> tuple[int, int, bool]:
    """Draw a boolean that is true with probability ``percent`` (0-100)."""
    if not isinstance(percent, int) or isinstance(percent, bool) or not 0 <= percent <= 100:
        raise EngineError(f"percent must be an integer in 0..100, got {percent!r}")
    new_state, value, index = next_int(state, 100)
    return new_state, value, index < percent


# --- Pure formulas ---------------------------------------------------------


def calc_damage(
    *,
    atk: int,
    power_pct: int,
    def_: int,
    crit: bool,
    target_broken: bool,
    crit_mult_pct: int,
    break_mult_pct: int,
    body_part_pct: int = 100,
) -> int:
    """Outgoing damage, minimum 1. Each step floors, in the contract's order."""
    raw = atk * power_pct // 100
    if crit:
        raw = raw * crit_mult_pct // 100
    if target_broken:
        raw = raw * break_mult_pct // 100
    raw = raw * body_part_pct // 100
    mitigated = raw * 100 // (100 + def_)
    return max(1, mitigated)


def find_body_part(rules: dict[str, Any], part_id: str | None = None) -> dict[str, Any]:
    """The villain body part an aimed attack names, or the neutral default.

    Mirrors ``findBodyPart`` in ``frontend/src/engine/rules.ts``.
    """
    block = _mapping(rules["combat"]["body_parts"], "body_parts")
    wanted = _as_str(block["default_id"], "body_parts.default_id") if part_id is None else part_id
    for entry in block["parts"]:
        if entry["id"] == wanted:
            return _mapping(entry, "body_parts.part")
    raise EngineError(f"unknown body part {wanted}")


def calc_mitigated(raw: int, def_: int) -> int:
    """Defense mitigation only. The base a reflect is computed from."""
    return raw * 100 // (100 + def_)


def calc_incoming_damage(raw: int, def_: int, shield: int) -> int:
    """Damage that reaches hp after mitigation and shield absorption."""
    mitigated = calc_mitigated(raw, def_)
    return mitigated - min(shield, mitigated)


def calc_cap_reflect(mitigated: int, reflect_pct: int, reflect_cap: int) -> int:
    """Reflected damage, clamped to the cap."""
    return min(mitigated * reflect_pct // 100, reflect_cap)


def calc_turn_bonus(par_turns: int, turns_taken: int, points_per_turn_saved: int) -> int:
    """Points for finishing under par. Never negative."""
    return max(0, par_turns - turns_taken) * points_per_turn_saved


def calc_score(
    *,
    base_points: int,
    par_turns: int,
    turns_taken: int,
    no_damage: bool,
    difficulty_pct: int,
    points_per_turn_saved: int,
    par_bonus: int,
    no_damage_bonus: int,
) -> int:
    """Final score for a cleared run."""
    raw = base_points + calc_turn_bonus(par_turns, turns_taken, points_per_turn_saved)
    if no_damage:
        raw += no_damage_bonus
    if turns_taken <= par_turns:
        raw += par_bonus
    return raw * difficulty_pct // 100


def calc_assist_score(score: int, assist_mult_pct: int) -> int:
    """Score credited to a co-op assist."""
    return score * assist_mult_pct // 100


def rank_for_score(score: int, cutoffs: dict[str, int]) -> str:
    """Highest rank whose cutoff the score meets, falling back to ``C``."""
    for rank in ("S+", "S", "A", "B"):
        if score >= cutoffs[rank]:
            return rank
    return "C"


# --- Fight state -----------------------------------------------------------


@dataclass(frozen=True)
class HeroState:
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
    charge: int
    reflect_pct: int
    reflect_cap: int
    cooldowns: dict[str, int]
    perk_id: str
    #: Lane the hero stands in, or ``None`` while they have never been placed in one.
    lane: int | None
    #: True while the hero is guarding; cleared when the villain's next turn resolves.
    guarding: bool


@dataclass(frozen=True)
class VillainState:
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
    charge: int
    armor_pips: int
    break_pips: int
    stagger_turns: int
    rage: int
    overload_turns: int
    weaknesses: tuple[str, ...]
    phase: int
    move_index: int
    collapse_countdown: int | None
    invulnerable: bool


@dataclass(frozen=True)
class FightState:
    """Everything the engine needs to resolve the next action."""

    rules: dict[str, Any]
    seed: int
    prng: int
    villain_id: str
    difficulty_id: str
    turn: int
    heroes: tuple[HeroState, ...]
    villain: VillainState
    synergy_gauge: int
    team_up_cooldowns: dict[str, int]
    status: str
    damage_taken: bool
    pending_phase_transition: bool
    #: How many of the villain's turns have actually struck, which fixes the lane and beam.
    villain_strikes: int
    #: Turns left before another hot-swap may be used.
    hot_swap_cooldown: int


def create_fight(
    rules: dict[str, Any],
    villain_id: str,
    heroes: list[dict[str, Any]],
    difficulty_id: str,
    seed: int,
) -> FightState:
    """Build the opening state for a party against one villain."""
    max_heroes = _int_field(_mapping(rules["game"], "game"), "max_heroes_per_run", "game")
    if not 1 <= len(heroes) <= max_heroes:
        raise EngineError(f"a run takes 1..{max_heroes} heroes, got {len(heroes)}")
    if not any(entry["id"] == difficulty_id for entry in rules["difficulty"]):
        raise EngineError(f"unknown difficulty {difficulty_id}")

    villain = find_villain(rules, villain_id)
    if villain is None:
        raise EngineError(f"unknown villain {villain_id}")

    party: list[HeroState] = []
    for index, setup in enumerate(heroes):
        hero = find_hero(rules, _as_str(setup["hero_id"], "hero_id"))
        if hero is None:
            raise EngineError(f"unknown hero {setup['hero_id']}")
        stats = hero_stats_at(hero, _as_int(setup["tier"], "tier"))
        party.append(
            HeroState(
                id=f"hero_{index}",
                hero_id=hero["id"],
                name=hero["name"],
                tier=_int_field(stats, "tier", "tier"),
                max_hp=_int_field(stats, "hp", "tier"),
                hp=_int_field(stats, "hp", "tier"),
                atk=_int_field(stats, "atk", "tier"),
                def_=_int_field(stats, "def", "tier"),
                spd=_int_field(stats, "spd", "tier"),
                crit=_int_field(stats, "crit", "tier"),
                energy=_int_field(_mapping(rules["game"], "game"), "energy_start", "game"),
                shield=0,
                charge=0,
                reflect_pct=0,
                reflect_cap=0,
                cooldowns={"basic": 0, "skill": 0, "ult": 0},
                perk_id=_mapping(hero["s_rank_perk"], "perk")["id"],
                lane=None,
                guarding=False,
            )
        )

    return FightState(
        rules=rules,
        seed=seed,
        prng=create_prng(seed),
        villain_id=villain_id,
        difficulty_id=difficulty_id,
        turn=0,
        heroes=tuple(party),
        villain=_to_villain(villain, 1),
        synergy_gauge=_int_field(_mapping(rules["combat"]["synergy"], "synergy"), "min", "synergy"),
        team_up_cooldowns={},
        status="ongoing",
        damage_taken=False,
        pending_phase_transition=False,
        villain_strikes=0,
        hot_swap_cooldown=0,
    )


def _to_villain(villain: dict[str, Any], phase: int) -> VillainState:
    stats = villain_stats(villain, phase)
    max_hp = (
        _int_field(villain, "hp", "villain")
        if villain["baron"]
        else _int_field(stats, "hp", "phase")
    )
    return VillainState(
        id="villain",
        villain_id=villain["id"],
        name=villain["name"],
        max_hp=max_hp,
        hp=max_hp,
        atk=_int_field(stats, "atk", "stats"),
        def_=_int_field(stats, "def", "stats"),
        spd=_int_field(stats, "spd", "stats"),
        crit=_int_field(stats, "crit", "stats"),
        shield=0,
        charge=0,
        armor_pips=0,
        break_pips=_int_field(stats, "break_pips", "stats"),
        stagger_turns=0,
        rage=0,
        overload_turns=0,
        weaknesses=tuple(str(tag) for tag in stats["weaknesses"]),
        phase=phase,
        move_index=0,
        collapse_countdown=None,
        invulnerable=False,
    )


# --- Turn queue ------------------------------------------------------------


def advance_to_next_actor(state: FightState) -> tuple[FightState, str]:
    """Advance the CTB queue until someone is ready, returning ``(state, actor_id)``.

    Mirrors the TypeScript queue exactly, including its two quirks: a fallen hero is
    dropped from ``state.heroes``, and hero cooldowns tick down on every turn taken by
    anyone.
    """
    if state.status != "ongoing":
        raise EngineError("the fight is over")

    threshold = _int_field(
        _mapping(state.rules["combat"]["turn_queue"], "turn_queue"), "ctb_threshold", "turn_queue"
    )
    # Annotated in two steps rather than one comprehension over a starred tuple: mypy
    # infers ``object`` for the heterogeneous unpack, which loses the ``hp`` attribute
    # both branches share.
    candidates: list[HeroState | VillainState] = [*state.heroes, state.villain]
    actors: list[HeroState | VillainState] = [actor for actor in candidates if actor.hp > 0]

    for _tick in range(threshold + 1):
        actors = [replace(actor, charge=actor.charge + actor.spd) for actor in actors]
        ready = next((actor for actor in actors if actor.charge >= threshold), None)
        if ready is None:
            continue

        advanced = [
            replace(actor, charge=actor.charge - threshold) if actor.id == ready.id else actor
            for actor in actors
        ]
        heroes = tuple(
            replace(hero, cooldowns=_tick_down(hero.cooldowns))
            for hero in advanced
            if isinstance(hero, HeroState)
        )
        villain = next((actor for actor in advanced if isinstance(actor, VillainState)), None)

        return (
            replace(
                state,
                turn=state.turn + 1,
                heroes=heroes,
                villain=villain or state.villain,
                hot_swap_cooldown=max(0, state.hot_swap_cooldown - 1),
            ),
            ready.id,
        )

    raise EngineError("turn queue failed to produce an actor")


def _tick_down(cooldowns: dict[str, int]) -> dict[str, int]:
    return {slot: max(0, cooldowns[slot] - 1) for slot in ABILITY_SLOTS}


# --- Queries ---------------------------------------------------------------


def ability_for(hero: HeroState, slot: str, rules: dict[str, Any]) -> dict[str, Any]:
    """Return the ability a hero has in a slot."""
    definition = find_hero(rules, hero.hero_id)
    if definition is None:
        raise EngineError(f"unknown hero {hero.hero_id}")
    return _mapping(_mapping(definition["kit"], "kit")[slot], "ability")


def can_use_ability(hero: HeroState, slot: str, rules: dict[str, Any]) -> bool:
    """Whether a hero may use a slot right now."""
    if hero.hp <= 0:
        return False
    if hero.cooldowns[slot] > 0:
        return False
    return hero.energy >= _int_field(ability_for(hero, slot, rules), "energy_cost", "ability")


def can_use_team_up(state: FightState, synergy_id: str) -> bool:
    """Whether a Team-Up may be fired right now."""
    team_up = _mapping(state.rules["combat"]["team_up"], "team_up")
    synergy = next((entry for entry in state.rules["synergies"] if entry["id"] == synergy_id), None)
    if synergy is None or state.status != "ongoing":
        return False
    if state.team_up_cooldowns.get(synergy_id, 0) > 0:
        return False
    if state.synergy_gauge < _int_field(team_up, "gauge_cost", "team_up"):
        return False
    if _as_bool(team_up["requires_full_gauge"], "team_up.requires_full_gauge"):
        max_gauge = _int_field(
            _mapping(state.rules["combat"]["synergy"], "synergy"), "max", "synergy"
        )
        if state.synergy_gauge < max_gauge:
            return False
    present = {hero.hero_id for hero in state.heroes if hero.hp > 0}
    return all(hero_id in present for hero_id in synergy["heroes"])


def current_villain_move(state: FightState) -> dict[str, Any]:
    """Return the villain's current move, cycling its phase move list."""
    villain = find_villain(state.rules, state.villain.villain_id)
    if villain is None or villain["baron"]:
        raise EngineError(f"{state.villain.villain_id} has no phase moves")
    phase = next((entry for entry in villain["phases"] if entry["id"] == state.villain.phase), None)
    if phase is None or not phase["moves"]:
        raise EngineError(f"{state.villain.villain_id} phase {state.villain.phase} has no moves")
    return _mapping(phase["moves"][state.villain.move_index % len(phase["moves"])], "move")


def is_broken(state: FightState) -> bool:
    """A Broken villain is staggered: it takes break damage and loses its next turn."""
    return state.villain.stagger_turns > 0


def can_hot_swap(state: FightState, hero_id: str) -> bool:
    """Whether a hero may be hot-swapped in right now."""
    if state.status != "ongoing" or state.pending_phase_transition:
        return False
    if state.hot_swap_cooldown > 0:
        return False
    hero = next((entry for entry in state.heroes if entry.id == hero_id), None)
    return hero is not None and hero.hp > 0


def perform_hot_swap(state: FightState, hero_id: str) -> tuple[FightState, list[Event]]:
    """Hot-swap a hero in: a free interrupt that makes the queue pick them next."""
    if not can_hot_swap(state, hero_id):
        raise EngineError(f"hot-swap to {hero_id} is not available")
    swap = _mapping(state.rules["combat"]["hot_swap"], "hot_swap")
    grant = _int_field(swap, "charge_grant", "hot_swap")
    working = replace(
        state,
        heroes=tuple(
            replace(hero, charge=max(hero.charge, grant)) if hero.id == hero_id else hero
            for hero in state.heroes
        ),
        hot_swap_cooldown=_int_field(swap, "cooldown_turns", "hot_swap"),
    )
    return working, [{"type": "hot_swapped", "target_id": hero_id}]


def perform_lane_change(
    state: FightState, hero_id: str, lane: int
) -> tuple[FightState, list[Event]]:
    """Move a hero into a lane. A free interrupt: it consumes no turn."""
    if state.status != "ongoing":
        raise EngineError("the fight is over")
    lanes = _int_field(_mapping(state.rules["combat"]["defense"], "defense"), "lanes", "defense")
    if isinstance(lane, bool) or not isinstance(lane, int) or not 0 <= lane < lanes:
        raise EngineError(f"lane must be an integer in 0..{lanes - 1}, got {lane!r}")
    hero = next((entry for entry in state.heroes if entry.id == hero_id), None)
    if hero is None:
        raise EngineError(f"unknown combatant {hero_id}")
    if hero.hp <= 0:
        raise EngineError(f"{hero_id} is down")
    working = replace(
        state,
        heroes=tuple(
            replace(entry, lane=lane, guarding=False) if entry.id == hero_id else entry
            for entry in state.heroes
        ),
    )
    return working, [{"type": "lane_changed", "target_id": hero_id, "lane": lane}]


def perform_guard(state: FightState, hero_id: str) -> tuple[FightState, list[Event]]:
    """Raise a guard that lasts until the villain's next turn resolves."""
    if state.status != "ongoing":
        raise EngineError("the fight is over")
    hero = next((entry for entry in state.heroes if entry.id == hero_id), None)
    if hero is None:
        raise EngineError(f"unknown combatant {hero_id}")
    if hero.hp <= 0:
        raise EngineError(f"{hero_id} is down")
    working = replace(
        state,
        heroes=tuple(
            replace(entry, guarding=True) if entry.id == hero_id else entry
            for entry in state.heroes
        ),
    )
    return working, [{"type": "guard_raised", "target_id": hero_id}]


def next_strike_lane(state: FightState) -> int:
    """The lane the villain's next strike lands in. Derived, never drawn."""
    lanes = _int_field(_mapping(state.rules["combat"]["defense"], "defense"), "lanes", "defense")
    return state.villain_strikes % lanes


def next_strike_is_beam(state: FightState) -> bool:
    """Whether the villain's next strike is a gold beam a guard can reflect."""
    every = _int_field(
        _mapping(state.rules["combat"]["defense"], "defense"),
        "beam_every_n_villain_turns",
        "defense",
    )
    return (state.villain_strikes + 1) % every == 0


# --- Actions ---------------------------------------------------------------


def perform_hero_action(
    state: FightState, hero_id: str, slot: str, part_id: str | None = None
) -> tuple[FightState, list[Event]]:
    """Resolve a hero's turn, optionally aimed at one villain body part."""
    if state.status != "ongoing":
        raise EngineError("the fight is over")
    hero = next((entry for entry in state.heroes if entry.id == hero_id), None)
    if hero is None:
        raise EngineError(f"unknown combatant {hero_id}")
    if not can_use_ability(hero, slot, state.rules):
        raise EngineError(f"{hero_id} cannot use {slot}")

    ability = ability_for(hero, slot, state.rules)
    events: list[Event] = [
        {"type": "turn_started", "actor_id": hero.id, "turn": state.turn},
        {"type": "ability_used", "actor_id": hero.id, "ability_id": ability["id"]},
    ]

    working = _strike_villain(state, hero, ability, events, find_body_part(state.rules, part_id))
    working = _apply_hero_self_effects(working, hero.id, ability, events)
    gain = _int_field(
        _mapping(state.rules["combat"]["synergy"]["gain_by_slot"], "gain_by_slot"),
        slot,
        "gain_by_slot",
    )
    working = _add_synergy(working, gain, events)
    working = _spend_ability(working, hero.id, slot, ability)
    return _settle(working, events)


def perform_team_up(
    state: FightState, synergy_id: str, actor_id: str
) -> tuple[FightState, list[Event]]:
    """Fire a Team-Up as a free interrupt: the turn queue is untouched."""
    if not can_use_team_up(state, synergy_id):
        raise EngineError(f"team-up {synergy_id} is not available")
    synergy = next(entry for entry in state.rules["synergies"] if entry["id"] == synergy_id)
    actor = next((hero for hero in state.heroes if hero.id == actor_id), None)
    if actor is None:
        raise EngineError(f"unknown combatant {actor_id}")

    events: list[Event] = [
        {"type": "team_up_used", "synergy_id": synergy["id"], "actor_id": actor_id}
    ]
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
            events,
            # A Team-Up is not aimed: it lands on the neutral default part.
            find_body_part(state.rules),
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

    cost = _int_field(
        _mapping(state.rules["combat"]["team_up"], "team_up"), "gauge_cost", "team_up"
    )
    working = replace(
        working,
        synergy_gauge=working.synergy_gauge - cost,
        team_up_cooldowns={**working.team_up_cooldowns, synergy_id: synergy["cooldown_turns"]},
    )
    events.append({"type": "synergy_changed", "amount": -cost, "total": working.synergy_gauge})
    return _settle(working, events)


def perform_villain_action(state: FightState) -> tuple[FightState, list[Event]]:
    """Resolve the villain's turn."""
    if state.status != "ongoing":
        raise EngineError("the fight is over")

    events: list[Event] = [
        {"type": "turn_started", "actor_id": state.villain.id, "turn": state.turn}
    ]

    if state.villain.stagger_turns > 0:
        next_state = replace(
            state, villain=replace(state.villain, stagger_turns=state.villain.stagger_turns - 1)
        )
        events.append({"type": "stagger_ended", "target_id": state.villain.id})
        return _settle(_end_villain_turn(_clear_guards(next_state), events), events)

    villain = find_villain(state.rules, state.villain.villain_id)
    if villain is None:
        raise EngineError(f"unknown villain {state.villain.villain_id}")

    # The lane and the beam are read before the counter advances, so the telegraph the
    # stage showed is exactly the strike the engine resolves.
    lane = next_strike_lane(state)
    beam = next_strike_is_beam(state)
    strike = replace(state, villain_strikes=state.villain_strikes + 1)
    working = (
        _baron_strike(strike, events, lane, beam)
        if villain["baron"]
        else _phase_move(strike, events, lane, beam)
    )
    return _settle(_end_villain_turn(_clear_guards(working), events), events)


def _clear_guards(state: FightState) -> FightState:
    """A guard lasts exactly one villain turn, so it comes down as that turn ends."""
    if not any(hero.guarding for hero in state.heroes):
        return state
    return replace(
        state,
        heroes=tuple(
            replace(hero, guarding=False) if hero.guarding else hero for hero in state.heroes
        ),
    )


def complete_phase_transition(state: FightState) -> FightState:
    """Clear the invulnerability flag once a phase transition has finished presenting."""
    return replace(
        state,
        villain=replace(state.villain, invulnerable=False),
        pending_phase_transition=False,
    )


# --- Strike resolution -----------------------------------------------------


def _clamp_percent(value: int) -> int:
    return min(100, max(0, value))


def _strike_villain(
    state: FightState,
    actor: HeroState,
    ability: dict[str, Any],
    events: list[Event],
    part: dict[str, Any],
) -> FightState:
    perk = perk_for(state.rules, actor.hero_id)
    bonus = 0
    if is_broken(state) and perk is not None:
        bonus = _as_int(perk.get("crit_bonus_vs_broken", 0), "perk.crit_bonus_vs_broken")
    crit_chance = actor.crit + bonus

    prng, _value, crit = next_percent(state.prng, _clamp_percent(crit_chance))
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

    constants = _mapping(working.rules["constants"], "constants")
    damage = calc_damage(
        atk=actor.atk,
        power_pct=_int_field(ability, "power_pct", "ability"),
        def_=working.villain.def_,
        crit=crit,
        target_broken=is_broken(working),
        crit_mult_pct=_int_field(constants, "crit_mult_pct", "constants"),
        break_mult_pct=_int_field(constants, "break_mult_pct", "constants"),
        body_part_pct=_int_field(part, "damage_pct", "part.damage_pct"),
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
    extra_pips = 0
    if perk is not None:
        extra_pips = _as_int(perk.get("extra_break_pips", 0), "perk.extra_break_pips")
    pips = (
        _int_field(ability, "break_pips", "ability")
        + _int_field(part, "extra_break_pips", "part.extra_break_pips")
        + extra_pips
    )
    working = _add_armor_pips(working, pips, events)

    rage = _mapping(working.rules["combat"]["rage"], "rage")
    return _add_rage(working, _int_field(rage, "gain_per_hit", "rage"), events)


def _apply_hero_self_effects(
    state: FightState, hero_id: str, ability: dict[str, Any], events: list[Event]
) -> FightState:
    working = state

    shield_hp = ability.get("shield_hp")
    if shield_hp is not None:
        working = replace(
            working,
            heroes=tuple(
                replace(hero, shield=hero.shield + shield_hp) if hero.id == hero_id else hero
                for hero in working.heroes
            ),
        )
        events.append({"type": "shield_gained", "target_id": hero_id, "amount": shield_hp})

    heal_hp = ability.get("heal_hp")
    if heal_hp is not None:
        working = replace(
            working,
            heroes=tuple(
                replace(hero, hp=min(hero.max_hp, hero.hp + heal_hp))
                if hero.id == hero_id
                else hero
                for hero in working.heroes
            ),
        )
        events.append({"type": "healed", "target_id": hero_id, "amount": heal_hp})

        caster = next((hero for hero in working.heroes if hero.id == hero_id), None)
        guard = 0
        if caster is not None:
            perk = perk_for(working.rules, caster.hero_id)
            if perk is not None:
                guard = _as_int(perk.get("heal_break_guard_pips", 0), "perk.heal_break_guard_pips")
        if guard > 0 and working.villain.armor_pips > 0 and working.villain.stagger_turns == 0:
            total = max(0, working.villain.armor_pips - guard)
            events.append(
                {
                    "type": "armor_pips_added",
                    "target_id": working.villain.id,
                    "amount": total - working.villain.armor_pips,
                    "total": total,
                }
            )
            working = replace(working, villain=replace(working.villain, armor_pips=total))

    return working


def _spend_ability(
    state: FightState, hero_id: str, slot: str, ability: dict[str, Any]
) -> FightState:
    game = _mapping(state.rules["game"], "game")
    energy_max = _int_field(game, "energy_max", "game")

    def spend(hero: HeroState) -> HeroState:
        if hero.id != hero_id:
            return hero
        energy = hero.energy - _int_field(ability, "energy_cost", "ability")
        energy += _int_field(ability, "energy_gain", "ability")
        return replace(
            hero,
            energy=max(0, min(energy_max, energy)),
            cooldowns={**hero.cooldowns, slot: _int_field(ability, "cooldown_turns", "ability")},
        )

    return replace(state, heroes=tuple(spend(hero) for hero in state.heroes))


def _baron_strike(state: FightState, events: list[Event], lane: int, beam: bool) -> FightState:
    attack = _mapping(state.rules["combat"]["villain_attack"], "villain_attack")
    power_pct = _int_field(attack, "baron_power_pct", "villain_attack")
    if _as_str(attack["baron_target"], "villain_attack.baron_target") == "all":
        targets = [hero for hero in state.heroes if hero.hp > 0]
    else:
        targets = _pick_hero_target(state)

    working = state
    for target in targets:
        working = _villain_hit(working, target, power_pct, events, False, lane, beam)
    return working


def _phase_move(state: FightState, events: list[Event], lane: int, beam: bool) -> FightState:
    move = current_villain_move(state)
    collapse = _mapping(state.rules["combat"]["beyonder_collapse"], "beyonder_collapse")

    if move["id"] != collapse["move_id"]:
        if _as_str(move["target"], "move.target") == "all":
            targets = [hero for hero in state.heroes if hero.hp > 0]
        else:
            targets = _pick_hero_target(state)
        working = state
        for target in targets:
            working = _villain_hit(
                working, target, _int_field(move, "power_pct", "move"), events, False, lane, beam
            )
        return replace(
            working, villain=replace(working.villain, move_index=working.villain.move_index + 1)
        )

    if state.villain.collapse_countdown is None:
        turns = _int_field(collapse, "countdown_turns", "beyonder_collapse")
        events.append({"type": "collapse_announced", "turns": turns})
        return replace(state, villain=replace(state.villain, collapse_countdown=turns))

    if state.villain.collapse_countdown > 1:
        left = state.villain.collapse_countdown - 1
        events.append({"type": "collapse_countdown", "turns_left": left})
        return replace(state, villain=replace(state.villain, collapse_countdown=left))

    working = replace(state, villain=replace(state.villain, collapse_countdown=None))
    total = 0
    for target in [hero for hero in working.heroes if hero.hp > 0]:
        working = _villain_hit(
            working, target, _int_field(move, "power_pct", "move"), events, True, lane, beam
        )
        total += _last_damage_to(target.id, events)
    events.append({"type": "collapse_resolved", "damage": total})
    return working


def _last_damage_to(target_id: str, events: list[Event]) -> int:
    for event in reversed(events):
        if event["type"] == "damage_dealt" and event["target_id"] == target_id:
            return _as_int(event["amount"], "event.amount")
    return 0


def _pick_hero_target(state: FightState) -> list[HeroState]:
    """Pick one living hero.

    The draw's advanced PRNG state is deliberately discarded, exactly as the TypeScript
    engine discards it: target selection does not consume randomness.
    """
    alive = [hero for hero in state.heroes if hero.hp > 0]
    if not alive:
        return []
    _state, _value, index = next_int(state.prng, len(alive))
    return [alive[index]]


def _villain_hit(
    state: FightState,
    target: HeroState,
    power_pct: int,
    events: list[Event],
    unblockable: bool = False,
    lane: int = -1,
    beam: bool = False,
) -> FightState:
    # A hero who has been placed in a lane and is standing somewhere else has dodged. A
    # hero who was never placed is outside the lane system and is hit exactly as before,
    # so a replay that records no defence resolves the way it always did.
    if lane >= 0 and target.lane is not None and target.lane != lane:
        events.append({"type": "dodged", "target_id": target.id, "lane": target.lane})
        return state

    prng, _value, crit = next_percent(state.prng, _clamp_percent(state.villain.crit))
    working = replace(state, prng=prng)

    overload = _mapping(working.rules["combat"]["overload"], "overload")
    effective_power = power_pct
    if working.villain.overload_turns > 0:
        effective_power = power_pct * _int_field(overload, "power_pct", "overload") // 100

    constants = _mapping(working.rules["constants"], "constants")
    damage = calc_damage(
        atk=working.villain.atk,
        power_pct=effective_power,
        def_=target.def_,
        crit=crit,
        target_broken=False,
        crit_mult_pct=_int_field(constants, "crit_mult_pct", "constants"),
        break_mult_pct=_int_field(constants, "break_mult_pct", "constants"),
    )

    # A guard cuts the strike before shields are consulted.
    defense = _mapping(working.rules["combat"]["defense"], "defense")
    guarded = target.guarding
    if guarded:
        mitigation = _int_field(defense, "guard_mitigation_pct", "defense")
        after_guard = damage * (100 - mitigation) // 100
    else:
        after_guard = damage
    blocked = 0 if unblockable else min(target.shield, after_guard)
    hp_damage = after_guard - blocked
    if guarded:
        events.append({"type": "guarded", "target_id": target.id, "amount": damage - after_guard})
    if beam:
        events.append({"type": "beam_fired", "lane": lane})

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
    reflect_pct = target.reflect_pct
    reflect_cap = target.reflect_cap
    if perk is not None:
        reflect_pct += _as_int(perk.get("reflect_pct", 0), "perk.reflect_pct")
        reflect_cap = max(reflect_cap, _as_int(perk.get("reflect_cap", 0), "perk.reflect_cap"))

    # A guarded beam reflects from the same mitigated base as any other ward.
    beam_reflect = 0
    if guarded and beam:
        beam_reflect = _int_field(defense, "beam_reflect_pct", "defense")
        reflect_pct += beam_reflect
        reflect_cap = max(reflect_cap, _int_field(defense, "beam_reflect_cap", "defense"))

    if reflect_pct > 0 and not villain.invulnerable:
        reflected = calc_cap_reflect(calc_mitigated(damage, target.def_), reflect_pct, reflect_cap)
        if reflected > 0:
            villain = replace(villain, hp=max(0, villain.hp - reflected))
            events.append({"type": "reflected", "target_id": villain.id, "amount": reflected})
            if beam_reflect > 0:
                events.append(
                    {"type": "beam_reflected", "target_id": villain.id, "amount": reflected}
                )

    working = replace(
        working,
        heroes=tuple(hero if entry.id == target.id else entry for entry in working.heroes),
        villain=villain,
        damage_taken=working.damage_taken or hp_damage > 0,
    )

    if hero.hp == 0:
        rage = _mapping(working.rules["combat"]["rage"], "rage")
        working = _add_rage(working, _int_field(rage, "gain_per_ally_down", "rage"), events)
    return working


# --- Gauges ----------------------------------------------------------------


def _add_armor_pips(state: FightState, amount: int, events: list[Event]) -> FightState:
    if amount <= 0 or state.villain.hp <= 0:
        return state

    armor = _mapping(state.rules["combat"]["armor_break"], "armor_break")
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

    countdown = state.villain.collapse_countdown
    delay = _int_field(armor, "delay_collapse_on_break", "armor_break")
    if countdown is not None and delay > 0:
        countdown += delay
        events.append({"type": "collapse_delayed", "turns_left": countdown})

    reset = _as_bool(armor["pips_reset_on_break"], "armor_break.pips_reset_on_break")
    return replace(
        state,
        villain=replace(
            state.villain,
            armor_pips=0 if reset else total,
            stagger_turns=_int_field(armor, "stagger_turns", "armor_break") + 1,
            collapse_countdown=countdown,
        ),
    )


def _add_rage(state: FightState, amount: int, events: list[Event]) -> FightState:
    rage_rules = _mapping(state.rules["combat"]["rage"], "rage")
    rage_max = _int_field(rage_rules, "max", "rage")
    total = min(rage_max, state.villain.rage + amount)
    if total == state.villain.rage:
        return state
    events.append(
        {"type": "rage_changed", "target_id": state.villain.id, "amount": amount, "total": total}
    )

    if total < rage_max:
        return replace(state, villain=replace(state.villain, rage=total))

    overload = _mapping(state.rules["combat"]["overload"], "overload")
    events.append({"type": "overload_started", "target_id": state.villain.id})
    return replace(
        state,
        villain=replace(
            state.villain, rage=total, overload_turns=_int_field(overload, "turns", "overload")
        ),
    )


def _add_synergy(state: FightState, amount: int, events: list[Event]) -> FightState:
    gauge = _mapping(state.rules["combat"]["synergy"], "synergy")
    total = min(
        _int_field(gauge, "max", "synergy"),
        max(_int_field(gauge, "min", "synergy"), state.synergy_gauge + amount),
    )
    if total == state.synergy_gauge:
        return state
    events.append({"type": "synergy_changed", "amount": amount, "total": total})
    return replace(state, synergy_gauge=total)


def _end_villain_turn(state: FightState, events: list[Event]) -> FightState:
    if state.villain.overload_turns == 0:
        return state

    remaining = state.villain.overload_turns - 1
    villain = replace(state.villain, overload_turns=remaining)

    if remaining == 0:
        events.append({"type": "overload_ended", "target_id": villain.id})
        overload = _mapping(state.rules["combat"]["overload"], "overload")
        if _as_bool(overload["resets_rage"], "overload.resets_rage"):
            rage_min = _int_field(_mapping(state.rules["combat"]["rage"], "rage"), "min", "rage")
            villain = replace(villain, rage=rage_min)

    return replace(state, villain=villain)


# --- Phase transitions and end of fight ------------------------------------


def _phase_count(state: FightState) -> int:
    villain = find_villain(state.rules, state.villain.villain_id)
    if villain is None or villain["baron"]:
        return 1
    return len(villain["phases"])


def _settle(state: FightState, events: list[Event]) -> tuple[FightState, list[Event]]:
    working = state

    if working.villain.hp == 0 and working.villain.phase < _phase_count(working):
        villain = find_villain(working.rules, working.villain.villain_id)
        if villain is not None and not villain["baron"]:
            next_phase = working.villain.phase + 1
            stats = villain_stats(villain, next_phase)
            gate = _mapping(
                working.rules["gates"]["doom_phase_transition"], "doom_phase_transition"
            )
            invulnerable = _as_bool(
                gate["invulnerable_during_transition"],
                "doom_phase_transition.invulnerable_during_transition",
            )
            events.append({"type": "phase_transition_started", "phase": next_phase})
            working = replace(
                working,
                villain=replace(
                    working.villain,
                    phase=next_phase,
                    max_hp=_int_field(stats, "hp", "phase"),
                    hp=_int_field(stats, "hp", "phase"),
                    atk=_int_field(stats, "atk", "phase"),
                    def_=_int_field(stats, "def", "phase"),
                    spd=_int_field(stats, "spd", "phase"),
                    crit=_int_field(stats, "crit", "phase"),
                    break_pips=_int_field(stats, "break_pips", "phase"),
                    weaknesses=tuple(str(tag) for tag in stats["weaknesses"]),
                    armor_pips=0,
                    stagger_turns=0,
                    move_index=0,
                    collapse_countdown=None,
                    invulnerable=invulnerable,
                ),
                pending_phase_transition=invulnerable,
            )
            events.append({"type": "phase_changed", "phase": next_phase})

    if working.villain.hp == 0:
        events.append({"type": "fight_ended", "status": "won"})
        return replace(working, status="won"), events

    if all(hero.hp == 0 for hero in working.heroes):
        events.append({"type": "fight_ended", "status": "lost"})
        return replace(working, status="lost"), events

    return working, events


# --- Scoring ---------------------------------------------------------------


def score_fight(state: FightState) -> dict[str, Any]:
    """Return ``{score, assist_score, rank}`` for a won fight."""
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

    scoring = _mapping(state.rules["scoring"], "scoring")
    score = calc_score(
        base_points=_int_field(scoring, "base_points", "scoring"),
        par_turns=_int_field(villain, "par_turns", "villain"),
        turns_taken=state.turn,
        no_damage=not state.damage_taken,
        difficulty_pct=_int_field(difficulty, "multiplier_pct", "difficulty"),
        points_per_turn_saved=_int_field(scoring, "points_per_turn_saved", "scoring"),
        par_bonus=_int_field(scoring, "par_bonus", "scoring"),
        no_damage_bonus=_int_field(scoring, "no_damage_bonus", "scoring"),
    )

    return {
        "score": score,
        "assist_score": calc_assist_score(score, _int_field(scoring, "assist_mult_pct", "scoring")),
        "rank": rank_for_score(score, _mapping(scoring["rank_cutoffs"], "rank_cutoffs")),
    }
