"""Liveness endpoint.

``/healthz`` is intentionally dependency-free so the container health check does
not require Postgres or Redis to be reachable.
"""

from __future__ import annotations

from typing import Final

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter()


class HealthResponse(BaseModel):
    """Health payload. Must stay exactly ``{"status": "ok"}``."""

    status: str


_HEALTH: Final = HealthResponse(status="ok")


@router.get("/healthz", response_model=HealthResponse)
async def healthz() -> HealthResponse:
    """Return the liveness status."""
    return _HEALTH
