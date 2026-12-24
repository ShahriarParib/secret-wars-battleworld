"""Async SQLAlchemy 2.0 engine and session factory.

Schema creation is owned by Alembic. Nothing here calls ``create_all()``.

The models use portable column types so the same metadata runs on PostgreSQL 16
in Compose and CI, and on ``sqlite+aiosqlite`` in unit tests.

The engine is built per application, from that application's settings, and
disposed on shutdown. There is deliberately no process-wide cached engine: a
cached one would let an app constructed with explicit settings borrow another
database URL.
"""

from __future__ import annotations

from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    """Declarative base for all ORM models."""


def build_engine(url: str) -> AsyncEngine:
    """Create an async engine for ``url`` with pool settings suited to it."""
    kwargs: dict[str, object] = {"echo": False, "pool_pre_ping": True}
    if not url.startswith("sqlite"):
        # Pool sizing is meaningless for SQLite's static connections.
        kwargs |= {"pool_size": 10, "max_overflow": 20, "pool_recycle": 1800}

    return create_async_engine(url, **kwargs)


def build_session_factory(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    """Create a session factory bound to ``engine``."""
    return async_sessionmaker(
        bind=engine,
        expire_on_commit=False,
        autoflush=False,
    )
