"""Database models for players, matches, replays, progression and telemetry."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db import Base
from app.models.types import GUID, JSONDict, TimestampTZ, utc_now


class Player(Base):
    """A registered player.

    The bearer token is never stored. Only its SHA-256 hash is, and the plaintext
    is returned exactly once at registration.
    """

    __tablename__ = "players"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    display_name: Mapped[str] = mapped_column(String(32), nullable=False)
    token_sha256: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    created_at: Mapped[datetime] = mapped_column(TimestampTZ, nullable=False, default=utc_now)
    last_seen_at: Mapped[datetime | None] = mapped_column(TimestampTZ, nullable=True)
    is_banned: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    matches: Mapped[list[Match]] = relationship(back_populates="player")
    progression: Mapped[PlayerProgression | None] = relationship(
        back_populates="player", uselist=False
    )

    __table_args__ = (Index("ix_players_display_name", "display_name"),)


class Match(Base):
    """A completed run.

    ``score`` is the server-recomputed value, never a client claim. A match is
    only eligible for the leaderboard once ``verified`` is true.
    """

    __tablename__ = "matches"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    player_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("players.id", ondelete="CASCADE"), nullable=False
    )
    villain_id: Mapped[str] = mapped_column(String(64), nullable=False)
    hero_ids: Mapped[dict[str, Any]] = mapped_column(JSONDict(), nullable=False)
    difficulty_id: Mapped[str] = mapped_column(String(16), nullable=False)
    score: Mapped[int] = mapped_column(Integer, nullable=False)
    rank: Mapped[str] = mapped_column(String(4), nullable=False)
    turns_taken: Mapped[int] = mapped_column(Integer, nullable=False)
    clear_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    verified: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    signature: Mapped[str] = mapped_column(String(128), nullable=False)
    created_at: Mapped[datetime] = mapped_column(TimestampTZ, nullable=False, default=utc_now)

    player: Mapped[Player] = relationship(back_populates="matches")
    replay: Mapped[MatchReplay | None] = relationship(
        back_populates="match", uselist=False, cascade="all, delete-orphan"
    )

    __table_args__ = (
        # Partial index: only verified rows are ever ranked, so the index stays
        # small. Postgres-only; Alembic skips it on other dialects.
        Index(
            "ix_matches_leaderboard",
            "villain_id",
            "difficulty_id",
            text("score DESC"),
            postgresql_where=text("verified"),
        ),
        Index("ix_matches_player_created", "player_id", text("created_at DESC")),
    )


class MatchReplay(Base):
    """The deterministic action log for a match, stored as JSON."""

    __tablename__ = "match_replays"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    match_id: Mapped[uuid.UUID] = mapped_column(
        GUID(),
        ForeignKey("matches.id", ondelete="CASCADE"),
        nullable=False,
        unique=True,
    )
    engine_version: Mapped[str] = mapped_column(String(32), nullable=False)
    seed: Mapped[int] = mapped_column(BigInteger, nullable=False)
    payload: Mapped[dict[str, Any]] = mapped_column(JSONDict(), nullable=False)
    created_at: Mapped[datetime] = mapped_column(TimestampTZ, nullable=False, default=utc_now)

    match: Mapped[Match] = relationship(back_populates="replay")


class PlayerProgression(Base):
    """Per-player unlock state. One row per player."""

    __tablename__ = "player_progression"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    player_id: Mapped[uuid.UUID] = mapped_column(
        GUID(),
        ForeignKey("players.id", ondelete="CASCADE"),
        nullable=False,
        unique=True,
    )
    hero_tiers: Mapped[dict[str, Any]] = mapped_column(JSONDict(), nullable=False)
    trial_ranks: Mapped[dict[str, Any]] = mapped_column(JSONDict(), nullable=False)
    relics: Mapped[dict[str, Any]] = mapped_column(JSONDict(), nullable=False)
    barons_defeated: Mapped[dict[str, Any]] = mapped_column(JSONDict(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        TimestampTZ, nullable=False, default=utc_now, onupdate=utc_now
    )

    player: Mapped[Player] = relationship(back_populates="progression")


class TelemetryEvent(Base):
    """Append-only client telemetry. No PII, no tokens."""

    __tablename__ = "telemetry_events"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    player_id: Mapped[uuid.UUID | None] = mapped_column(
        GUID(), ForeignKey("players.id", ondelete="SET NULL"), nullable=True
    )
    event_name: Mapped[str] = mapped_column(String(64), nullable=False)
    payload: Mapped[dict[str, Any]] = mapped_column(JSONDict(), nullable=False)
    created_at: Mapped[datetime] = mapped_column(TimestampTZ, nullable=False, default=utc_now)

    __table_args__ = (
        Index("ix_telemetry_event_created", "event_name", text("created_at DESC")),
        UniqueConstraint("id", name="uq_telemetry_events_id"),
    )
