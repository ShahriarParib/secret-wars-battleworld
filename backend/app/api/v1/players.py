"""Player registration and identity."""

from __future__ import annotations

import re
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.api.deps import CurrentPlayer, get_player_repo
from app.repositories.sql import SqlPlayerRepository
from app.services.tokens import generate_token, hash_token

router = APIRouter(prefix="/players", tags=["players"])

DISPLAY_NAME_PATTERN = re.compile(r"^[A-Za-z0-9 _.\-]{2,24}$")


class RegisterRequest(BaseModel):
    """Registration payload."""

    display_name: str = Field(min_length=2, max_length=24)


class RegisterResponse(BaseModel):
    """Registration result.

    ``token`` is shown exactly once. The server keeps only its SHA-256 hash.
    """

    player_id: str
    display_name: str
    token: str


class MeResponse(BaseModel):
    """Identity of the authenticated player."""

    player_id: str
    display_name: str
    is_banned: bool


@router.post("/register", response_model=RegisterResponse, status_code=status.HTTP_201_CREATED)
async def register(
    payload: RegisterRequest,
    repo: Annotated[SqlPlayerRepository, Depends(get_player_repo)],
) -> RegisterResponse:
    """Create a player and return a one-time bearer token."""
    if not DISPLAY_NAME_PATTERN.match(payload.display_name):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "display_name must be 2-24 characters of letters, digits, "
                "space, dot, dash or underscore"
            ),
        )

    token = generate_token()
    player = await repo.create(
        display_name=payload.display_name,
        token_sha256=hash_token(token),
    )

    return RegisterResponse(
        player_id=str(player.id),
        display_name=player.display_name,
        token=token,
    )


@router.get("/me", response_model=MeResponse)
async def me(player: CurrentPlayer) -> MeResponse:
    """Return the authenticated player."""
    return MeResponse(
        player_id=str(player.id),
        display_name=player.display_name,
        is_banned=player.is_banned,
    )
