"""Fail-fast application configuration.

Every setting comes from the environment. There is no implicit fallback for
secrets in production: a weak or missing ``MATCH_SIGNING_SECRET`` refuses to
start rather than signing with a guessable key.

Environment variables are the upper-cased field names: ``APP_ENV``,
``LOG_LEVEL``, ``DATABASE_URL``, ``REDIS_URL``, ``MATCH_SIGNING_SECRET``,
``CORS_ORIGINS`` and ``RULES_PATH``.

No balance or timing number lives here. Every gameplay value, including the
presentation timing the clear-time floor is derived from, is read from
``contracts/game_rules.v1.json`` at request time, so the contract stays the single
source of truth.
"""

from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

#: Secrets shorter than this are rejected in production.
MIN_SECRET_LENGTH = 32

#: Values that must never reach production, whatever their length.
WEAK_SECRETS = frozenset(
    {
        "secret",
        "changeme",
        "change-me",
        "change-me-signing-secret",
        "dev-only-insecure-secret",
        "test",
        "password",
    }
)


class Settings(BaseSettings):
    """Typed application settings."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        frozen=True,
    )

    app_env: Literal["development", "staging", "production", "test"] = "development"
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] = "INFO"

    api_prefix: str = "/api/v1"

    # Comma-separated. Stored as a plain string so an unset variable never trips
    # pydantic-settings' JSON decoding for complex types.
    cors_origins: str = ""

    database_url: SecretStr = SecretStr("postgresql+asyncpg://swb:swb@localhost:5432/swb")
    redis_url: SecretStr = SecretStr("redis://localhost:6379/0")

    match_signing_secret: SecretStr = SecretStr("dev-only-insecure-secret")

    # Relative paths resolve against the repository root; see services.rules_loader.
    rules_path: str = Field(default="contracts/game_rules.v1.json", min_length=1)

    # Opens Doomstadt without the four Baron clears. Development only: the validator
    # below refuses it in production, so it can never weaken the real gate.
    demo_unlock_all_domains: bool = False

    # Bounds on the two write endpoints. Start is cheap and happens once per run;
    # finish runs a full fight simulation, so it is limited more tightly.
    match_start_rate_limit: int = Field(default=30, ge=1)
    match_start_rate_window_seconds: int = Field(default=60, ge=1)
    match_finish_rate_limit: int = Field(default=10, ge=1)
    match_finish_rate_window_seconds: int = Field(default=60, ge=1)

    # How long a signed session token stays valid. A run longer than this cannot be
    # finished, which bounds how long an unfinished match holds a row.
    match_session_ttl_seconds: int = Field(default=3600, ge=60)

    @field_validator("match_signing_secret")
    @classmethod
    def _reject_blank_secret(cls, value: SecretStr) -> SecretStr:
        if not value.get_secret_value().strip():
            raise ValueError("MATCH_SIGNING_SECRET must not be blank")
        return value

    @model_validator(mode="after")
    def _reject_weak_production_secret(self) -> Settings:
        if self.app_env != "production":
            return self

        if self.demo_unlock_all_domains:
            raise ValueError(
                "DEMO_UNLOCK_ALL_DOMAINS bypasses the Doomstadt gate and must not be "
                "enabled in production"
            )

        secret = self.match_signing_secret.get_secret_value()
        if secret.lower() in WEAK_SECRETS:
            raise ValueError(
                "MATCH_SIGNING_SECRET is a known placeholder; set a real secret in production"
            )
        if len(secret) < MIN_SECRET_LENGTH:
            raise ValueError(
                "MATCH_SIGNING_SECRET must be at least "
                f"{MIN_SECRET_LENGTH} characters in production"
            )
        return self

    @property
    def is_production(self) -> bool:
        """Whether the app is running with production settings."""
        return self.app_env == "production"

    @property
    def cors_origin_list(self) -> list[str]:
        """Parsed, trimmed, empty-free CORS origins."""
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return the process-wide cached settings instance."""
    return Settings()
