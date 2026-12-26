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
    RT_REPLAY_VERSION,
    RtReplay,
    RtReplayError,
    RtReplayHero,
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
    hero = state.hero
    telegraph = state.telegraph
    return {
        "tick": state.tick,
        "status": state.status,
        "prng": state.prng,
        "damage_taken": state.damage_taken,
        "entry_attack_pending": state.entry_attack_pending,
        "pending_phase_transition": state.pending_phase_transition,
        "dodges": state.dodges,
        "jumps": state.jumps,
        "crouches": state.crouches,
        "casts": state.casts,
        "shots": [
            {
                "hero_id": shot.hero_id,
                "slot": shot.slot,
                "part_id": shot.part_id,
                "ticks_left": shot.ticks_left,
                "total_ticks": shot.total_ticks,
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
                "total_ticks": telegraph.total_ticks,
                "x": telegraph.x,
                "y": telegraph.y,
                "half_width": telegraph.half_width,
                "radius": telegraph.radius,
                "travel_ticks": telegraph.travel_ticks,
                "launched": telegraph.launched,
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
            "stun_ticks": villain.stun_ticks,
            "rage": villain.rage,
            "overload_ticks": villain.overload_ticks,
            "phase": villain.phase,
            "move_index": villain.move_index,
            "collapse_countdown": villain.collapse_countdown,
            "invulnerable": villain.invulnerable,
            "attack_timer": villain.attack_timer,
            "pattern_index": villain.pattern_index,
        },
        "hero": {
            "id": hero.id,
            "hero_id": hero.hero_id,
            "hp": hero.hp,
            "max_hp": hero.max_hp,
            "atk": hero.atk,
            "def": hero.def_,
            "crit": hero.crit,
            "energy": hero.energy,
            "shield": hero.shield,
            "cooldowns": dict(hero.cooldowns),
            "side": hero.side,
            "x": hero.x,
            "y": hero.y,
            "jump_ticks": hero.jump_ticks,
            "cast_lock": hero.cast_lock,
            "crouching": hero.crouching,
            "tools": list(hero.tools),
        },
    }


def hero_setup(hero: dict[str, Any]) -> RtReplayHero:
    """The replay hero a parity vector's setup describes."""
    return RtReplayHero(
        hero_id=hero["hero_id"],
        side=hero.get("side", "left"),
        tier=hero["tier"],
        tools=tuple(hero.get("tools", ())),
        upgrades=tuple(hero.get("upgrades", ())),
    )


def replay_of(vector: dict[str, Any]) -> RtReplay:
    """Build a replay from one parity vector."""
    setup = vector["setup"]
    return RtReplay(
        version=RT_REPLAY_VERSION,
        setup=RtReplaySetup(
            contract_version=str(RULES["contract_version"]),
            villain_id=setup["villain_id"],
            difficulty_id=setup["difficulty_id"],
            seed=setup["seed"],
            heroes=tuple(hero_setup(hero) for hero in setup["heroes"]),
        ),
        ticks=vector["ticks"],
        actions=tuple(vector["actions"]),
    )


def engine_heroes(replay: RtReplay) -> list[dict[str, Any]]:
    """The engine setup a replay carries."""
    return [
        {
            "hero_id": hero.hero_id,
            "tier": hero.tier,
            "side": hero.side,
            "tools": list(hero.tools),
            "upgrades": list(hero.upgrades),
        }
        for hero in replay.setup.heroes
    ]


def opening_state(villain_id: str = "ultron_prime") -> rt_engine.RtState:
    """A standard one-hero fight used by the query tests."""
    return rt_engine.create_rt_fight(
        RULES,
        villain_id,
        [{"hero_id": "iron_man_mk85", "tier": 3, "side": "left"}],
        "STANDARD",
        7,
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
        engine_heroes(replay),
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
        version=RT_REPLAY_VERSION,
        setup=RtReplaySetup(
            str(RULES["contract_version"]),
            "ultron_prime",
            "STANDARD",
            3,
            (RtReplayHero("iron_man_mk85", "right", 1, ("emp_charge",), ("arc_focus",)),),
        ),
        ticks=12,
        actions=(
            {"tick": 0, "action": {"kind": "phase_complete"}},
            {"tick": 1, "action": {"kind": "cast", "slot": "skill", "part": "head"}},
            {"tick": 2, "action": {"kind": "cast", "slot": "basic"}},
            {"tick": 3, "action": {"kind": "jump"}},
            {"tick": 4, "action": {"kind": "crouch", "active": True}},
            {"tick": 5, "action": {"kind": "crouch", "active": False}},
            {"tick": 6, "action": {"kind": "tool", "tool_id": "emp_charge"}},
        ),
    )

    decoded = decode_rt_replay(encode_rt_replay(replay))

    assert decoded == replay
    assert decoded.setup.heroes[0].side == "right"
    assert decoded.setup.heroes[0].tools == ("emp_charge",)
    assert decoded.setup.heroes[0].upgrades == ("arc_focus",)


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("too|few|fields", "expected 8 fields"),
        (
            "swb-rt/9|1|ultron_prime|STANDARD|1|iron_man_mk85:left:0::|0|",
            "bad replay prefix",
        ),
        (
            "swb-rt/5|1|ultron_prime|STANDARD|x|iron_man_mk85:left:0:::1.1.1|0|",
            "bad seed or tick count",
        ),
        (
            "swb-rt/5|1|ultron_prime|STANDARD|1|iron_man_mk85:left:0:::1.1.1|-1|",
            "bad tick count",
        ),
        ("swb-rt/5|1|ultron_prime|STANDARD|1|IRON:left:0:::1.1.1|0|", "bad hero entry"),
        (
            "swb-rt/5|1|ultron_prime|STANDARD|1|iron_man_mk85:middle:0:::1.1.1|0|",
            "bad hero entry",
        ),
        (
            "swb-rt/5|1|ultron_prime|STANDARD|1|iron_man_mk85:left:0:::1.1.1|1|0:q",
            "bad action token",
        ),
        (
            "swb-rt/5|1|ultron_prime|STANDARD|1|iron_man_mk85:left:0:::1.1.1|1|no-tick",
            "bad action entry",
        ),
    ],
)
def test_codec_rejects_malformed_input(text: str, message: str) -> None:
    with pytest.raises(RtReplayError, match=message):
        decode_rt_replay(text)


