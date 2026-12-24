"""Versioned API routers."""

from __future__ import annotations

from fastapi import APIRouter

from app.routers import health

api_router = APIRouter()
api_router.include_router(health.router, tags=["health"])

__all__ = ["api_router"]
