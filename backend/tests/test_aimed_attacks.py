"""Aimed attacks: the villain body part a hero ability is pointed at.

These are the server half of the TypeScript ``hero actions`` and ``replay`` aiming tests
in ``frontend/src/engine/tests/engine.test.ts``. Both sides read the same contract values
and the same replay token, so a run a browser records and a run the server re-simulates
cannot disagree about which part was struck.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from app.services import sim_engine
from app.services.replay_codec import Replay, ReplayError, ReplaySetup, decode_replay, encode_replay
from app.services.replay_runner import apply_action, run_replay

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
PARTS = RULES["combat"]["body_parts"]["parts"]
DEFAULT_ID = str(RULES["combat"]["body_parts"]["default_id"])


def _fight() -> sim_engine.FightState:
    return sim_engine.create_fight(RULES, "ultron_prime", FULL_PARTY, "STANDARD", 7)


def _part(region: str) -> dict[str, Any]:
    part = next((entry for entry in PARTS if entry["region"] == region), None)
    assert part is not None, f"the contract has no {region} part"
    assert isinstance(part, dict)
    return part


def _dealt(events: list[dict[str, Any]]) -> dict[str, Any]:
    dealt = [event for event in events if event["type"] == "damage_dealt"]
    assert len(dealt) == 1
    return dealt[0]


def _damage(events: list[dict[str, Any]]) -> int:
    return int(_dealt(events)["amount"])


def test_the_default_part_is_neutral() -> None:
    default = sim_engine.find_body_part(RULES)

    assert default["id"] == DEFAULT_ID
    assert default["damage_pct"] == 100
    assert default["extra_break_pips"] == 0


def test_an_unaimed_attack_prices_exactly_as_the_default_part() -> None:
    unaimed = sim_engine.perform_hero_action(_fight(), "hero_0", "basic")
    aimed = sim_engine.perform_hero_action(_fight(), "hero_0", "basic", DEFAULT_ID)

    assert aimed[0].villain.hp == unaimed[0].villain.hp
    assert aimed[0].villain.armor_pips == unaimed[0].villain.armor_pips


def test_the_aimed_part_scales_damage_and_names_itself_on_the_event() -> None:
    head = _part("head")
    leg = _part("leg")
    assert head["damage_pct"] > 100
    assert leg["damage_pct"] < 100

    plain_state, plain_events = sim_engine.perform_hero_action(_fight(), "hero_0", "basic")
    high_state, high_events = sim_engine.perform_hero_action(
        _fight(), "hero_0", "basic", head["id"]
    )
    low_state, low_events = sim_engine.perform_hero_action(_fight(), "hero_0", "basic", leg["id"])

    assert _dealt(high_events)["body_part"] == head["id"]
    assert _dealt(low_events)["body_part"] == leg["id"]
    assert _damage(high_events) > _damage(plain_events)
    assert _damage(low_events) < _damage(plain_events)
    assert high_state.villain.hp < plain_state.villain.hp < low_state.villain.hp


def test_the_aimed_part_adds_its_extra_break_pips() -> None:
    leg = _part("leg")
    assert leg["extra_break_pips"] > 0

    plain_state, _events = sim_engine.perform_hero_action(_fight(), "hero_0", "basic")
    aimed_state, _aimed_events = sim_engine.perform_hero_action(
        _fight(), "hero_0", "basic", leg["id"]
    )

    assert (
        aimed_state.villain.armor_pips == plain_state.villain.armor_pips + leg["extra_break_pips"]
    )


def test_an_unknown_part_is_refused() -> None:
    with pytest.raises(sim_engine.EngineError, match="unknown body part tail"):
        sim_engine.find_body_part(RULES, "tail")
    with pytest.raises(sim_engine.EngineError, match="unknown body part tail"):
        sim_engine.perform_hero_action(_fight(), "hero_0", "basic", "tail")


def test_an_aimed_ability_round_trips_through_the_wire_format() -> None:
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
            {"kind": "ability", "hero": 0, "slot": "basic", "part": "head"},
            {"kind": "ability", "hero": 1, "slot": "skill"},
        ),
    )
    text = encode_replay(replay)

    assert text.endswith("|a00:head,a11")
    assert decode_replay(text) == replay


def test_a_token_without_a_part_still_decodes_as_an_unaimed_ability() -> None:
    """Backwards compatibility: every replay recorded before aiming must still decode."""
    text = "swb-replay/1|1.0.0|ultron_prime|STANDARD|7|iron_man_mk85:3|a00,v"

    assert decode_replay(text).actions == (
        {"kind": "ability", "hero": 0, "slot": "basic"},
        {"kind": "villain"},
    )


def test_a_malformed_aim_suffix_is_rejected() -> None:
    text = "swb-replay/1|1.0.0|ultron_prime|STANDARD|7|iron_man_mk85:3|a00:"

    with pytest.raises(ReplayError, match="bad action token"):
        decode_replay(text)


def test_an_aimed_replay_re_simulates_identically() -> None:
    state = _fight()
    actions: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []

    for turn in range(40):
        if state.status != "ongoing":
            break
        # Peek at the queue without consuming it: apply_action advances it itself.
        peek, actor_id = sim_engine.advance_to_next_actor(state)
        if actor_id == peek.villain.id:
            action: dict[str, Any] = {"kind": "villain"}
        else:
            index = next(i for i, hero in enumerate(peek.heroes) if hero.id == actor_id)
            action = {
                "kind": "ability",
                "hero": index,
                "slot": "basic",
                "part": PARTS[turn % len(PARTS)]["id"],
            }
        state, action_events = apply_action(state, action)
        events.extend(action_events)
        actions.append(action)

    replay = Replay(
        version=1,
        setup=ReplaySetup(
            contract_version=str(RULES["contract_version"]),
            villain_id="ultron_prime",
            difficulty_id="STANDARD",
            seed=7,
            heroes=tuple((entry["hero_id"], entry["tier"]) for entry in FULL_PARTY),
        ),
        actions=tuple(actions),
    )
    run = run_replay(RULES, replay)

    assert run.state == state
    assert list(run.events) == events
    assert any(event.get("body_part") is not None for event in run.events)
