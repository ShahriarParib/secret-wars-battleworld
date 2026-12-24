"""FastAPI application factory.

Note: schema creation is never performed at startup. Database migrations are
applied exclusively by Alembic (see the ``migrate`` one-shot compose service).
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from prometheus_client import make_asgi_app

from app.config import get_settings
from app.logging_config import configure_logging
from app.routers import api_router, health


def create_app() -> FastAPI:
    """Build and return the configured FastAPI application."""
    settings = get_settings()
    configure_logging(settings.log_level)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        # Startup/shutdown hooks. Do NOT call Base.metadata.create_all() here;
        # Alembic owns the schema.
        yield

    application = FastAPI(
        title="Secret Wars: Battleworld API",
        version="0.1.0",
        docs_url=None if settings.is_production else "/docs",
        redoc_url=None,
        openapi_url=None if settings.is_production else "/openapi.json",
        lifespan=lifespan,
    )

    origins = settings.cors_origin_list
    if origins:
        application.add_middleware(
            CORSMiddleware,
            allow_origins=origins,
            allow_credentials=True,
            allow_methods=["GET", "POST"],
            allow_headers=["Authorization", "Content-Type"],
        )

    application.include_router(api_router, prefix=settings.api_prefix)

    # Unprefixed alias so container health checks and probes can hit a stable
    # path without knowing the API version.
    application.include_router(health.router, tags=["health"])

    # Internal-only metrics. The Nginx edge denies /metrics to the public.
    application.mount("/metrics", make_asgi_app())

    return application


app = create_app()
