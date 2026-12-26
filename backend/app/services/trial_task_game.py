"""Server mirror of ``frontend/src/engine/trialTaskGame.ts``.

Each hero task opens one of the four contract trials. A run is rebuilt from its server
seed and fixed-tick presses; score, rank and completion are derived here, never accepted
from the client.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any, Final, cast

from app.services.sim_engine import create_prng, next_int

TRIAL_TASK_REPLAY_VERSION: Final = 2
TRIAL_TASK_REPLAY_PREFIX: Final = "swb-task-trial"
_PRESS_ENTRY: Final = re.compile(r"^\d+$")
COMPLETION_RANK: Final = "C"
MAX_SAFE_INTEGER: Final = 9007199254740991


class TrialTaskGameError(ValueError):
    """A trial task-game replay or contract entry is malformed."""


@dataclass(frozen=True)
class TrialTaskReplay:
    """Everything needed to rebuild one hero trial."""

    contract_version: str
    game_id: str
    task_id: str
    hero_id: str
    seed: int
    ticks: int
    presses: tuple[int, ...]


@dataclass(frozen=True)
class TrialTaskResult:
    """The authoritative result of a rebuilt trial."""

    score: int
    rank: str
    perfects: int
    goods: int
    misses: int
    best_streak: int
    locks: int
    completed: bool


def _trial(rules: dict[str, Any], game_id: str) -> dict[str, Any]:
    trial = next((entry for entry in rules["trials"] if entry["id"] == game_id), None)
    if trial is None:
        raise TrialTaskGameError(f"contract has no trial {game_id}")
    return cast(dict[str, Any], trial)


def _block(trial: dict[str, Any], name: str) -> dict[str, Any]:
    block = trial.get(name)
    if not isinstance(block, dict):
        raise TrialTaskGameError(f"trial {trial['id']} has no {name} block")
    return block


def _normalise(angle: float) -> float:
    return math.fmod(math.fmod(angle, 360.0) + 360.0, 360.0)


def _angle_delta(from_deg: float, to_deg: float) -> float:
    raw = math.fmod(math.fmod(to_deg - from_deg, 360.0) + 540.0, 360.0) - 180.0
    return 180.0 if raw == -180.0 else raw


def _grade(offset: float, good_half_width: float, perfect_fraction_pct: int) -> str:
    distance = abs(offset)
    perfect_half_width = good_half_width * perfect_fraction_pct / 100
    if distance <= perfect_half_width:
        return "perfect"
    return "good" if distance <= good_half_width else "miss"


def _rank(score: int, cutoffs: dict[str, Any]) -> str:
    for rank in ("S", "A", "B"):
        if score >= int(cutoffs[rank]):
            return rank
    return COMPLETION_RANK


def _hit_points(base: int, bonus: int, streak: int, cap: int | None = None) -> int:
    applied = streak if cap is None else min(streak, cap)
    return base + bonus * applied


def _next_target(prng: int, span: int, offset: float, sweet_spot: int) -> tuple[int, float]:
    prng, _value, index = next_int(prng, max(1, math.floor(span)))
    return prng, offset + sweet_spot + index


def _create(rules: dict[str, Any], game_id: str, seed: int) -> dict[str, Any]:
    trial = _trial(rules, game_id)
    prng = create_prng(seed)
    if game_id == "arc_calibration":
        arc = _block(trial, "arc")
        arcs: list[dict[str, Any]] = []
        for index in range(int(arc["arcs"])):
            angle = _normalise(360 / int(arc["arcs"]) * index)
            prng, target = _next_target(
                prng,
                360 - int(arc["sweet_spot_deg"]) * 2,
                angle,
                int(arc["sweet_spot_deg"]),
            )
            arcs.append(
                {
                    "angle": angle,
                    "target": _normalise(target),
                    "direction": 1 if index % 2 == 0 else -1,
                }
            )
        return {
            "game_id": game_id,
            "trial": trial,
            "prng": prng,
            "phase": "running",
            "elapsed_ms": 0.0,
            "rearm_ms": 0.0,
            "vent_ms": 0.0,
            "active_arc": 0,
            "arcs": arcs,
            "score": 0,
            "streak": 0,
            "best_streak": 0,
            "heat": 0,
            "perfects": 0,
            "goods": 0,
            "misses": 0,
            "locks": 0,
        }
    if game_id == "vibranium_ricochet":
        ricochet = _block(trial, "ricochet")
        prng, target = _next_target(
            prng,
            100 - int(ricochet["sweet_spot_pct"]) * 2,
            0.0,
            int(ricochet["sweet_spot_pct"]),
        )
        return {
            "game_id": game_id,
            "trial": trial,
            "prng": prng,
            "phase": "running",
            "elapsed_ms": 0.0,
            "rearm_ms": 0.0,
            "position": 0.0,
            "direction": 1,
            "target": target - 100 if target > 100 else target,
            "score": 0,
            "streak": 0,
            "best_streak": 0,
            "perfects": 0,
            "goods": 0,
            "misses": 0,
            "locks": 0,
        }
    if game_id == "bifrost_forge_surge":
        prng, _value, _index = next_int(prng, 100)
        return {
            "game_id": game_id,
            "trial": trial,
            "prng": prng,
            "phase": "running",
            "elapsed_ms": 0.0,
            "rearm_ms": 0.0,
            "stall_ms": 0.0,
            "cycle_ms": 0.0,
            "charge": 0.0,
            "surge": 0,
            "instability": 0,
            "surges": 0,
            "score": 0,
            "streak": 0,
            "best_streak": 0,
            "perfects": 0,
            "goods": 0,
            "misses": 0,
            "locks": 0,
        }
    if game_id == "sanctum_sigil_trace":
        prng, _value, _index = next_int(prng, 360)
        return {
            "game_id": game_id,
            "trial": trial,
            "prng": prng,
            "phase": "running",
            "elapsed_ms": 0.0,
            "rearm_ms": 0.0,
            "rotation": 0.0,
            "lit_node": 0,
            "trace": 0.0,
            "completions": 0,
            "score": 0,
            "streak": 0,
            "best_streak": 0,
            "perfects": 0,
            "goods": 0,
            "misses": 0,
            "locks": 0,
        }
    raise TrialTaskGameError(f"no task game for {game_id}")


def _step(state: dict[str, Any], dt_ms: float) -> dict[str, Any]:
    if dt_ms <= 0 or state["phase"] == "finished":
        return state
    game_id = state["game_id"]
    next_state = {**state}
    if game_id == "arc_calibration":
        arc = _block(state["trial"], "arc")
        elapsed = min(float(arc["duration_ms"]), state["elapsed_ms"] + dt_ms)
        venting = state["phase"] == "venting"
        spin_speed = min(
            float(arc["max_spin_deg_per_s"]),
            float(arc["base_spin_deg_per_s"]) + float(arc["spin_gain_deg_per_s"]) * state["locks"],
        )
        spin = 0.0 if venting else spin_speed * dt_ms / 1000
        next_state["arcs"] = [
            {
                **entry,
                "angle": _normalise(entry["angle"] + spin * entry["direction"]),
            }
            for entry in state["arcs"]
        ]
        vent_ms = max(0.0, state["vent_ms"] - dt_ms) if venting else state["vent_ms"]
        vent_finished = venting and vent_ms == 0
        next_state.update(
            phase="finished"
            if elapsed >= float(arc["duration_ms"])
            else "running"
            if vent_finished
            else state["phase"],
            elapsed_ms=elapsed,
            rearm_ms=max(0.0, state["rearm_ms"] - dt_ms),
            vent_ms=vent_ms,
            heat=0 if vent_finished else state["heat"],
        )
        return next_state
    if game_id == "vibranium_ricochet":
        ricochet = _block(state["trial"], "ricochet")
        elapsed = min(float(ricochet["duration_ms"]), state["elapsed_ms"] + dt_ms)
        sweep_ms = max(
            float(ricochet["min_sweep_ms"]),
            float(ricochet["base_sweep_ms"]) - float(ricochet["sweep_gain_ms"]) * state["locks"],
        )
        position = state["position"] + 100 * dt_ms / sweep_ms * state["direction"]
        direction = state["direction"]
        if position >= 100:
            position = 200 - position
            direction = -1
        elif position <= 0:
            position = -position
            direction = 1
        next_state.update(
            phase="finished" if elapsed >= float(ricochet["duration_ms"]) else state["phase"],
            elapsed_ms=elapsed,
            rearm_ms=max(0.0, state["rearm_ms"] - dt_ms),
            position=position,
            direction=direction,
        )
        return next_state
    if game_id == "bifrost_forge_surge":
        forge = _block(state["trial"], "forge")
        elapsed = min(float(forge["duration_ms"]), state["elapsed_ms"] + dt_ms)
        stalled = state["phase"] == "stalled"
        stall_ms = max(0.0, state["stall_ms"] - dt_ms) if stalled else state["stall_ms"]
        stall_finished = stalled and stall_ms == 0
        cycle_ms = state["cycle_ms"] if stalled else state["cycle_ms"] + dt_ms
        cycle = max(
            float(forge["min_cycle_ms"]),
            float(forge["base_cycle_ms"]) - float(forge["cycle_gain_ms"]) * state["locks"],
        )
        half = cycle / 2
        in_cycle = math.fmod(math.fmod(cycle_ms, cycle) + cycle, cycle)
        charge = 100 * in_cycle / half if in_cycle <= half else 200 - 100 * in_cycle / half
        phase = state["phase"]
        if elapsed >= float(forge["duration_ms"]):
            phase = "finished"
        elif stall_finished:
            phase = "running"
        next_state.update(
            phase=phase,
            elapsed_ms=elapsed,
            rearm_ms=max(0.0, state["rearm_ms"] - dt_ms),
            stall_ms=stall_ms,
            cycle_ms=cycle_ms,
            charge=state["charge"] if stalled else charge,
            instability=0 if stall_finished else state["instability"],
        )
        return next_state
    sigil = _block(state["trial"], "sigil")
    elapsed = min(float(sigil["duration_ms"]), state["elapsed_ms"] + dt_ms)
    spin_speed = min(
        float(sigil["max_spin_deg_per_s"]),
        float(sigil["base_spin_deg_per_s"])
        + float(sigil["spin_gain_deg_per_s"])
        * (state["locks"] + state["completions"] * int(sigil["nodes"])),
    )
    next_state.update(
        phase="finished" if elapsed >= float(sigil["duration_ms"]) else state["phase"],
        elapsed_ms=elapsed,
        rearm_ms=max(0.0, state["rearm_ms"] - dt_ms),
        rotation=_normalise(state["rotation"] + spin_speed * dt_ms / 1000),
    )
    return next_state


def _tally(state: dict[str, Any], grade: str, points: int, streak: int) -> None:
    state["score"] += points
    state["streak"] = streak
    state["best_streak"] = max(state["best_streak"], streak)
    state["perfects"] += grade == "perfect"
    state["goods"] += grade == "good"
    state["misses"] += grade == "miss"
    state["locks"] += 1


def _press(state: dict[str, Any]) -> dict[str, Any]:
    if state["phase"] != "running" or state["rearm_ms"] > 0:
        return state
    next_state = {**state}
    game_id = state["game_id"]
    if game_id == "arc_calibration":
        arc = _block(state["trial"], "arc")
        index = state["active_arc"]
        current = state["arcs"][index]
        overdrive = state["streak"] >= int(arc["overdrive_streak"])
        good_half_width = (
            int(arc["overdrive_sweet_spot_deg"]) if overdrive else int(arc["sweet_spot_deg"])
        ) / 2
        offset = _angle_delta(current["target"], current["angle"])
        grade = _grade(offset, good_half_width, int(arc["perfect_fraction_pct"]))
        hit = grade != "miss"
        points = 0
        if hit:
            base = int(arc["points_per_perfect"] if grade == "perfect" else arc["points_per_good"])
            multiplied = (
                math.floor(base * int(arc["overdrive_mult_pct"]) / 100) if overdrive else base
            )
            points = multiplied + int(arc["streak_bonus_points"]) * min(
                state["streak"], int(arc["overdrive_streak"])
            )
        streak = state["streak"] + 1 if hit else 0
        prng, target = _next_target(
            state["prng"],
            360 - int(arc["sweet_spot_deg"]) * 2,
            current["angle"],
            int(arc["sweet_spot_deg"]),
        )
        arcs = [dict(entry) for entry in state["arcs"]]
        arcs[index] = {
            **arcs[index],
            "target": _normalise(target),
            "direction": current["direction"] if hit else -current["direction"],
        }
        heat = (
            max(0, state["heat"] - int(arc["heat_cool_per_hit_pct"]))
            if hit
            else min(int(arc["heat_max_pct"]), state["heat"] + int(arc["heat_per_miss_pct"]))
        )
        overheated = heat >= int(arc["heat_max_pct"])
        _tally(next_state, grade, points, streak)
        next_state.update(
            prng=prng,
            arcs=arcs,
            active_arc=(index + 1) % len(arcs),
            rearm_ms=float(arc["rearm_ms"]),
            vent_ms=float(arc["vent_ms"]) if overheated else state["vent_ms"],
            phase="venting" if overheated else state["phase"],
            heat=heat,
        )
        return next_state
    if game_id == "vibranium_ricochet":
        ricochet = _block(state["trial"], "ricochet")
        grade = _grade(
            state["position"] - state["target"],
            int(ricochet["sweet_spot_pct"]) / 2,
            int(ricochet["perfect_fraction_pct"]),
        )
        hit = grade != "miss"
        boosted = hit and state["streak"] >= int(ricochet["combo_streak"])
        points = 0
        if hit:
            base = int(
                ricochet["points_per_perfect"]
                if grade == "perfect"
                else ricochet["points_per_good"]
            )
            multiplied = (
                math.floor(base * int(ricochet["combo_mult_pct"]) / 100) if boosted else base
            )
            points = _hit_points(
                multiplied,
                int(ricochet["streak_bonus_points"]),
                state["streak"],
                int(ricochet["combo_streak"]),
            )
        streak = state["streak"] + 1 if hit else 0
        prng, target = _next_target(
            state["prng"],
            100 - int(ricochet["sweet_spot_pct"]) * 2,
            state["position"],
            int(ricochet["sweet_spot_pct"]),
        )
        _tally(
            next_state,
            grade,
            0,
            streak,
        )
        next_state["score"] = max(
            0,
            state["score"] + points - (0 if hit else int(ricochet["combo_penalty_points"])),
        )
        next_state.update(
            prng=prng,
            target=target - 100 if target > 100 else target,
            rearm_ms=float(ricochet["rearm_ms"]),
        )
        return next_state
    if game_id == "bifrost_forge_surge":
        forge = _block(state["trial"], "forge")
        grade = _grade(
            state["charge"] - 100,
            int(forge["peak_band_pct"]) / 2,
            int(forge["perfect_fraction_pct"]),
        )
        hit = grade != "miss"
        points = 0
        if hit:
            points = _hit_points(
                int(forge["points_per_perfect"])
                if grade == "perfect"
                else int(forge["points_per_good"]),
                int(forge["streak_bonus_points"]),
                state["streak"],
            )
        streak = state["streak"] + 1 if hit else 0
        surge = state["surge"] + int(forge["charge_pct_per_hit"]) if hit else state["surge"]
        released = surge >= int(forge["surge_target_pct"])
        instability = (
            max(0, state["instability"] - int(forge["instability_cool_per_hit_pct"]))
            if hit
            else min(
                int(forge["instability_max_pct"]),
                state["instability"] + int(forge["instability_pct_per_miss"]),
            )
        )
        stalled = instability >= int(forge["instability_max_pct"])
        _tally(
            next_state,
            grade,
            points + (int(forge["surge_bonus_points"]) if released else 0),
            streak,
        )
        next_state.update(
            rearm_ms=float(forge["rearm_ms"]),
            stall_ms=float(forge["stall_ms"]) if stalled else state["stall_ms"],
            phase="stalled" if stalled else state["phase"],
            surge=0 if released else surge,
            surges=state["surges"] + (1 if released else 0),
            instability=instability,
        )
        return next_state
    sigil = _block(state["trial"], "sigil")
    nodes = int(sigil["nodes"])
    lit = _normalise(360 / nodes * state["lit_node"] + state["rotation"])
    grade = _grade(
        _angle_delta(0, lit),
        int(sigil["sweet_spot_deg"]) / 2,
        int(sigil["perfect_fraction_pct"]),
    )
    hit = grade != "miss"
    points = 0
    if hit:
        points = _hit_points(
            int(sigil["points_per_perfect"])
            if grade == "perfect"
            else int(sigil["points_per_good"]),
            int(sigil["streak_bonus_points"]),
            state["streak"],
        )
    streak = state["streak"] + 1 if hit else 0
    trace = (
        state["trace"] + 100 / nodes
        if hit
        else max(0.0, state["trace"] - int(sigil["wrong_seal_pct"]))
    )
    completed = hit and trace >= int(sigil["trace_target_pct"]) - 1e-9
    _tally(
        next_state,
        grade,
        points + (int(sigil["completion_bonus_points"]) if completed else 0),
        streak,
    )
    next_state.update(
        rearm_ms=float(sigil["rearm_ms"]),
        lit_node=(state["lit_node"] + 1) % nodes if hit else state["lit_node"],
        trace=0.0 if completed else trace,
        completions=state["completions"] + (1 if completed else 0),
    )
    return next_state


def _result(state: dict[str, Any]) -> TrialTaskResult:
    rank = _rank(int(state["score"]), state["trial"]["rank_cutoffs"])
    return TrialTaskResult(
        score=int(state["score"]),
        rank=rank,
        perfects=int(state["perfects"]),
        goods=int(state["goods"]),
        misses=int(state["misses"]),
        best_streak=int(state["best_streak"]),
        locks=int(state["locks"]),
        completed=state["phase"] == "finished" and rank != COMPLETION_RANK,
    )


def run_trial_task_game(rules: dict[str, Any], replay: TrialTaskReplay) -> TrialTaskResult:
    """Rebuild one hero trial from its seed and tick-indexed presses."""
    if replay.contract_version != str(rules["contract_version"]):
        raise TrialTaskGameError("task replay was recorded against another contract")
    presses = set(replay.presses)
    state = _create(rules, replay.game_id, replay.seed)
    tick_ms = 1000 / int(rules["game"]["tick_rate_hz"])
    for tick in range(replay.ticks):
        if state["phase"] == "finished":
            break
        state = _press(_step(state, tick_ms)) if tick in presses else _step(state, tick_ms)
    result = _result(state)
    required = str(rules["progression"]["task_games"]["completion_rank"])
    ranks = ("S", "A", "B", "C")
    return TrialTaskResult(
        **{
            **result.__dict__,
            "completed": result.rank in ranks and ranks.index(result.rank) <= ranks.index(required),
        }
    )


def encode_trial_task_replay(replay: TrialTaskReplay) -> str:
    """Encode a replay as the browser's compact single line."""
    return "|".join(
        [
            f"{TRIAL_TASK_REPLAY_PREFIX}/{TRIAL_TASK_REPLAY_VERSION}",
            replay.contract_version,
            replay.game_id,
            replay.task_id,
            replay.hero_id,
            str(replay.seed),
            str(replay.ticks),
            ",".join(str(press) for press in replay.presses),
        ]
    )


