"""The real-time replay wire format shared with ``frontend/src/engine/rtReplay.ts``.

A replay is the setup, the number of ticks the fight ran for, and the ordered list of
decisions with the tick each was taken on. It stores no derived state — no hp, no
damage, no PRNG values — so re-running it through :mod:`app.services.rt_engine`
rebuilds the fight tick for tick. That is what makes a submitted score checkable.

The setup carries everything the engine needs to rebuild the opening state: the seed,
the hero and the tier it fights at, the side of the villain it entered from, the tools
it carried in and the upgrades it owns. Every one of those changes what the engine can
derive, so every one of them is on the wire and the server checks the whole setup
against the match it opened.

Decoding is strict: a token that is not exactly one of the action shapes is rejected
rather than guessed at, because a lenient decoder would let a client smuggle in a
decision the engine never produced.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Final

RT_REPLAY_VERSION: Final = 5
RT_REPLAY_PREFIX: Final = "swb-rt"
ABILITY_SLOTS: Final[tuple[str, ...]] = ("basic", "skill", "ult")
_SLOT_INDEX: Final[dict[str, int]] = {slot: index for index, slot in enumerate(ABILITY_SLOTS)}
_SIDES: Final[frozenset[str]] = frozenset({"left", "right"})

#: How many ``|``-separated fields an encoded replay carries, prefix included.
HEADER_FIELDS: Final = 8

_CAST_TOKEN: Final = re.compile(r"^c([012])(?::([a-z][a-z0-9_]*))?$")
_TOOL_TOKEN: Final = re.compile(r"^u([a-z][a-z0-9_]*)$")
_HERO_ENTRY: Final = re.compile(
    r"^([a-z0-9_]+):(left|right):(\d+):([a-z0-9_+]*):([a-z0-9_+]*):(\d+\.\d+\.\d+)$"
)
_ACTION_ENTRY: Final = re.compile(r"^(\d+):(.+)$")


class RtReplayError(ValueError):
    """A replay could not be decoded, or does not match the engine."""


@dataclass(frozen=True)
class RtReplayHero:
    """One hero setup: who fights, from which side, with what."""

    hero_id: str
    side: str
    tier: int
    tools: tuple[str, ...]
    upgrades: tuple[str, ...]
    #: Authorized attack levels in basic, skill, ult order.
    attack_levels: tuple[int, int, int] = (1, 1, 1)


@dataclass(frozen=True)
class RtReplaySetup:
    """Everything needed to rebuild the opening fight state."""

    contract_version: str
    villain_id: str
    difficulty_id: str
    seed: int
    heroes: tuple[RtReplayHero, ...]


@dataclass(frozen=True)
class RtReplay:
    """A decoded replay."""

    version: int
    setup: RtReplaySetup
    ticks: int
    actions: tuple[dict[str, Any], ...]


def _split_ids(text: str) -> tuple[str, ...]:
    return tuple(text.split("+")) if text else ()


def encode_rt_replay(replay: RtReplay) -> str:
    """Encode a replay as the browser's compact single line."""
    heroes = ",".join(
        f"{hero.hero_id}:{hero.side}:{hero.tier}:{'+'.join(hero.tools)}:"
        f"{'+'.join(hero.upgrades)}:{'.'.join(str(level) for level in hero.attack_levels)}"
        for hero in replay.setup.heroes
    )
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
    if kind == "phase_complete":
        return "p"
    if kind == "jump":
        return "j"
    if kind == "crouch":
        active = action["active"]
        if not isinstance(active, bool):
            raise RtReplayError("crouch.active must be a boolean")
        return "k1" if active else "k0"
    if kind == "cast":
        slot = action["slot"]
        if slot not in _SLOT_INDEX:
            raise RtReplayError(f"unknown ability slot {slot!r}")
        token = f"c{_SLOT_INDEX[slot]}"
        part = action.get("part")
        return token if part is None else f"{token}:{part}"
    if kind == "tool":
        return f"u{action['tool_id']}"
    raise RtReplayError(f"unknown action kind {kind!r}")


def _decode_action(token: str) -> dict[str, Any]:
    if token == "p":
        return {"kind": "phase_complete"}
    if token == "j":
        return {"kind": "jump"}
    if token in ("k0", "k1"):
        return {"kind": "crouch", "active": token == "k1"}

    cast = _CAST_TOKEN.match(token)
    if cast is not None:
        action: dict[str, Any] = {"kind": "cast", "slot": ABILITY_SLOTS[int(cast.group(1))]}
        if cast.group(2) is not None:
            action["part"] = cast.group(2)
        return action

    tool = _TOOL_TOKEN.match(token)
    if tool is not None:
        return {"kind": "tool", "tool_id": tool.group(1)}

    raise RtReplayError(f"bad action token {token}")


def _decode_hero(entry: str) -> RtReplayHero:
    match = _HERO_ENTRY.match(entry)
    if match is None:
        raise RtReplayError(f"bad hero entry {entry}")
    basic, skill, ult = (int(level) for level in match.group(6).split("."))
    return RtReplayHero(
        hero_id=match.group(1),
        side=match.group(2),
        tier=int(match.group(3)),
        tools=_split_ids(match.group(4)),
        upgrades=_split_ids(match.group(5)),
        attack_levels=(basic, skill, ult),
    )


def decode_rt_replay(text: str) -> RtReplay:
    """Decode a line produced by the browser's ``encodeRtReplay``."""
    parts = text.split("|")
    if len(parts) != HEADER_FIELDS:
        raise RtReplayError(f"expected {HEADER_FIELDS} fields, got {len(parts)}")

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

    heroes = tuple(_decode_hero(entry) for entry in heroes_text.split(","))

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
            heroes=heroes,
        ),
        ticks=ticks,
        actions=tuple(actions),
    )


__all__ = [
    "HEADER_FIELDS",
    "RT_REPLAY_PREFIX",
    "RT_REPLAY_VERSION",
    "RtReplay",
    "RtReplayError",
    "RtReplayHero",
    "RtReplaySetup",
    "decode_rt_replay",
    "encode_rt_replay",
]
