"""Configuration: fail-fast secrets, CORS parsing, defaults."""

from __future__ import annotations

import pytest
from app.core.config import MIN_SECRET_LENGTH, Settings, get_settings
from pydantic import ValidationError

STRONG_SECRET = "a" * MIN_SECRET_LENGTH


def test_development_defaults_are_usable() -> None:
    settings = Settings(app_env="development")

    assert settings.is_production is False
    assert settings.api_prefix == "/api/v1"
    assert settings.database_url.get_secret_value().startswith("postgresql+asyncpg://")


def test_secrets_are_not_leaked_by_repr() -> None:
    settings = Settings(app_env="development")

    assert "dev-only-insecure-secret" not in repr(settings)
    assert "swb:swb" not in repr(settings)


def test_blank_signing_secret_is_rejected() -> None:
    with pytest.raises(ValidationError):
        Settings(app_env="development", match_signing_secret="   ")


def test_production_rejects_the_placeholder_secret() -> None:
    with pytest.raises(ValidationError, match="known placeholder"):
        Settings(app_env="production", match_signing_secret="dev-only-insecure-secret")


def test_production_rejects_a_short_secret() -> None:
    with pytest.raises(ValidationError, match="at least"):
        Settings(app_env="production", match_signing_secret="short")


def test_production_accepts_a_strong_secret() -> None:
    settings = Settings(app_env="production", match_signing_secret=STRONG_SECRET)

    assert settings.is_production is True


def test_staging_does_not_enforce_the_production_rule() -> None:
    settings = Settings(app_env="staging", match_signing_secret="short")

    assert settings.is_production is False


def test_invalid_environment_is_rejected() -> None:
    with pytest.raises(ValidationError):
        Settings.model_validate({"app_env": "prod"})


def test_cors_origins_are_parsed_and_trimmed() -> None:
    settings = Settings(cors_origins=" https://a.example.com , https://b.example.com ,, ")

    assert settings.cors_origin_list == ["https://a.example.com", "https://b.example.com"]


def test_empty_cors_origins_yield_an_empty_list() -> None:
    assert Settings(cors_origins="").cors_origin_list == []


def test_get_settings_is_cached() -> None:
    assert get_settings() is get_settings()


def test_production_rejects_the_demo_domain_unlock() -> None:
    """The Doomstadt bypass must never be reachable in production."""
    with pytest.raises(ValidationError, match="DEMO_UNLOCK_ALL_DOMAINS"):
        Settings(
            app_env="production",
            match_signing_secret=STRONG_SECRET,
            demo_unlock_all_domains=True,
        )


def test_development_allows_the_demo_domain_unlock() -> None:
    settings = Settings(app_env="development", demo_unlock_all_domains=True)

    assert settings.demo_unlock_all_domains is True


def test_the_domain_gate_is_closed_by_default() -> None:
    assert Settings(app_env="development").demo_unlock_all_domains is False


def test_match_rate_limits_and_ttl_have_usable_defaults() -> None:
    settings = Settings(app_env="development")

    assert settings.match_start_rate_limit > settings.match_finish_rate_limit
    assert settings.match_start_rate_window_seconds > 0
    assert settings.match_finish_rate_window_seconds > 0
    assert settings.match_session_ttl_seconds >= 60


def test_a_non_positive_match_rate_limit_is_rejected() -> None:
    with pytest.raises(ValidationError):
        Settings(app_env="development", match_start_rate_limit=0)


def test_a_too_short_session_ttl_is_rejected() -> None:
    with pytest.raises(ValidationError):
        Settings(app_env="development", match_session_ttl_seconds=1)