def test_encoder_rejects_an_unknown_action_or_slot() -> None:
    setup = RtReplaySetup(
        str(RULES["contract_version"]),
        "ultron_prime",
        "STANDARD",
        3,
        (RtReplayHero("iron_man_mk85", "left", 0, (), ()),),
    )

    with pytest.raises(RtReplayError, match="unknown ability slot"):
        encode_rt_replay(
            RtReplay(
                RT_REPLAY_VERSION, setup, 1, ({"tick": 0, "action": {"kind": "cast", "slot": "x"}},)
            )
        )
    with pytest.raises(RtReplayError, match="unknown action kind"):
        encode_rt_replay(
            RtReplay(RT_REPLAY_VERSION, setup, 1, ({"tick": 0, "action": {"kind": "fly"}},))
        )
    with pytest.raises(RtReplayError, match=r"crouch\.active must be a boolean"):
        encode_rt_replay(
            RtReplay(
                RT_REPLAY_VERSION,
                setup,
                1,
                ({"tick": 0, "action": {"kind": "crouch", "active": 1}},),
            )
        )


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
        run_rt_replay(
            RULES, RtReplay(RT_REPLAY_VERSION, other_contract, replay.ticks, replay.actions)
        )

    finished = replay_of(
        next(vector for vector in VECTORS["vectors"] if vector["final_status"] == "won")
    )
    with pytest.raises(RtReplayError, match="continues after the fight"):
        run_rt_replay(
            RULES,
            RtReplay(RT_REPLAY_VERSION, finished.setup, finished.ticks + 1, finished.actions),
        )


def test_queries_reflect_the_current_fight() -> None:
    state = opening_state()
    hero = state.hero

    assert rt_engine.can_cast(state, "basic")
    assert rt_engine.can_jump(state)
    assert rt_engine.can_crouch(state, True)
    assert not rt_engine.can_use_tool(state, "emp_charge")
    assert rt_engine.rt_villain_move(state) is None
    assert rt_engine.is_rt_broken(state) is False
    assert rt_engine.rt_turns_taken(state) == 0
    assert rt_engine.rt_ability_for(hero, "basic", RULES)["id"]


def test_a_refused_action_never_changes_the_fight() -> None:
    state = opening_state()

    for actions in (
        [{"kind": "jump"}, {"kind": "jump"}],
        [{"kind": "crouch", "active": True}, {"kind": "crouch", "active": True}],
        [{"kind": "cast", "slot": "ult"}],
        [{"kind": "tool", "tool_id": "emp_charge"}],
        [{"kind": "fly"}],
    ):
        with pytest.raises(rt_engine.EngineError):
            rt_engine.step_rt(state, actions)

    assert state == opening_state()


def test_jump_and_crouch_are_authoritative_postures() -> None:
    state = opening_state()
    jumping, events = rt_engine.step_rt(state, [{"kind": "jump"}])
    hero = jumping.hero
    assert hero.jump_ticks == RULES["combat"]["realtime"]["hero"]["jump_ticks"] - 1
    assert events == [{"type": "jump_started", "hero_id": hero.id}]
    assert not rt_engine.can_jump(jumping)

    crouched, events = rt_engine.step_rt(state, [{"kind": "crouch", "active": True}])
    assert crouched.hero.crouching is True
    assert events == [{"type": "crouch_changed", "hero_id": hero.id, "active": True}]

    standing, _events = rt_engine.step_rt(crouched, [{"kind": "crouch", "active": False}])
    assert standing.hero.crouching is False


def test_the_entry_strike_lands_on_the_side_specific_part() -> None:
    entry = RULES["combat"]["realtime"]["entry"]
    for side in entry["sides"]:
        state = rt_engine.create_rt_fight(
            RULES,
            "ultron_prime",
            [{"hero_id": "iron_man_mk85", "tier": 3, "side": side}],
            "STANDARD",
            7,
        )
        landed: list[dict[str, Any]] = []
        for _tick in range(entry["entry_attack_ticks"] + 2):
            state, events = rt_engine.step_rt(state, [])
            landed.extend(event for event in events if event["type"] == "entry_attack_landed")
        assert state.hero.x == entry["hero_x"][side]
        assert landed
        assert landed[0]["part_id"] == entry["entry_attack_part"][side]
        assert landed[0]["side"] == side


def test_the_villain_keeps_attacking_while_the_hero_casts() -> None:
    state = opening_state()
    hits = 0
    casts = 0
    for tick in range(900):
        if state.status != "ongoing":
            break
        actions = (
            [{"kind": "cast", "slot": "basic"}]
            if tick % 30 == 0 and rt_engine.can_cast(state, "basic")
            else []
        )
        state, events = rt_engine.step_rt(state, actions)
        casts += sum(1 for event in events if event["type"] == "cast")
        hits += sum(1 for event in events if event["type"] == "attack_landed")

    assert casts > 0
    assert hits > 0


def test_a_finished_fight_cannot_advance() -> None:
    state = replace(opening_state(), status="won")

    with pytest.raises(rt_engine.EngineError, match="fight is over"):
        rt_engine.step_rt(state, [])
