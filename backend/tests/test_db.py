"""Database engine and session factory tests.

No live database is required: these assert wiring only, and they deliberately
prove that importing the module never creates tables.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator
from typing import cast

import pytest
from app import db
from app.db import Base, get_db_session, get_engine, get_session_factory
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker


@pytest.fixture(autouse=True)
def _clear_caches() -> None:
    get_engine.cache_clear()
    get_session_factory.cache_clear()


def test_engine_is_async_and_cached() -> None:
    engine = get_engine()

    assert isinstance(engine, AsyncEngine)
    assert engine.dialect.name == "postgresql"
    assert get_engine() is engine


def test_session_factory_is_cached() -> None:
    factory = get_session_factory()

    assert isinstance(factory, async_sessionmaker)
    assert factory.kw["expire_on_commit"] is False
    assert get_session_factory() is factory


def test_importing_db_never_creates_tables() -> None:
    # create_all() is forbidden at startup; the metadata must be empty until
    # models are declared in a later slice.
    assert Base.metadata.tables == {}


async def test_get_db_session_yields_an_async_session() -> None:
    generator = cast("AsyncGenerator[AsyncSession, None]", get_db_session())
    session = await anext(generator)

    assert isinstance(session, AsyncSession)

    await generator.aclose()


def test_base_is_declarative() -> None:
    assert hasattr(Base, "metadata")
    assert db.Base is Base
