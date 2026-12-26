"""Run a real-time replay through the deterministic engine.

``run_rt_replay`` is the server-side twin of ``runRtReplay`` in
``frontend/src/engine/rtReplay.ts``: it rebuilds the fight from the setup and feeds each
tick's recorded actions to the engine, so the server reaches the same state the client
did by taking the same steps. A replay that breaks a rule — a cast on cooldown, a jump
while already airborne, a fight that continues after it ended — raises instead of
drifting into a plausible-looking result.

Nothing here touches a clock, a database or a request.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.services import rt_engine
from app.services.rt_replay_codec import RT_REPLAY_VERSION, RtReplay, RtReplayError


@dataclass(frozen=True)
class RtReplayRun:
    """The result of running a real-time replay."""

    state: rt_engine.RtState
    events: tuple[dict[str, Any], ...]
    #: The state after each tick, for frame-by-frame playback.
    frames: tuple[rt_engine.RtState, ...]


def run_rt_replay(rules: dict[str, Any], replay: RtReplay) -> RtReplayRun:
    """Rebuild a fight from its replay. Raises when the replay does not match the engine."""
    if replay.version != RT_REPLAY_VERSION:
        raise RtReplayError(f"unsupported replay version {replay.version}")
    if replay.setup.contract_version != rules["contract_version"]:
        raise RtReplayError(
            f"replay was recorded against contract {replay.setup.contract_version}, "
            f"engine has {rules['contract_version']}"
        )

    state = rt_engine.create_rt_fight(
        rules,
        replay.setup.villain_id,
        [
            {
                "hero_id": hero.hero_id,
                "tier": hero.tier,
                "side": hero.side,
                "tools": list(hero.tools),
                "upgrades": list(hero.upgrades),
                "attack_levels": dict(
                    zip(("basic", "skill", "ult"), hero.attack_levels, strict=True)
                ),
            }
            for hero in replay.setup.heroes
        ],
        replay.setup.difficulty_id,
        replay.setup.seed,
    )

    by_tick: dict[int, list[dict[str, Any]]] = {}
    for recorded in replay.actions:
        by_tick.setdefault(recorded["tick"], []).append(recorded["action"])

    events: list[dict[str, Any]] = []
    frames: list[rt_engine.RtState] = [state]

    for tick in range(replay.ticks):
        if state.status != "ongoing":
            raise RtReplayError(f"replay continues after the fight {state.status}")
        state, tick_events = rt_engine.step_rt(state, by_tick.get(tick, []))
        events.extend(tick_events)
        frames.append(state)

    return RtReplayRun(state=state, events=tuple(events), frames=tuple(frames))
