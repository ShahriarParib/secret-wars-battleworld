"""Add the per-player progression profile: coins, hero records and task state.

Revision ID: 0003_player_profile
Revises: 0002_match_verification
Create Date: 2026-12-25 00:00:00+00:00

``player_progression`` already holds the unlock state the turn-based flow needed: hero
tiers, trial ranks, relics and defeated barons. The real-time game keeps a second kind of
state — coins, a level and counters per hero, how far each task has counted and which
tasks have already paid — and that state has to follow a player across devices.

It is stored as one JSON object rather than as a table of rows because it is always read
and written whole: a profile is a few hundred bytes, and splitting it would buy nothing
but joins. The payload is validated against the contract on every write, so a row can
never hold a level the contract has no tier for or a task the contract does not define.
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0003_player_profile"
down_revision: str | None = "0002_match_verification"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _json() -> sa.types.TypeEngine[object]:
    from app.models.types import JSONDict

    return JSONDict()


def upgrade() -> None:
    op.add_column(
        "player_progression",
        sa.Column("profile", _json(), nullable=True),
    )
    op.add_column(
        "player_progression",
        sa.Column("profile_revision", sa.Integer(), nullable=False, server_default="0"),
    )


def downgrade() -> None:
    op.drop_column("player_progression", "profile_revision")
    op.drop_column("player_progression", "profile")
