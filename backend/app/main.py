"""FastAPI application factory.

Schema creation is never performed at startup: Alembic owns it, applied by the
one-shot ``migrate`` compose service.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Response
from fastapi.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse

from app.api import api_router
from app.cache import CacheAdapter, MemoryCacheAdapter, RedisCacheAdapter
from app.cache.leaderboard import build_leaderboard_store
from app.core.config import Settings, get_settings
from app.core.db import build_engine, build_session_factory
from app.observability.health import router as health_router
from app.observability.logging import configure_logging
from app.observability.middleware import (
    RequestIdMiddleware,
    metrics_response,
    request_id_from_scope,
)
from app.observability.request_id import REQUEST_ID_HEADER

logger = logging.getLogger(__name__)


def create_app(settings: Settings | None = None) -> FastAPI:
    """Build and return the configured FastAPI application."""
    config = settings if settings is not None else get_settings()
    configure_logging(config.log_level)

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        cache: CacheAdapter
        if config.app_env == "test":
            cache = MemoryCacheAdapter()
        else:
            cache = RedisCacheAdapter.from_url(config.redis_url.get_secret_value())

        # The engine is built from this app's settings, not the process cache, so
        # an app constructed with explicit settings never borrows another URL.
        engine = build_engine(config.database_url.get_secret_value())
        application.state.cache = cache
        application.state.session_factory = build_session_factory(engine)
        # The realtime leaderboard needs sorted sets and Pub/Sub, which the cache port
        # does not expose, so it gets its own store built from the same client.
        application.state.leaderboard = build_leaderboard_store(cache)
        try:
            yield
        finally:
            await application.state.leaderboard.close()
            await cache.close()
            await engine.dispose()

    application = FastAPI(
        title="Secret Wars: Battleworld API",
        version="0.2.0",
        docs_url=None if config.is_production else "/docs",
        redoc_url=None,
        openapi_url=None if config.is_production else "/openapi.json",
        lifespan=lifespan,
    )

    application.state.settings = config

    application.add_middleware(RequestIdMiddleware)

    origins = config.cors_origin_list
    if origins:
        application.add_middleware(
            CORSMiddleware,
            allow_origins=origins,
            allow_credentials=True,
            allow_methods=["GET", "POST"],
            allow_headers=["Authorization", "Content-Type", "X-Request-ID"],
            expose_headers=["X-Request-ID", "ETag"],
        )

    application.include_router(api_router, prefix=config.api_prefix)
    # Probes live at the root so container health checks need no API version.
    application.include_router(health_router)

    @application.get("/metrics", include_in_schema=False)
    async def metrics() -> Response:
        """Prometheus exposition. Denied at the Nginx edge; internal only."""
        return metrics_response()

    @application.exception_handler(Exception)
    async def unhandled_error(request: Request, exc: Exception) -> JSONResponse:
        """Return a JSON 500 that still carries the request id.

        The body is deliberately opaque: no exception type or message reaches the
        client. The middleware's ContextVar is already reset by the time this
        runs, so the id is read from the ASGI scope instead.
        """
        # Outside the ``except`` block the traceback is no longer active, so it
        # has to be passed explicitly.
        logger.error("unhandled error", exc_info=exc, extra={"path": request.url.path})
        headers: dict[str, str] = {}
        request_id = request_id_from_scope(request.scope)
        if request_id is not None:
            headers[REQUEST_ID_HEADER] = request_id
        return JSONResponse(
            status_code=500,
            content={"detail": "Internal Server Error"},
            headers=headers,
        )

    return application


app = create_app()
