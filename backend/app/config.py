"""Application configuration.

All settings come from environment variables (or a local ``.env`` file that must
never be committed). Secrets must never be exposed through ``VITE_*`` variables.
"""

from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Typed application settings."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        env_prefix="SWB_",
        extra="ignore",
        frozen=True,
    )

    environment: Literal["development", "staging", "production"] = "development"
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] = "INFO"

    api_prefix: str = "/api/v1"

    # Comma-separated list, e.g. "https://game.example.com,https://dev.example.com".
    # Stored as a plain string so an unset env var never trips pydantic-settings'
    # JSON parsing for complex types.
    cors_origins: str = ""

    database_url: SecretStr = SecretStr(
        "postgresql+asyncpg://swb:swb@localhost:5432/swb",
    )
    redis_url: SecretStr = SecretStr("redis://localhost:6379/0")

    score_signing_secret: SecretStr = Field(default=SecretStr("dev-only-insecure-secret"))

    @property
    def is_production(self) -> bool:
        """Whether the app is running with production settings."""
        return self.environment == "production"

    @property
    def cors_origin_list(self) -> list[str]:
        """Parsed, whitespace-trimmed, empty-free CORS origins."""
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return the process-wide cached settings instance."""
    return Settings()
