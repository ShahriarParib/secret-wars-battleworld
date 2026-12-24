"""Shared FastAPI dependencies."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends, Header, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.cache.leaderboard import (
    InMemoryLeaderboardStore,
    LeaderboardStore,
    build_leaderboard_store,
)
from app.core.config import Settings
from app.models.db import Player
from app.repositories.sql import (
    SqlMatchRepository,
    SqlPlayerRepository,
    SqlProgressionRepository,
)
from app.security.rate_limit import RateLimitDecision, SlidingWindowRateLimiter
from app.services.tokens import hash_token


async def get_session(request: Request) -> AsyncIterator[AsyncSession]:
    """Yield a request-scoped session, committing on success."""
    factory: async_sessionmaker[AsyncSession] = request.app.state.session_factory
    async with factory() as session:
        yield session
        await session.commit()


SessionDep = Annotated[AsyncSession, Depends(get_session)]


def get_player_repo(session: SessionDep) -> SqlPlayerRepository:
    """Player repository bound to the request session."""
    return SqlPlayerRepository(session)


def get_match_repo(session: SessionDep) -> SqlMatchRepository:
    """Match repository bound to the request session."""
    return SqlMatchRepository(session)


def get_progression_repo(session: SessionDep) -> SqlProgressionRepository:
    """Progression repository bound to the request session."""
    return SqlProgressionRepository(session)


async def current_player(
    repo: Annotated[SqlPlayerRepository, Depends(get_player_repo)],
    authorization: Annotated[str | None, Header()] = None,
) -> Player:
    """Resolve the caller from a bearer token.

    A missing or unknown token is 401; a banned player is 403.
    """
    if authorization is None or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    player = await repo.get_by_token_sha256(hash_token(token))
    if player is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if player.is_banned:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Player is banned")

    return player


CurrentPlayer = Annotated[Player, Depends(current_player)]


def get_app_settings(request: Request) -> Settings:
    """The settings this application was built with.

    Read from application state rather than the process-wide cache, so an app
    constructed with explicit settings in a test never borrows the environment's.
    """
    settings: Settings = request.app.state.settings
    return settings


AppSettings = Annotated[Settings, Depends(get_app_settings)]


def get_leaderboard_store(request: Request) -> LeaderboardStore:
    """The realtime leaderboard store, built once per application.

    The test fixture wires ``state.cache`` directly and never runs the lifespan, so the
    store is created on first use rather than assumed to exist.
    """
    store: LeaderboardStore | None = getattr(request.app.state, "leaderboard", None)
    if store is None:
        store = build_leaderboard_store(request.app.state.cache)
        request.app.state.leaderboard = store
    return store


LeaderboardStoreDep = Annotated[LeaderboardStore, Depends(get_leaderboard_store)]


def _limiter(request: Request, *, limit: int, window_seconds: int) -> SlidingWindowRateLimiter:
    return SlidingWindowRateLimiter(
        request.app.state.cache, limit=limit, window_seconds=window_seconds
    )


def get_start_limiter(request: Request, settings: AppSettings) -> SlidingWindowRateLimiter:
    """Rate limiter for ``POST /matches/start``."""
    return _limiter(
        request,
        limit=settings.match_start_rate_limit,
        window_seconds=settings.match_start_rate_window_seconds,
    )


def get_finish_limiter(request: Request, settings: AppSettings) -> SlidingWindowRateLimiter:
    """Rate limiter for ``POST /matches/{id}/finish``."""
    return _limiter(
        request,
        limit=settings.match_finish_rate_limit,
        window_seconds=settings.match_finish_rate_window_seconds,
    )


StartLimiter = Annotated[SlidingWindowRateLimiter, Depends(get_start_limiter)]
FinishLimiter = Annotated[SlidingWindowRateLimiter, Depends(get_finish_limiter)]


def enforce_rate_limit(decision: RateLimitDecision) -> None:
    """Raise 429 when a rate-limit decision denied the request."""
    if decision.allowed:
        return
    raise HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail="Too many requests",
        headers={"Retry-After": str(decision.retry_after_seconds)},
    )


__all__ = [
    "AppSettings",
    "CurrentPlayer",
    "FinishLimiter",
    "InMemoryLeaderboardStore",
    "LeaderboardStoreDep",
    "SessionDep",
    "StartLimiter",
    "current_player",
    "enforce_rate_limit",
    "get_app_settings",
    "get_leaderboard_store",
    "get_match_repo",
    "get_player_repo",
    "get_progression_repo",
    "get_session",
]
