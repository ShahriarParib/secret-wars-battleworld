"""Shared FastAPI dependencies."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends, Header, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models.db import Player
from app.repositories.sql import (
    SqlMatchRepository,
    SqlPlayerRepository,
    SqlProgressionRepository,
)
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
