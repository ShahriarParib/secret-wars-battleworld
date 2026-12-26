"""Live-combat defence: lanes, the guard, the gold beam and hot-swap.

These are the server half of the TypeScript ``live defence`` block in
``frontend/src/engine/tests/engine.test.ts``. Both sides read the same contract values, so
a run a browser records and a run the server re-simulates cannot disagree about whether a
hero dodged.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from app.services import sim_engine
from app.services.replay_codec import Replay, ReplaySetup, decode_replay, encode_replay
from app.services.replay_runner import run_replay

REPO_ROOT = Path(__file__).resolve().parents[2]
RULES: dict[str, Any] = json.loads(
    (REPO_ROOT / "contracts" / "game_rules.v1.json").read_text(encoding="utf-8")
)

FULL_PARTY: list[dict[str, Any]] = [
    {"hero_id": "iron_man_mk85", "tier": 3},
    {"hero_id": "captain_america", "tier": 3},
    {"hero_id": "thor_stormbreaker", "tier": 3},
    {"hero_id": "doctor_strange", "tier": 3},
]
LANES = int(RULES["combat"]["defense"]["lanes"])
BEAM_EVERY = int(RULES["combat"]["defense"]["beam_every_n_villain_turns"])


def _fight() -> sim_engine.FightState:
    return sim_engine.create_fight(RULES, "ultron_prime", FULL_PARTY, "STANDARD", 7)


def _types(events: list[dict[str, Any]]) -> list[str]:
    return [event["type"] for event in events]


def _place_all(state: sim_engine.FightState, lane: int) -> sim_engine.FightState:
    for hero in state.heroes:
        state, _events = sim_engine.perform_lane_change(state, hero.id, lane)
    return state


def _guard_all(state: sim_engine.FightState) -> sim_engine.FightState:
    for hero in state.heroes:
        state, _events = sim_engine.perform_guard(state, hero.id)
    return state


def test_an_unplaced_hero_is_outside_the_lane_system() -> None:
    """Backwards compatibility: a replay with no defence resolves as it always did."""
    _state, events = sim_engine.perform_villain_action(_fight())

    assert "dodged" not in _types(events)
    assert "damage_dealt" in _types(events)


def test_a_hero_in_another_lane_dodges() -> None:
    base = _fight()
    lane = sim_engine.next_strike_lane(base)
    placed = _place_all(base, (lane + 1) % LANES)

    _state, events = sim_engine.perform_villain_action(placed)

    # A Baron strikes one hero, so exactly one dodge is recorded.
    assert _types(events).count("dodged") == 1
    assert "damage_dealt" not in _types(events)


def test_a_hero_in_the_strike_lane_is_hit() -> None:
    base = _fight()
    placed = _place_all(base, sim_engine.next_strike_lane(base))

    _state, events = sim_engine.perform_villain_action(placed)

    assert "dodged" not in _types(events)
    assert "damage_dealt" in _types(events)


def test_the_strike_lane_walks_the_lanes_in_order() -> None:
    state = _fight()
    seen: list[int] = []
    for _ in range(LANES * 2):
        seen.append(sim_engine.next_strike_lane(state))
        state, _events = sim_engine.perform_villain_action(state)

    assert seen == [index % LANES for index in range(LANES * 2)]


@pytest.mark.parametrize("lane", [-1, LANES, 1.5])
def test_a_lane_outside_the_contract_is_refused(lane: int | float) -> None:
    """The engine refuses a bad lane rather than clamping it, so a replay cannot smuggle
    in a position the stage could never have shown."""
    with pytest.raises(sim_engine.EngineError):
        sim_engine.perform_lane_change(_fight(), "hero_0", lane)  # type: ignore[arg-type]


def test_a_guard_mitigates_the_strike() -> None:
    base = _fight()
    placed = _place_all(base, sim_engine.next_strike_lane(base))

    clean, _events = sim_engine.perform_villain_action(placed)
    guarded, events = sim_engine.perform_villain_action(_guard_all(placed))

    assert "guarded" in _types(events)
    clean_hp = sum(hero.hp for hero in clean.heroes)
    guarded_hp = sum(hero.hp for hero in guarded.heroes)
    assert guarded_hp > clean_hp


def test_a_guard_ends_with_the_villain_turn_it_covered() -> None:
    guarded = _guard_all(_fight())

    after, _events = sim_engine.perform_villain_action(guarded)

    assert not any(hero.guarding for hero in after.heroes)


def test_a_guarded_beam_reflects() -> None:
    state = _fight()
    for _ in range(BEAM_EVERY - 1):
        state, _events = sim_engine.perform_villain_action(state)
    assert sim_engine.next_strike_is_beam(state) is True

    state = _guard_all(_place_all(state, sim_engine.next_strike_lane(state)))
    _state, events = sim_engine.perform_villain_action(state)

    assert "beam_fired" in _types(events)
    assert "beam_reflected" in _types(events)


def test_an_unguarded_beam_does_not_reflect() -> None:
    state = _fight()
    for _ in range(BEAM_EVERY - 1):
        state, _events = sim_engine.perform_villain_action(state)

    state = _place_all(state, sim_engine.next_strike_lane(state))
    _state, events = sim_engine.perform_villain_action(state)

    assert "beam_fired" in _types(events)
    assert "beam_reflected" not in _types(events)


def test_a_hot_swap_consumes_no_turn_and_goes_on_cooldown() -> None:
    base = _fight()

    swapped, events = sim_engine.perform_hot_swap(base, "hero_3")

    assert _types(events) == ["hot_swapped"]
    assert swapped.turn == base.turn
    assert swapped.heroes[3].charge == int(RULES["combat"]["hot_swap"]["charge_grant"])
    assert swapped.hot_swap_cooldown == int(RULES["combat"]["hot_swap"]["cooldown_turns"])
    assert sim_engine.can_hot_swap(swapped, "hero_0") is False


def test_the_queue_picks_the_swapped_hero_next() -> None:
    swapped, _events = sim_engine.perform_hot_swap(_fight(), "hero_3")

    _advanced, actor_id = sim_engine.advance_to_next_actor(swapped)

    assert actor_id == "hero_3"


def test_defence_actions_round_trip_through_the_wire_format() -> None:
    replay = Replay(
        version=1,
        setup=ReplaySetup(
            contract_version=str(RULES["contract_version"]),
            villain_id="ultron_prime",
            difficulty_id="STANDARD",
            seed=7,
            heroes=tuple((entry["hero_id"], entry["tier"]) for entry in FULL_PARTY),
        ),
        actions=(
            {"kind": "lane", "hero": 1, "lane": 2},
            {"kind": "guard", "hero": 2},
            {"kind": "swap", "hero": 3},
            {"kind": "villain"},
        ),
    )

    assert decode_replay(encode_replay(replay)) == replay


def test_a_defended_replay_re_simulates_identically() -> None:
    state = _fight()
    setup = ReplaySetup(
        contract_version=str(RULES["contract_version"]),
        villain_id="ultron_prime",
        difficulty_id="STANDARD",
        seed=7,
        heroes=tuple((entry["hero_id"], entry["tier"]) for entry in FULL_PARTY),
    )
    actions: list[dict[str, Any]] = [
        {"kind": "lane", "hero": 0, "lane": 0},
        {"kind": "guard", "hero": 0},
        {"kind": "swap", "hero": 1},
    ]
    events: list[dict[str, Any]] = []

    def record(action: dict[str, Any], *, store: bool = True) -> None:
        nonlocal state
        state, action_events = _apply(state, action)
        events.extend(action_events)
        if store:
            actions.append(action)

    # The three interrupts are applied first, then recorded in that order: a recorded
    # list must be replayable in sequence, so it cannot be built out of order.
    for action in list(actions):
        record(action, store=False)

    for _ in range(6):
        advanced, actor_id = sim_engine.advance_to_next_actor(state)
        if actor_id == advanced.villain.id:
            record({"kind": "villain"})
            continue
        hero = next(entry for entry in advanced.heroes if entry.id == actor_id)
        slot = next(
            (
                candidate
                for candidate in sim_engine.ABILITY_SLOTS
                if sim_engine.can_use_ability(hero, candidate, RULES)
            ),
            None,
        )
        assert slot is not None
        # The party index is the suffix of the combatant id, which survives a hero
        # falling out of ``state.heroes``.
        index = int(hero.id.rsplit("_", 1)[1])
        record({"kind": "ability", "hero": index, "slot": slot})

    replay = Replay(version=1, setup=setup, actions=tuple(actions))
    run = run_replay(RULES, decode_replay(encode_replay(replay)))

    assert run.state == state
    assert list(run.events) == events


def _apply(
    state: sim_engine.FightState, action: dict[str, Any]
) -> tuple[sim_engine.FightState, list[dict[str, Any]]]:
    from app.services.replay_runner import apply_action

    return apply_action(state, action)
