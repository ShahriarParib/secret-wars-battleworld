"""Repository Protocols.

The API layer depends on these interfaces, never on SQLAlchemy directly, so the
persistence backend can be swapped and the service layer can be unit-tested with
in-memory fakes.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Protocol, runtime_checkable

from app.models.db import Match, MatchReplay, Player, PlayerProgression


@runtime_checkable
class PlayerRepository(Protocol):
    """Read/write access to players."""

    async def create(self, *, display_name: str, token_sha256: str) -> Player:
        """Insert a player and return it."""
        ...

    async def get_by_id(self, player_id: uuid.UUID) -> Player | None:
        """Return the player, or None."""
        ...

    async def get_by_token_sha256(self, token_sha256: str) -> Player | None:
        """Return the player matching a hashed token, or None."""
        ...

    async def touch_last_seen(self, player_id: uuid.UUID, *, now: datetime) -> None:
        """Record that the player was seen."""
        ...


@runtime_checkable
class MatchRepository(Protocol):
    """Read/write access to matches and their replays."""

    async def create(
        self,
        *,
        player_id: uuid.UUID,
        villain_id: str,
        hero_ids: list[str],
        difficulty_id: str,
        score: int,
        rank: str,
        turns_taken: int,
        clear_ms: int,
        verified: bool,
        signature: str,
    ) -> Match:
        """Insert an already-finished match and return it."""
        ...

    async def start_in_progress(
        self,
        *,
        player_id: uuid.UUID,
        villain_id: str,
        hero_ids: list[str],
        difficulty_id: str,
        seed: int,
        started_at: datetime,
        hero_tiers: list[int] | None = None,
    ) -> Match:
        """Open a match that has no result yet.

        The seed is chosen by the caller and stored, so the finish endpoint can confirm
        the submitted replay used the randomness the server handed out.
        """
        ...

    async def finish(
        self,
        *,
        match_id: uuid.UUID,
        player_id: uuid.UUID,
        score: int,
        rank: str,
        turns_taken: int,
        clear_ms: int,
        signature: str,
        claimed_score: int,
        verification_status: str,
        verified: bool,
        flag_reasons: dict[str, Any],
        engine_version: str,
        seed: int,
        replay_payload: dict[str, Any],
        replay_gzip: bytes,
    ) -> Match | None:
        """Close a match and store its replay in one conditional write.

        The update matches on ``id``, ``player_id`` and ``status='in_progress'``. When
        it matches no row the method returns ``None`` and writes nothing at all, which
        is how a concurrent second submit is turned into a 409 instead of a second
        result: exactly one caller can observe the transition.
        """
        ...

    async def attach_replay(
        self,
        *,
        match_id: uuid.UUID,
        engine_version: str,
        seed: int,
        payload: dict[str, Any],
    ) -> MatchReplay:
        """Store the replay for a match."""
        ...

    async def get_by_id(self, match_id: uuid.UUID) -> Match | None:
        """Return the match, or None."""
        ...

    async def leaderboard(self, *, villain_id: str, difficulty_id: str, limit: int) -> list[Match]:
        """Return the top verified matches for a villain and difficulty."""
        ...

    async def get_many(self, match_ids: list[uuid.UUID]) -> list[Match]:
        """Return the given matches, in no particular order. Missing ids are skipped."""
        ...


@runtime_checkable
class ProgressionRepository(Protocol):
    """Read/write access to per-player progression."""

    async def get_or_create(self, player_id: uuid.UUID) -> PlayerProgression:
        """Return the player's progression row, creating an empty one if needed."""
        ...

    async def save(self, progression: PlayerProgression) -> PlayerProgression:
        """Persist changes to a progression row."""
        ...

    async def reload(self, player_id: uuid.UUID) -> PlayerProgression:
        """Re-read a progression row, replacing a stale identity-map copy."""
        ...

    async def save_profile(
        self,
        *,
        player_id: uuid.UUID,
        expected_revision: int,
        profile: dict[str, Any],
    ) -> int | None:
        """Replace a profile at an exact revision, or return None when it changed."""
        ...
