"""match verification state, flag reasons and gzipped replays

Revision ID: 0002_match_verification
Revises: 0001_initial
Create Date: 2026-12-24 18:00:00+00:00

Slice 04 turns a match into a two-phase record. ``POST /matches/start`` opens a match
that is not scored yet; ``POST /matches/{id}/finish`` closes it and records what the
verifier decided. The columns added here carry that state:

- ``status``              -- ``in_progress`` until finish is accepted, then ``completed``.
                            The finish endpoint's conditional update matches on this,
                            which is what makes a concurrent double submit return 409.
- ``started_at``          -- server clock at start, the anchor for the wall-clock
                            plausibility check. Never a client value.
- ``seed``                -- the PRNG seed the server issued at start. The finish
                            endpoint re-reads it to confirm the submitted replay used
                            the randomness the server handed out, so a client cannot
                            re-roll a fight for a better result.
- ``claimed_score``       -- what the client said, stored only to compare against the
                            recomputed score. ``score`` stays authoritative.
- ``verification_status`` -- ``pending`` | ``verified`` | ``flagged`` | ``rejected``.
                            The leaderboard reads ``verified`` rows only.
- ``flag_reasons``        -- why a run was flagged, as a JSON object holding stable codes.

An in-progress match has no result yet, so ``score``, ``rank``, ``turns_taken``,
``clear_ms`` and ``signature`` become nullable and are filled in at finish.

``match_replays.payload_gzip`` holds the submitted replay gzip-compressed, because a
replay is a long list of small actions that compresses to a fraction of its size. The
existing ``payload`` column stays for JSON round-tripping in the repository layer.

Column types are portable so the same revision applies on PostgreSQL 16 and on SQLite
for unit tests. ``batch_alter_table`` is used for the nullability changes because SQLite
cannot alter a column in place.
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0002_match_verification"
down_revision: str | None = "0001_initial"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

#: Columns that only exist once a match has been finished.
RESULT_COLUMNS = ("score", "rank", "turns_taken", "clear_ms", "signature")


def _json() -> sa.types.TypeEngine[object]:
    from app.models.types import JSONDict

    return JSONDict()


def upgrade() -> None:
    op.add_column(
        "matches",
        sa.Column("status", sa.String(length=16), nullable=False, server_default="in_progress"),
    )
    op.add_column(
        "matches",
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column("matches", sa.Column("seed", sa.BigInteger(), nullable=True))
    op.add_column("matches", sa.Column("claimed_score", sa.Integer(), nullable=True))
    op.add_column(
        "matches",
        sa.Column(
            "verification_status",
            sa.String(length=16),
            nullable=False,
            server_default="pending",
        ),
    )
    op.add_column(
        "matches",
        sa.Column("flag_reasons", _json(), nullable=False, server_default=sa.text("'{}'")),
    )
    op.add_column(
        "match_replays",
        sa.Column("payload_gzip", sa.LargeBinary(), nullable=True),
    )

    with op.batch_alter_table("matches") as batch:
        for column in RESULT_COLUMNS:
            batch.alter_column(column, existing_type=_existing_type(column), nullable=True)

    # Rows written before this revision were all finished runs with no separate start
    # time. Backfill so the new columns are never null for them.
    op.execute(
        sa.text(
            "UPDATE matches SET status = 'completed', started_at = created_at, "
            "verification_status = CASE WHEN verified THEN 'verified' ELSE 'rejected' END"
        )
    )

    op.create_index(
        "ix_matches_in_progress",
        "matches",
        ["player_id", "status"],
        unique=False,
    )


def _existing_type(column: str) -> sa.types.TypeEngine[object]:
    if column == "rank":
        return sa.String(length=4)
    if column == "signature":
        return sa.String(length=128)
    return sa.Integer()


def downgrade() -> None:
    op.drop_index("ix_matches_in_progress", table_name="matches")

    # An in-progress match has no result, so it cannot survive the columns going back
    # to NOT NULL. Only finished rows are kept.
    op.execute(sa.text("DELETE FROM matches WHERE status <> 'completed'"))

    with op.batch_alter_table("matches") as batch:
        for column in RESULT_COLUMNS:
            batch.alter_column(column, existing_type=_existing_type(column), nullable=False)

    op.drop_column("match_replays", "payload_gzip")
    op.drop_column("matches", "flag_reasons")
    op.drop_column("matches", "verification_status")
    op.drop_column("matches", "claimed_score")
    op.drop_column("matches", "seed")
    op.drop_column("matches", "started_at")
    op.drop_column("matches", "status")
