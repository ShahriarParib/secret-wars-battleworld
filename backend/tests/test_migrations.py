"""Alembic round-trip: upgrade head, downgrade -1, upgrade head again."""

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


async def test_upgrade_downgrade_upgrade(migrated_url: str) -> None:
    run_migrations(migrated_url, "head")
    after_upgrade = await _tables(migrated_url)
    assert after_upgrade >= EXPECTED_TABLES

    run_migrations(migrated_url, "-1", direction="down")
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
