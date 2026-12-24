"""Versioned API routers."""

from __future__ import annotations

from fastapi import APIRouter

from app.api.v1 import meta, players
from app.observability.health import prefixed_router as health_prefixed_router

api_router = APIRouter()
api_router.include_router(health_prefixed_router)
api_router.include_router(meta.router)
api_router.include_router(players.router)

__all__ = ["api_router"]
