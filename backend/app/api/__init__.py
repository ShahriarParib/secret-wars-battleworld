"""Versioned API routers."""

from __future__ import annotations

from fastapi import APIRouter

from app.api.v1 import leaderboard, matches, meta, players, replays
from app.observability.health import prefixed_router as health_prefixed_router

api_router = APIRouter()
api_router.include_router(health_prefixed_router)
api_router.include_router(meta.router)
api_router.include_router(players.router)
api_router.include_router(matches.router)
api_router.include_router(leaderboard.router)
api_router.include_router(replays.router)

__all__ = ["api_router"]
