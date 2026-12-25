"""The replay wire format shared with ``frontend/src/engine/replayRecorder.ts``.

A replay is the setup plus the ordered list of player decisions. It stores no derived
state — no hp, no damage, no PRNG values — so re-running it through
:mod:`app.services.sim_engine` rebuilds the fight from scratch. That is what makes a
submitted score checkable: the server runs the replay and compares the outcome to the
claim.

The compact single-line encoding is the browser's ``encodeReplay`` output, decoded
here. Decoding is strict: a token that is not exactly one of the four action shapes is
rejected rather than guessed at, because a lenient decoder would let a client smuggle
in a decision the engine never produced.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Final

REPLAY_VERSION: Final = 1
REPLAY_PREFIX: Final = "swb-replay"
ABILITY_SLOTS: Final[tuple[str, ...]] = ("basic", "skill", "ult")
_SLOT_INDEX: Final[dict[str, int]] = {slot: index for index, slot in enumerate(ABILITY_SLOTS)}

_ABILITY_TOKEN: Final = re.compile(r"^a(\d+)([012])(?::([a-z][a-z0-9_]*))?$")
_TEAM_UP_TOKEN: Final = re.compile(r"^t(\d+):([a-z0-9_]+)$")
_HERO_ENTRY: Final = re.compile(r"^([a-z0-9_]+):(\d+)$")

# Live-combat interrupts. Each token shape is disjoint from the ability and team-up
# tokens above, so a decoder can never confuse one decision for another.
_LANE_TOKEN: Final = re.compile(r"^l(\d+):(\d+)$")
_GUARD_TOKEN: Final = re.compile(r"^g(\d+)$")
_SWAP_TOKEN: Final = re.compile(r"^s(\d+)$")


class ReplayError(ValueError):
    """A replay could not be decoded, or does not match the engine."""


@dataclass(frozen=True)
class ReplaySetup:
    """Everything needed to rebuild the opening fight state."""

    contract_version: str
    villain_id: str
    difficulty_id: str
    seed: int
    heroes: tuple[tuple[str, int], ...]


@dataclass(frozen=True)
class Replay:
    """A decoded replay."""

    version: int
    setup: ReplaySetup
    actions: tuple[dict[str, Any], ...]


def encode_replay(replay: Replay) -> str:
    """Encode a replay as the browser's compact single line."""
    heroes = ",".join(f"{hero_id}:{tier}" for hero_id, tier in replay.setup.heroes)
    actions = ",".join(_encode_action(action) for action in replay.actions)
    return "|".join(
        [
            f"{REPLAY_PREFIX}/{replay.version}",
            replay.setup.contract_version,
            replay.setup.villain_id,
            replay.setup.difficulty_id,
            str(replay.setup.seed),
            heroes,
            actions,
        ]
    )


def _encode_action(action: dict[str, Any]) -> str:
    kind = action["kind"]
    if kind == "villain":
        return "v"
    if kind == "phase_complete":
        return "p"
    if kind == "ability":
        slot = action["slot"]
        if slot not in _SLOT_INDEX:
            raise ReplayError(f"unknown ability slot {slot!r}")
        part = action.get("part")
        token = f"a{action['hero']}{_SLOT_INDEX[slot]}"
        return token if part is None else f"{token}:{part}"
    if kind == "team_up":
        return f"t{action['hero']}:{action['synergy_id']}"
    if kind == "lane":
        return f"l{action['hero']}:{action['lane']}"
    if kind == "guard":
        return f"g{action['hero']}"
    if kind == "swap":
        return f"s{action['hero']}"
    raise ReplayError(f"unknown action kind {kind!r}")


def _decode_action(token: str) -> dict[str, Any]:
    # ``token`` here is one replay action, not a credential.
    if token == "v":  # noqa: S105
        return {"kind": "villain"}
    if token == "p":  # noqa: S105
        return {"kind": "phase_complete"}

    ability = _ABILITY_TOKEN.match(token)
    if ability is not None:
        slot = ABILITY_SLOTS[int(ability.group(2))]
        action: dict[str, Any] = {
            "kind": "ability",
            "hero": int(ability.group(1)),
            "slot": slot,
        }
        # The part is a suffix, so a token without one is the pre-aiming shape and
        # resolves as the neutral default part.
        if ability.group(3) is not None:
            action["part"] = ability.group(3)
        return action

    team_up = _TEAM_UP_TOKEN.match(token)
    if team_up is not None:
        return {
            "kind": "team_up",
            "hero": int(team_up.group(1)),
            "synergy_id": team_up.group(2),
        }

    live = _decode_live_action(token)
    if live is not None:
        return live
    raise ReplayError(f"bad action token {token}")


def _decode_live_action(token: str) -> dict[str, Any] | None:
    """Decode a lane, guard or hot-swap token, or return ``None``."""
    lane = _LANE_TOKEN.match(token)
    if lane is not None:
        return {"kind": "lane", "hero": int(lane.group(1)), "lane": int(lane.group(2))}

    guard = _GUARD_TOKEN.match(token)
    if guard is not None:
        return {"kind": "guard", "hero": int(guard.group(1))}

    swap = _SWAP_TOKEN.match(token)
    if swap is not None:
        return {"kind": "swap", "hero": int(swap.group(1))}

    return None


def decode_replay(text: str) -> Replay:
    """Decode a line produced by the browser's ``encodeReplay``."""
    parts = text.split("|")
    if len(parts) != 7:
        raise ReplayError(f"expected 7 fields, got {len(parts)}")

    prefix, contract_version, villain_id, difficulty_id, seed_text, heroes_text, actions_text = (
        parts
    )
    if prefix != f"{REPLAY_PREFIX}/{REPLAY_VERSION}":
        raise ReplayError(f"bad replay prefix {prefix}")

    try:
        seed = int(seed_text)
    except ValueError as exc:
        raise ReplayError(f"bad seed {seed_text}") from exc

    heroes: list[tuple[str, int]] = []
    for entry in heroes_text.split(","):
        match = _HERO_ENTRY.match(entry)
        if match is None:
            raise ReplayError(f"bad hero entry {entry}")
        heroes.append((match.group(1), int(match.group(2))))

    actions = (
        tuple(_decode_action(token) for token in actions_text.split(",")) if actions_text else ()
    )

    return Replay(
        version=REPLAY_VERSION,
        setup=ReplaySetup(
            contract_version=contract_version,
            villain_id=villain_id,
            difficulty_id=difficulty_id,
            seed=seed,
            heroes=tuple(heroes),
        ),
        actions=actions,
    )
