"""Configuration and logging tests."""

from __future__ import annotations

import logging

import pytest
from app.config import Settings, get_settings
from app.logging_config import configure_logging
from pydantic import ValidationError


def _json_handlers(root: logging.Logger) -> list[logging.Handler]:
    from pythonjsonlogger.json import JsonFormatter

    return [h for h in root.handlers if isinstance(h.formatter, JsonFormatter)]


def test_defaults_are_development_safe(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "SWB_ENVIRONMENT",
        "SWB_DATABASE_URL",
        "SWB_REDIS_URL",
        "SWB_SCORE_SIGNING_SECRET",
    ):
        monkeypatch.delenv(name, raising=False)

    settings = Settings()

    assert settings.environment == "development"
    assert settings.is_production is False
    assert settings.api_prefix == "/api/v1"
    assert settings.database_url.get_secret_value().startswith("postgresql+asyncpg://")


def test_secrets_are_not_leaked_by_repr() -> None:
    settings = Settings()

    assert "dev-only-insecure-secret" not in repr(settings)
    assert "swb:swb" not in repr(settings)


def test_invalid_environment_is_rejected() -> None:
    with pytest.raises(ValidationError):
        Settings.model_validate({"environment": "prod"})


def test_get_settings_is_cached() -> None:
    assert get_settings() is get_settings()


def test_configure_logging_is_idempotent() -> None:
    root = logging.getLogger()

    configure_logging("INFO")
    configure_logging("DEBUG")

    # Calling twice must not stack duplicate JSON handlers.
    assert len(_json_handlers(root)) == 1
    assert root.level == logging.DEBUG