def decode_trial_task_replay(text: str) -> TrialTaskReplay:
    """Decode a trial task replay, rejecting every unknown shape."""
    parts = text.split("|")
    header = f"{TRIAL_TASK_REPLAY_PREFIX}/{TRIAL_TASK_REPLAY_VERSION}"
    if len(parts) != 8 or parts[0] != header:
        raise TrialTaskGameError("bad task replay header")
    (
        _prefix,
        contract_version,
        game_id,
        task_id,
        hero_id,
        seed_text,
        ticks_text,
        presses_text,
    ) = parts
    try:
        seed = int(seed_text)
        ticks = int(ticks_text)
    except ValueError as exc:
        raise TrialTaskGameError("bad task replay clock") from exc
    if ticks < 0:
        raise TrialTaskGameError("bad task replay clock")
    presses: list[int] = []
    if presses_text:
        previous = -1
        for entry in presses_text.split(","):
            if _PRESS_ENTRY.match(entry) is None:
                raise TrialTaskGameError(f"bad task press {entry}")
            press = int(entry)
            if press <= previous or press >= ticks:
                raise TrialTaskGameError(f"bad task press {entry}")
            presses.append(press)
            previous = press
    return TrialTaskReplay(contract_version, game_id, task_id, hero_id, seed, ticks, tuple(presses))


__all__ = [
    "COMPLETION_RANK",
    "TRIAL_TASK_REPLAY_PREFIX",
    "TRIAL_TASK_REPLAY_VERSION",
    "TrialTaskGameError",
    "TrialTaskReplay",
    "TrialTaskResult",
    "decode_trial_task_replay",
    "encode_trial_task_replay",
    "run_trial_task_game",
]
