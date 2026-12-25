"""The real-time replay wire format shared with ``frontend/src/engine/rtReplay.ts``.

A replay is the setup, the number of ticks the fight ran for, and the ordered list of
decisions with the tick each was taken on. It stores no derived state — no hp, no
damage, no PRNG values — so re-running it through :mod:`app.services.rt_engine`
rebuilds the fight tick for tick. That is what makes a submitted score checkable.

Decoding is strict: a token that is not exactly one of the action shapes is rejected
rather than guessed at, because a lenient decoder would let a client smuggle in a
decision the engine never produced.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Final

RT_REPLAY_VERSION: Final = 2
RT_REPLAY_PREFIX: Final = "swb-rt"
ABILITY_SLOTS: Final[tuple[str, ...]] = ("basic", "skill", "ult")
_SLOT_INDEX: Final[dict[str, int]] = {slot: index for index, slot in enumerate(ABILITY_SLOTS)}
_AXIS: Final[dict[int, str]] = {-1: "0", 0: "1", 1: "2"}
_AXIS_BACK: Final[dict[str, int]] = {"0": -1, "1": 0, "2": 1}

_CAST_TOKEN: Final = re.compile(r"^c([012])(?::([a-z][a-z0-9_]*))?$")
_MOVE_TOKEN: Final = re.compile(r"^m([012])([012])$")
_DASH_TOKEN: Final = re.compile(r"^d([012])([012])$")
_TEAM_UP_TOKEN: Final = re.compile(r"^t([a-z0-9_]+)$")
_SWAP_TOKEN: Final = re.compile(r"^s(\d+)$")
_HERO_ENTRY: Final = re.compile(r"^([a-z0-9_]+):(\d+)$")
_ACTION_ENTRY: Final = re.compile(r"^(\d+):(.+)$")


class RtReplayError(ValueError):
    """A replay could not be decoded, or does not match the engine."""


@dataclass(frozen=True)
class RtReplaySetup:
    """Everything needed to rebuild the opening fight state."""

    contract_version: str
    villain_id: str
    difficulty_id: str
    seed: int
    heroes: tuple[tuple[str, int], ...]


@dataclass(frozen=True)
class RtReplay:
    """A decoded replay."""

    version: int
    setup: RtReplaySetup
    ticks: int
    actions: tuple[dict[str, Any], ...]


def encode_rt_replay(replay: RtReplay) -> str:
    """Encode a replay as the browser's compact single line."""
    heroes = ",".join(f"{hero_id}:{tier}" for hero_id, tier in replay.setup.heroes)
    actions = ",".join(
        f"{action['tick']}:{_encode_action(action['action'])}" for action in replay.actions
    )
    return "|".join(
        [
            f"{RT_REPLAY_PREFIX}/{replay.version}",
            replay.setup.contract_version,
            replay.setup.villain_id,
            replay.setup.difficulty_id,
            str(replay.setup.seed),
            heroes,
            str(replay.ticks),
            actions,
        ]
    )


def _encode_action(action: dict[str, Any]) -> str:
    kind = action["kind"]
    if kind == "guard":
        return "g"
    if kind == "phase_complete":
        return "p"
    if kind == "cast":
        slot = action["slot"]
        if slot not in _SLOT_INDEX:
            raise RtReplayError(f"unknown ability slot {slot!r}")
        token = f"c{_SLOT_INDEX[slot]}"
        part = action.get("part")
        return token if part is None else f"{token}:{part}"
    if kind == "move":
        return f"m{_AXIS[action['dx']]}{_AXIS[action['dy']]}"
    if kind == "dash":
        return f"d{_AXIS[action['dx']]}{_AXIS[action['dy']]}"
    if kind == "team_up":
        return f"t{action['synergy_id']}"
    if kind == "swap":
        return f"s{action['hero']}"
    raise RtReplayError(f"unknown action kind {kind!r}")


def _decode_action(token: str) -> dict[str, Any]:
    if token == "g":
        return {"kind": "guard"}
    if token == "p":
        return {"kind": "phase_complete"}

    cast = _CAST_TOKEN.match(token)
    if cast is not None:
        action: dict[str, Any] = {"kind": "cast", "slot": ABILITY_SLOTS[int(cast.group(1))]}
        if cast.group(2) is not None:
            action["part"] = cast.group(2)
        return action

    move = _MOVE_TOKEN.match(token)
    if move is not None:
        return {
            "kind": "move",
            "dx": _AXIS_BACK[move.group(1)],
            "dy": _AXIS_BACK[move.group(2)],
        }

    dash = _DASH_TOKEN.match(token)
    if dash is not None:
        return {
            "kind": "dash",
            "dx": _AXIS_BACK[dash.group(1)],
            "dy": _AXIS_BACK[dash.group(2)],
        }

    team_up = _TEAM_UP_TOKEN.match(token)
    if team_up is not None:
        return {"kind": "team_up", "synergy_id": team_up.group(1)}

    swap = _SWAP_TOKEN.match(token)
    if swap is not None:
        return {"kind": "swap", "hero": int(swap.group(1))}

    raise RtReplayError(f"bad action token {token}")


def decode_rt_replay(text: str) -> RtReplay:
    """Decode a line produced by the browser's ``encodeRtReplay``."""
    parts = text.split("|")
    if len(parts) != 8:
        raise RtReplayError(f"expected 8 fields, got {len(parts)}")

    (
        prefix,
        contract_version,
        villain_id,
        difficulty_id,
        seed_text,
        heroes_text,
        ticks_text,
        actions_text,
    ) = parts
    if prefix != f"{RT_REPLAY_PREFIX}/{RT_REPLAY_VERSION}":
        raise RtReplayError(f"bad replay prefix {prefix}")

    try:
        seed = int(seed_text)
        ticks = int(ticks_text)
    except ValueError as exc:
        raise RtReplayError(f"bad seed or tick count: {exc}") from exc
    if ticks < 0:
        raise RtReplayError(f"bad tick count {ticks_text}")

    heroes: list[tuple[str, int]] = []
    for entry in heroes_text.split(","):
        match = _HERO_ENTRY.match(entry)
        if match is None:
            raise RtReplayError(f"bad hero entry {entry}")
        heroes.append((match.group(1), int(match.group(2))))

    actions: list[dict[str, Any]] = []
    if actions_text:
        for token in actions_text.split(","):
            action_entry = _ACTION_ENTRY.match(token)
            if action_entry is None:
                raise RtReplayError(f"bad action entry {token}")
            actions.append(
                {
                    "tick": int(action_entry.group(1)),
                    "action": _decode_action(action_entry.group(2)),
                }
            )

    return RtReplay(
        version=RT_REPLAY_VERSION,
        setup=RtReplaySetup(
            contract_version=contract_version,
            villain_id=villain_id,
            difficulty_id=difficulty_id,
            seed=seed,
            heroes=tuple(heroes),
        ),
        ticks=ticks,
        actions=tuple(actions),
    )
