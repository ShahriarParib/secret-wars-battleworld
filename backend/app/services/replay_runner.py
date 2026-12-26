"""Run a replay through the deterministic engine.

``run_replay`` is the server-side twin of ``runReplay`` in
``frontend/src/engine/replayRecorder.ts``: it rebuilds the fight from the setup and
the action list, and it fails loudly when the recorded actor is not the one the turn
queue produced. A tampered replay therefore cannot drift into a plausible-looking
result; it raises.

Nothing here touches a clock, a database or a request. The caller decides what to do
with the outcome.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.services import sim_engine
from app.services.replay_codec import REPLAY_VERSION, Replay, ReplayError


@dataclass(frozen=True)
class ReplayRun:
    """The result of running a replay."""

    state: sim_engine.FightState
    events: tuple[dict[str, Any], ...]
    #: The state after each action, for frame-by-frame playback.
    frames: tuple[sim_engine.FightState, ...]


def hero_id_at(state: sim_engine.FightState, index: int) -> str:
    """Return the combatant id of the hero at a party index."""
    if not 0 <= index < len(state.heroes):
        raise ReplayError(f"no hero at index {index}")
    return state.heroes[index].id


def apply_action(
    state: sim_engine.FightState, action: dict[str, Any]
) -> tuple[sim_engine.FightState, list[dict[str, Any]]]:
    """Apply one action to a fight state.

    Turn-consuming actions advance the CTB queue first and verify that the queue picked
    the recorded actor. Team-Ups and phase-transition completions are interrupts: they
    resolve against the state as it stands and leave the queue untouched.
    """
    kind = action.get("kind")

    if kind == "phase_complete":
        return sim_engine.complete_phase_transition(state), []

    if kind == "team_up":
        return sim_engine.perform_team_up(
            state, action["synergy_id"], hero_id_at(state, action["hero"])
        )

    if kind == "lane":
        return sim_engine.perform_lane_change(
            state, hero_id_at(state, action["hero"]), action["lane"]
        )

    if kind == "guard":
        return sim_engine.perform_guard(state, hero_id_at(state, action["hero"]))

    if kind == "swap":
        return sim_engine.perform_hot_swap(state, hero_id_at(state, action["hero"]))

    if kind == "ability":
        advanced, actor_id = sim_engine.advance_to_next_actor(state)
        hero_id = hero_id_at(advanced, action["hero"])
        if actor_id != hero_id:
            raise ReplayError(f"turn queue picked {actor_id}, replay expected {hero_id}")
        return sim_engine.perform_hero_action(advanced, hero_id, action["slot"], action.get("part"))

    if kind == "villain":
        advanced, actor_id = sim_engine.advance_to_next_actor(state)
        if actor_id != advanced.villain.id:
            raise ReplayError(
                f"turn queue picked {actor_id}, replay expected {advanced.villain.id}"
            )
        return sim_engine.perform_villain_action(advanced)

    raise ReplayError(f"unknown action kind {kind!r}")


def run_replay(rules: dict[str, Any], replay: Replay) -> ReplayRun:
    """Rebuild a fight from its replay. Raises when the replay does not match the engine."""
    if replay.version != REPLAY_VERSION:
        raise ReplayError(f"unsupported replay version {replay.version}")
    if replay.setup.contract_version != rules["contract_version"]:
        raise ReplayError(
            f"replay was recorded against contract {replay.setup.contract_version}, "
            f"engine has {rules['contract_version']}"
        )

    state = sim_engine.create_fight(
        rules,
        replay.setup.villain_id,
        [{"hero_id": hero_id, "tier": tier} for hero_id, tier in replay.setup.heroes],
        replay.setup.difficulty_id,
        replay.setup.seed,
    )

    events: list[dict[str, Any]] = []
    frames: list[sim_engine.FightState] = [state]

    for action in replay.actions:
        if state.status != "ongoing":
            raise ReplayError(f"replay continues after the fight {state.status}")
        state, action_events = apply_action(state, action)
        events.extend(action_events)
        frames.append(state)

    return ReplayRun(state=state, events=tuple(events), frames=tuple(frames))
