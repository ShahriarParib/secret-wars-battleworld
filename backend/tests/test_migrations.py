"""Alembic round-trips: head -> base -> head, and a per-revision round-trip.

The revision chain has three steps, so a full round-trip goes to ``base``; the
per-revision test below covers one step by asserting the columns it owns appear and
disappear.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import inspect
from sqlalchemy.ext.asyncio import create_async_engine

from tests.conftest import run_migrations

EXPECTED_TABLES = {
    "match_replays",
    "matches",
    "player_progression",
    "players",
    "telemetry_events",
}

#: Columns owned by 0002_match_verification.
MATCH_VERIFICATION_COLUMNS = {
    "status",
    "started_at",
    "seed",
    "claimed_score",
    "verification_status",
    "flag_reasons",
}


#: Columns owned by 0003_player_profile.
PROFILE_COLUMNS = {"profile", "profile_revision"}


@pytest.fixture
def migrated_url(tmp_path: Path) -> str:
    return f"sqlite+aiosqlite:///{tmp_path / 'roundtrip.db'}"


async def _tables(url: str) -> set[str]:
    engine = create_async_engine(url)
    try:
        async with engine.connect() as conn:
            return await conn.run_sync(lambda sync: set(inspect(sync).get_table_names()))
    finally:
        await engine.dispose()


async def _columns(url: str, table: str) -> set[str]:
    engine = create_async_engine(url)
    try:
        async with engine.connect() as conn:
            return await conn.run_sync(
                lambda sync: {col["name"] for col in inspect(sync).get_columns(table)}
            )
    finally:
        await engine.dispose()


async def test_upgrade_to_base_and_back(migrated_url: str) -> None:
    run_migrations(migrated_url, "head")
    after_upgrade = await _tables(migrated_url)
    assert after_upgrade >= EXPECTED_TABLES

    run_migrations(migrated_url, "base", direction="down")
    after_downgrade = await _tables(migrated_url)
    assert EXPECTED_TABLES.isdisjoint(after_downgrade)

    run_migrations(migrated_url, "head")
    after_reupgrade = await _tables(migrated_url)
    assert after_reupgrade >= EXPECTED_TABLES
    assert after_upgrade == after_reupgrade


async def test_downgrade_to_base_is_clean(migrated_url: str) -> None:
    run_migrations(migrated_url, "head")
    run_migrations(migrated_url, "base", direction="down")

    remaining = await _tables(migrated_url)
    assert EXPECTED_TABLES.isdisjoint(remaining)


async def test_match_verification_revision_round_trips(migrated_url: str) -> None:
    """The 0002 columns appear at head and disappear when 0002 is undone."""
    run_migrations(migrated_url, "head")
    assert await _columns(migrated_url, "matches") >= MATCH_VERIFICATION_COLUMNS
    assert "payload_gzip" in await _columns(migrated_url, "match_replays")

    # Going back to 0001 undoes 0003 and then 0002, which is the only way to reach a
    # schema without 0002's columns now that head is 0003.
    run_migrations(migrated_url, "0001_initial", direction="down")
    after_downgrade = await _columns(migrated_url, "matches")
    assert MATCH_VERIFICATION_COLUMNS.isdisjoint(after_downgrade)
    assert "payload_gzip" not in await _columns(migrated_url, "match_replays")

    # The tables themselves survive: only the columns the two later revisions added went.
    assert (await _tables(migrated_url)) >= EXPECTED_TABLES

    run_migrations(migrated_url, "head")
    assert await _columns(migrated_url, "matches") >= MATCH_VERIFICATION_COLUMNS


async def test_player_profile_revision_round_trips(migrated_url: str) -> None:
    """The 0003 columns appear at head and disappear one step back."""
    run_migrations(migrated_url, "head")
    assert await _columns(migrated_url, "player_progression") >= PROFILE_COLUMNS

    run_migrations(migrated_url, "-1", direction="down")
    after_downgrade = await _columns(migrated_url, "player_progression")
    assert PROFILE_COLUMNS.isdisjoint(after_downgrade)

    # Only 0003 was undone, so the earlier revisions' columns are still there.
    assert (await _tables(migrated_url)) >= EXPECTED_TABLES

    run_migrations(migrated_url, "head")
    assert await _columns(migrated_url, "player_progression") >= PROFILE_COLUMNS


async def test_leaderboard_index_exists_after_upgrade(migrated_url: str) -> None:
    run_migrations(migrated_url, "head")

    engine = create_async_engine(migrated_url)
    try:
        async with engine.connect() as conn:
            indexes = await conn.run_sync(
                lambda sync: {ix["name"] for ix in inspect(sync).get_indexes("matches")}
            )
    finally:
        await engine.dispose()

    assert "ix_matches_leaderboard" in indexes
    assert "ix_matches_player_created" in indexes
    assert "ix_matches_in_progress" in indexes
