"""SQLAlchemy implementations of the repository Protocols.

These run on any dialect the models support: PostgreSQL in production, SQLite in
unit tests.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.db import Match, MatchReplay, Player, PlayerProgression


class SqlPlayerRepository:
    """Player persistence backed by SQLAlchemy."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def create(self, *, display_name: str, token_sha256: str) -> Player:
        player = Player(display_name=display_name, token_sha256=token_sha256)
        self._session.add(player)
        await self._session.flush()
        return player

    async def get_by_id(self, player_id: uuid.UUID) -> Player | None:
        result = await self._session.execute(select(Player).where(Player.id == player_id))
        return result.scalar_one_or_none()

    async def get_by_token_sha256(self, token_sha256: str) -> Player | None:
        result = await self._session.execute(
            select(Player).where(Player.token_sha256 == token_sha256)
        )
        return result.scalar_one_or_none()

    async def touch_last_seen(self, player_id: uuid.UUID, *, now: datetime) -> None:
        player = await self.get_by_id(player_id)
        if player is not None:
            player.last_seen_at = now
            await self._session.flush()


class SqlMatchRepository:
    """Match and replay persistence backed by SQLAlchemy."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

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
        match = Match(
            player_id=player_id,
            villain_id=villain_id,
            hero_ids={"ids": hero_ids},
            difficulty_id=difficulty_id,
            score=score,
            rank=rank,
            turns_taken=turns_taken,
            clear_ms=clear_ms,
            verified=verified,
            signature=signature,
        )
        self._session.add(match)
        await self._session.flush()
        return match

    async def attach_replay(
        self,
        *,
        match_id: uuid.UUID,
        engine_version: str,
        seed: int,
        payload: dict[str, Any],
    ) -> MatchReplay:
        replay = MatchReplay(
            match_id=match_id,
            engine_version=engine_version,
            seed=seed,
            payload=payload,
        )
        self._session.add(replay)
        await self._session.flush()
        return replay

    async def get_by_id(self, match_id: uuid.UUID) -> Match | None:
        result = await self._session.execute(
            select(Match).where(Match.id == match_id).options(selectinload(Match.replay))
        )
        return result.scalar_one_or_none()

    async def leaderboard(self, *, villain_id: str, difficulty_id: str, limit: int) -> list[Match]:
        result = await self._session.execute(
            select(Match)
            .where(
                Match.villain_id == villain_id,
                Match.difficulty_id == difficulty_id,
                Match.verified.is_(True),
            )
            .order_by(desc(Match.score), Match.created_at)
            .limit(limit)
        )
        return list(result.scalars().all())


class SqlProgressionRepository:
    """Progression persistence backed by SQLAlchemy."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def get_or_create(self, player_id: uuid.UUID) -> PlayerProgression:
        result = await self._session.execute(
            select(PlayerProgression).where(PlayerProgression.player_id == player_id)
        )
        progression = result.scalar_one_or_none()
        if progression is not None:
            return progression

        progression = PlayerProgression(
            player_id=player_id,
            hero_tiers={},
            trial_ranks={},
            relics={},
            barons_defeated={},
        )
        self._session.add(progression)
        await self._session.flush()
        return progression

    async def save(self, progression: PlayerProgression) -> PlayerProgression:
        self._session.add(progression)
        await self._session.flush()
        return progression
