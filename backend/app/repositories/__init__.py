"""Persistence adapters and their Protocols."""

from __future__ import annotations

from app.repositories.protocols import (
    MatchRepository,
    PlayerRepository,
    ProgressionRepository,
)

__all__ = [
    "MatchRepository",
    "PlayerRepository",
    "ProgressionRepository",
]
