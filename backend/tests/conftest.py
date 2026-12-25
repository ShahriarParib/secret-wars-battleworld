"""Shared pytest fixtures.

Unit tests run against ``sqlite+aiosqlite`` in a temp file, so no container is
required. Schema comes from Alembic, never ``create_all()``.
"""

from __future__ import annotations

import os
import threading
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
from app.cache import MemoryCacheAdapter
from app.cache.leaderboard import build_leaderboard_store
from app.core.config import Settings
from app.main import create_app
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    """Settings pointed at a throwaway SQLite file."""
    db_path = tmp_path / "test.db"
    return Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{db_path}",
        redis_url="redis://localhost:6379/0",
        match_signing_secret="test-secret-not-used-in-production",
        rules_path=str(REPO_ROOT / "contracts" / "game_rules.v1.json"),
    )


def _run_alembic(url: str, revision: str, direction: str) -> None:
    """Drive Alembic from a thread with no running event loop.

    ``migrations/env.py`` calls ``asyncio.run()``, which fails when a loop is
    already running. Alembic therefore has to be driven off the test's loop.
    """
    from alembic import command
    from alembic.config import Config

    cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    cfg.set_main_option("sqlalchemy.url", url)

    cwd = Path.cwd()
    os.chdir(BACKEND_DIR)
    try:
        if direction == "up":
            command.upgrade(cfg, revision)
        else:
            command.downgrade(cfg, revision)
    finally:
        os.chdir(cwd)


def run_migrations(url: str, revision: str = "head", *, direction: str = "up") -> None:
    """Run a migration off-loop and re-raise any failure on the caller's thread."""
    error: list[BaseException] = []

    def worker() -> None:
        try:
            _run_alembic(url, revision, direction)
        except BaseException as exc:
            error.append(exc)

    thread = threading.Thread(target=worker)
    thread.start()
    thread.join()

    if error:
        raise error[0]


@pytest.fixture
async def session_factory(
    settings: Settings,
) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    """An Alembic-migrated SQLite database and its session factory."""
    from sqlalchemy.ext.asyncio import create_async_engine

    url = settings.database_url.get_secret_value()
    run_migrations(url)

    engine = create_async_engine(url)
    factory = async_sessionmaker(bind=engine, expire_on_commit=False, autoflush=False)
    try:
        yield factory
    finally:
        await engine.dispose()


@pytest.fixture
async def app(settings: Settings, session_factory: async_sessionmaker[AsyncSession]) -> FastAPI:
    """The application wired to the migrated test database."""
    application = create_app(settings)
    application.state.session_factory = session_factory
    cache = MemoryCacheAdapter()
    application.state.cache = cache
    # The lifespan does not run under ASGITransport, so the realtime store that the
    # lifespan would build is wired here explicitly.
    application.state.leaderboard = build_leaderboard_store(cache)

    return application


@pytest.fixture
async def client(app: FastAPI) -> AsyncIterator[AsyncClient]:
    """An ASGI-backed client wired to the migrated test database."""
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as http_client:
        yield http_client
