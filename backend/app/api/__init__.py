"""Versioned API routers."""

from __future__ import annotations

from fastapi import APIRouter

from app.api.v1 import (
    leaderboard,
    matches,
    meta,
    players,
    progression,
    replays,
    rt_matches,
    task_games,
)
from app.observability.health import prefixed_router as health_prefixed_router

api_router = APIRouter()
api_router.include_router(health_prefixed_router)
api_router.include_router(meta.router)
api_router.include_router(players.router)
api_router.include_router(progression.router)
api_router.include_router(task_games.router)
api_router.include_router(matches.router)
api_router.include_router(rt_matches.router)
api_router.include_router(leaderboard.router)
api_router.include_router(replays.router)

__all__ = ["api_router"]
