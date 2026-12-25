"""Python real-time engine, replay codec and playback tests.

The browser and server must rebuild the same fight from the same tick-indexed actions.
These tests run every shipped parity vector through the Python engine, compare its state
and event digests at every checkpoint, and pin the strict rejection rules of the wire
format that protects server verification.
"""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from typing import Any, cast

import pytest
from app.services import rt_engine
from app.services.rt_replay_codec import (
    RtReplay,
    RtReplayError,
    RtReplaySetup,
    decode_rt_replay,
    encode_rt_replay,
)
from app.services.rt_replay_runner import run_rt_replay
from app.services.rules_loader import load_rules

RULES, _DIGEST = load_rules("contracts/game_rules.v1.json")
REPO_ROOT = Path(__file__).resolve().parents[2]
VECTORS = cast(
    dict[str, Any],
    json.loads((REPO_ROOT / "contracts" / "rt_parity_vectors.json").read_text(encoding="utf-8")),
)


def canonical(value: object) -> str:
    """The canonical JSON form used by the vector generator."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def state_digest(state: rt_engine.RtState) -> dict[str, Any]:
    """The state fields both engines must agree on."""
    villain = state.villain
    telegraph = state.telegraph
    return {
        "tick": state.tick,
        "status": state.status,
        "field_index": state.field_index,
        "synergy_gauge": state.synergy_gauge,
        "damage_taken": state.damage_taken,
        "dodges": state.dodges,
        "guards": state.guards,
        "swap_cooldown": state.swap_cooldown,
        "shots": [
            {
                "hero_id": shot.hero_id,
                "slot": shot.slot,
                "part_id": shot.part_id,
                "ticks_left": shot.ticks_left,
            }
            for shot in state.shots
        ],
        "telegraph": (
            None
            if telegraph is None
            else {
                "pattern_id": telegraph.pattern_id,
                "kind": telegraph.kind,
                "power_pct": telegraph.power_pct,
                "ticks_left": telegraph.ticks_left,
                "x": telegraph.x,
                "y": telegraph.y,
                "half_width": telegraph.half_width,
                "radius": telegraph.radius,
                "travel_ticks": telegraph.travel_ticks,
                "unblockable": telegraph.unblockable,
            }
        ),
        "villain": {
            "hp": villain.hp,
            "max_hp": villain.max_hp,
            "shield": villain.shield,
            "armor_pips": villain.armor_pips,
            "break_pips": villain.break_pips,
            "stagger_ticks": villain.stagger_ticks,
            "rage": villain.rage,
            "overload_ticks": villain.overload_ticks,
            "phase": villain.phase,
            "move_index": villain.move_index,
            "collapse_countdown": villain.collapse_countdown,
            "invulnerable": villain.invulnerable,
            "attack_timer": villain.attack_timer,
            "pattern_index": villain.pattern_index,
        },
        "heroes": [
            {
                "id": hero.id,
                "hp": hero.hp,
                "energy": hero.energy,
                "shield": hero.shield,
                "cooldowns": dict(hero.cooldowns),
                "x": hero.x,
                "y": hero.y,
                "dash_ticks": hero.dash_ticks,
                "iframe_ticks": hero.iframe_ticks,
                "guard_ticks": hero.guard_ticks,
                "guard_cooldown": hero.guard_cooldown,
                "reflect_pct": hero.reflect_pct,
            }
            for hero in state.heroes
        ],
    }


def replay_of(vector: dict[str, Any]) -> RtReplay:
    """Build a replay from one parity vector."""
    setup = vector["setup"]
    return RtReplay(
        version=2,
        setup=RtReplaySetup(
            contract_version=str(RULES["contract_version"]),
            villain_id=setup["villain_id"],
            difficulty_id=setup["difficulty_id"],
            seed=setup["seed"],
            heroes=tuple((hero["hero_id"], hero["tier"]) for hero in setup["heroes"]),
        ),
        ticks=vector["ticks"],
        actions=tuple(vector["actions"]),
    )


def opening_state(villain_id: str = "ultron_prime") -> rt_engine.RtState:
    """A standard one-hero fight used by the query tests."""
    return rt_engine.create_rt_fight(
        RULES, villain_id, [{"hero_id": "iron_man_mk85", "tier": 3}], "STANDARD", 7
    )


@pytest.mark.parametrize("vector", VECTORS["vectors"], ids=lambda value: value["id"])
def test_every_parity_vector_rebuilds_exactly(vector: dict[str, Any]) -> None:
    replay = replay_of(vector)
    by_tick: dict[int, list[dict[str, Any]]] = {}
    for recorded in replay.actions:
        by_tick.setdefault(recorded["tick"], []).append(recorded["action"])

    state = rt_engine.create_rt_fight(
        RULES,
        replay.setup.villain_id,
        [{"hero_id": hero_id, "tier": tier} for hero_id, tier in replay.setup.heroes],
        replay.setup.difficulty_id,
        replay.setup.seed,
    )
    frames = [state]
    events: list[list[dict[str, Any]]] = [[]]

    for tick in range(replay.ticks):
        state, tick_events = rt_engine.step_rt(state, by_tick.get(tick, []))
        frames.append(state)
        events.append([*events[-1], *tick_events])

    for index, checkpoint in enumerate(vector["checkpoints"]):
        assert canonical(state_digest(frames[checkpoint])) == vector["state_digests"][index]
        assert canonical(events[checkpoint]) == vector["event_digests"][index]

    assert state.status == vector["final_status"]
    if vector["score"] is None:
        assert vector["final_status"] != "won"
    else:
        assert rt_engine.score_rt_fight(state) == vector["score"]


@pytest.mark.parametrize("vector", VECTORS["vectors"], ids=lambda value: value["id"])
def test_compact_replay_round_trips_and_playback_matches(vector: dict[str, Any]) -> None:
    replay = replay_of(vector)

    decoded = decode_rt_replay(encode_rt_replay(replay))

    assert decoded == replay
    assert run_rt_replay(RULES, decoded).state == run_rt_replay(RULES, replay).state


def test_codec_covers_every_action_shape() -> None:
    replay = RtReplay(
        version=2,
        setup=RtReplaySetup(
            str(RULES["contract_version"]), "ultron_prime", "STANDARD", 3, (("iron_man_mk85", 1),)
        ),
        ticks=12,
        actions=(
            {"tick": 0, "action": {"kind": "guard"}},
            {"tick": 1, "action": {"kind": "phase_complete"}},
            {"tick": 2, "action": {"kind": "cast", "slot": "skill", "part": "head"}},
            {"tick": 3, "action": {"kind": "move", "dx": -1, "dy": 1}},
            {"tick": 4, "action": {"kind": "dash", "dx": 1, "dy": -1}},
            {"tick": 5, "action": {"kind": "team_up", "synergy_id": "charged_repulsor"}},
            {"tick": 6, "action": {"kind": "swap", "hero": 1}},
        ),
    )

    assert decode_rt_replay(encode_rt_replay(replay)) == replay


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("too|few|fields", "expected 8 fields"),
        ("swb-rt/9|1|ultron_prime|STANDARD|1|iron_man_mk85:0|0|", "bad replay prefix"),
        ("swb-rt/2|1|ultron_prime|STANDARD|x|iron_man_mk85:0|0|", "bad seed or tick count"),
        ("swb-rt/2|1|ultron_prime|STANDARD|1|iron_man_mk85:0|-1|", "bad tick count"),
        ("swb-rt/2|1|ultron_prime|STANDARD|1|IRON:0|0|", "bad hero entry"),
        ("swb-rt/2|1|ultron_prime|STANDARD|1|iron_man_mk85:0|1|0:q", "bad action token"),
        ("swb-rt/2|1|ultron_prime|STANDARD|1|iron_man_mk85:0|1|no-tick", "bad action entry"),
    ],
)
def test_codec_rejects_malformed_input(text: str, message: str) -> None:
    with pytest.raises(RtReplayError, match=message):
        decode_rt_replay(text)


def test_encoder_rejects_an_unknown_action_or_slot() -> None:
    setup = RtReplaySetup(
        str(RULES["contract_version"]), "ultron_prime", "STANDARD", 3, (("iron_man_mk85", 0),)
    )

    with pytest.raises(RtReplayError, match="unknown ability slot"):
        encode_rt_replay(
            RtReplay(2, setup, 1, ({"tick": 0, "action": {"kind": "cast", "slot": "x"}},))
        )
    with pytest.raises(RtReplayError, match="unknown action kind"):
        encode_rt_replay(RtReplay(2, setup, 1, ({"tick": 0, "action": {"kind": "fly"}},)))


def test_runner_rejects_the_wrong_version_contract_and_overrun() -> None:
    replay = replay_of(VECTORS["vectors"][0])

    with pytest.raises(RtReplayError, match="unsupported replay version"):
        run_rt_replay(RULES, RtReplay(1, replay.setup, replay.ticks, replay.actions))

    other_contract = RtReplaySetup(
        "other",
        replay.setup.villain_id,
        replay.setup.difficulty_id,
        replay.setup.seed,
        replay.setup.heroes,
    )
    with pytest.raises(RtReplayError, match="recorded against contract"):
        run_rt_replay(RULES, RtReplay(2, other_contract, replay.ticks, replay.actions))

    finished = replay_of(
        next(vector for vector in VECTORS["vectors"] if vector["final_status"] == "won")
    )
    with pytest.raises(RtReplayError, match="continues after the fight"):
        run_rt_replay(RULES, RtReplay(2, finished.setup, finished.ticks + 1, finished.actions))


def test_queries_reflect_the_current_fight() -> None:
    state = opening_state()
    hero = rt_engine.field_hero(state)

    assert rt_engine.can_cast(state, "basic")
    assert rt_engine.can_dash(state)
    assert rt_engine.can_guard(state)
    assert not rt_engine.can_rt_swap(state, 0)
    assert not rt_engine.can_rt_swap(state, 4)
    assert not rt_engine.can_rt_team_up(state, "missing")
    assert rt_engine.rt_villain_move(state) is None
    assert rt_engine.is_rt_broken(state) is False
    assert rt_engine.rt_turns_taken(state) == 0
    assert rt_engine.rt_ability_for(hero, "basic", RULES)["id"]


def test_a_refused_action_never_changes_the_fight() -> None:
    state = opening_state()

    for actions in (
        [{"kind": "dash", "dx": 0, "dy": 0}, {"kind": "dash", "dx": 0, "dy": 0}],
        [{"kind": "guard"}, {"kind": "guard"}],
        [{"kind": "cast", "slot": "ult"}],
        [{"kind": "swap", "hero": 0}],
        [{"kind": "team_up", "synergy_id": "charged_repulsor"}],
        [{"kind": "fly"}],
    ):
        with pytest.raises(rt_engine.EngineError):
            rt_engine.step_rt(state, actions)

    assert state == opening_state()


def test_a_finished_fight_cannot_advance() -> None:
    state = replace(opening_state(), status="won")

    with pytest.raises(rt_engine.EngineError, match="fight is over"):
        rt_engine.step_rt(state, [])
