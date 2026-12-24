"""Liveness and readiness probes.

``/healthz`` performs no I/O so a container health check never depends on the
database. ``/readyz`` requires the database and treats Redis as optional,
reporting ``degraded`` rather than failing.

The same handlers are mounted twice: once at the root for container probes, and
once under the API prefix so the browser shell can reach them through the Nginx
edge, which proxies only ``/api/``.
"""

from __future__ import annotations

from typing import Final

from fastapi import APIRouter, Request, Response, status
from pydantic import BaseModel
from sqlalchemy import text

router = APIRouter(tags=["health"])
#: Same routes, reachable through the edge under the configured API prefix.
prefixed_router = APIRouter(tags=["health"])


class HealthResponse(BaseModel):
    """Liveness payload. Must stay exactly ``{"status": "ok"}``."""

    status: str


class ReadyResponse(BaseModel):
    """Readiness payload with per-dependency detail."""

    status: str
    database: str
    cache: str


_HEALTH: Final = HealthResponse(status="ok")


async def _healthz() -> HealthResponse:
    """Return liveness. No database or cache I/O."""
    return _HEALTH


async def _readyz(request: Request, response: Response) -> ReadyResponse:
    """Return readiness. 503 when the database is unreachable."""
    session_factory = request.app.state.session_factory
    cache = request.app.state.cache

    database_status = "ok"
    try:
        async with session_factory() as session:
            await session.execute(text("SELECT 1"))
    except Exception:
        database_status = "down"

    cache_status = "ok" if await cache.ping() else "degraded"

    if database_status != "ok":
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        overall = "down"
    elif cache_status != "ok":
        overall = "degraded"
    else:
        overall = "ok"

    return ReadyResponse(status=overall, database=database_status, cache=cache_status)


@router.get("/healthz", response_model=HealthResponse)
async def healthz() -> HealthResponse:
    """Root liveness probe."""
    return await _healthz()


@router.get("/readyz", response_model=ReadyResponse)
async def readyz(request: Request, response: Response) -> ReadyResponse:
    """Root readiness probe."""
    return await _readyz(request, response)


@prefixed_router.get("/healthz", response_model=HealthResponse, operation_id="healthz_v1")
async def healthz_prefixed() -> HealthResponse:
    """Versioned liveness probe, reachable through the edge."""
    return await _healthz()


@prefixed_router.get("/readyz", response_model=ReadyResponse, operation_id="readyz_v1")
async def readyz_prefixed(request: Request, response: Response) -> ReadyResponse:
    """Versioned readiness probe, reachable through the edge."""
    return await _readyz(request, response)
