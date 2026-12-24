"""initial schema: players, matches, match_replays, player_progression, telemetry_events

Revision ID: 0001_initial
Revises:
Create Date: 2026-12-24 00:00:00+00:00

Column types are portable so the same revision applies on PostgreSQL 16 and on
SQLite for unit tests. The leaderboard index is partial on Postgres (verified
rows only); other dialects get a plain index.
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0001_initial"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TABLES = (
    "telemetry_events",
    "player_progression",
    "match_replays",
    "matches",
    "players",
)


def _guid() -> sa.types.TypeEngine[object]:
    from app.models.types import GUID

    return GUID()


def _json() -> sa.types.TypeEngine[object]:
    from app.models.types import JSONDict

    return JSONDict()


def upgrade() -> None:
    dialect = op.get_bind().dialect.name
    is_postgres = dialect == "postgresql"

    op.create_table(
        "players",
        sa.Column("id", _guid(), nullable=False),
        sa.Column("display_name", sa.String(length=32), nullable=False),
        sa.Column("token_sha256", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("is_banned", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.PrimaryKeyConstraint("id", name="pk_players"),
        sa.UniqueConstraint("token_sha256", name="uq_players_token_sha256"),
    )
    op.create_index("ix_players_display_name", "players", ["display_name"], unique=False)

    op.create_table(
        "matches",
        sa.Column("id", _guid(), nullable=False),
        sa.Column("player_id", _guid(), nullable=False),
        sa.Column("villain_id", sa.String(length=64), nullable=False),
        sa.Column("hero_ids", _json(), nullable=False),
        sa.Column("difficulty_id", sa.String(length=16), nullable=False),
        sa.Column("score", sa.Integer(), nullable=False),
        sa.Column("rank", sa.String(length=4), nullable=False),
        sa.Column("turns_taken", sa.Integer(), nullable=False),
        sa.Column("clear_ms", sa.Integer(), nullable=False),
        sa.Column("verified", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("signature", sa.String(length=128), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["player_id"], ["players.id"], name="fk_matches_player_id", ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name="pk_matches"),
    )

    if is_postgres:
        op.create_index(
            "ix_matches_leaderboard",
            "matches",
            ["villain_id", "difficulty_id", sa.text("score DESC")],
            unique=False,
            postgresql_where=sa.text("verified"),
        )
    else:
        op.create_index(
            "ix_matches_leaderboard",
            "matches",
            ["villain_id", "difficulty_id", "score"],
            unique=False,
        )

    op.create_index(
        "ix_matches_player_created",
        "matches",
        ["player_id", sa.text("created_at DESC")],
        unique=False,
    )

    op.create_table(
        "match_replays",
        sa.Column("id", _guid(), nullable=False),
        sa.Column("match_id", _guid(), nullable=False),
        sa.Column("engine_version", sa.String(length=32), nullable=False),
        sa.Column("seed", sa.BigInteger(), nullable=False),
        sa.Column("payload", _json(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["match_id"], ["matches.id"], name="fk_match_replays_match_id", ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name="pk_match_replays"),
        sa.UniqueConstraint("match_id", name="uq_match_replays_match_id"),
    )

    op.create_table(
        "player_progression",
        sa.Column("id", _guid(), nullable=False),
        sa.Column("player_id", _guid(), nullable=False),
        sa.Column("hero_tiers", _json(), nullable=False),
        sa.Column("trial_ranks", _json(), nullable=False),
        sa.Column("relics", _json(), nullable=False),
        sa.Column("barons_defeated", _json(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["player_id"],
            ["players.id"],
            name="fk_player_progression_player_id",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_player_progression"),
        sa.UniqueConstraint("player_id", name="uq_player_progression_player_id"),
    )

    op.create_table(
        "telemetry_events",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column("player_id", _guid(), nullable=True),
        sa.Column("event_name", sa.String(length=64), nullable=False),
        sa.Column("payload", _json(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["player_id"],
            ["players.id"],
            name="fk_telemetry_events_player_id",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_telemetry_events"),
    )
    op.create_index(
        "ix_telemetry_event_created",
        "telemetry_events",
        ["event_name", sa.text("created_at DESC")],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_telemetry_event_created", table_name="telemetry_events")
    op.drop_table("telemetry_events")

    op.drop_table("player_progression")

    op.drop_table("match_replays")

    op.drop_index("ix_matches_player_created", table_name="matches")
    op.drop_index("ix_matches_leaderboard", table_name="matches")
    op.drop_table("matches")

    op.drop_index("ix_players_display_name", table_name="players")
    op.drop_table("players")
