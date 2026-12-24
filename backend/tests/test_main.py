"""Application factory tests."""

from __future__ import annotations

from typing import cast

import pytest
from app.config import get_settings
from app.main import create_app
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware


def _has_cors_middleware(application: FastAPI) -> bool:
    return any(
        cast("type[object]", middleware.cls) is CORSMiddleware
        for middleware in application.user_middleware
    )


def test_docs_are_enabled_outside_production(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SWB_ENVIRONMENT", "development")
    get_settings.cache_clear()

    application = create_app()

    assert application.docs_url == "/docs"


def test_docs_are_disabled_in_production(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SWB_ENVIRONMENT", "production")
    get_settings.cache_clear()

    application = create_app()

    assert application.docs_url is None
    assert application.openapi_url is None


def test_no_cors_middleware_without_configured_origins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SWB_ENVIRONMENT", "development")
    monkeypatch.delenv("SWB_CORS_ORIGINS", raising=False)
    get_settings.cache_clear()

    application = create_app()

    assert not _has_cors_middleware(application)


def test_cors_middleware_added_when_origins_configured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SWB_ENVIRONMENT", "development")
    monkeypatch.setenv("SWB_CORS_ORIGINS", "https://game.example.com")
    get_settings.cache_clear()

    application = create_app()

    assert _has_cors_middleware(application)
