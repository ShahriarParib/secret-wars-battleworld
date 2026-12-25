"""Minimal async cache interface.

Kept separate from the implementations so the API layer can depend on the
Protocol and tests can pass an in-memory adapter.
"""

from __future__ import annotations

from typing import Protocol, runtime_checkable


@runtime_checkable
class CacheAdapter(Protocol):
    """Minimal async cache interface."""

    async def get(self, key: str) -> str | None:
        """Return the value, or None on a miss or an outage."""
        ...

    async def set(self, key: str, value: str, *, ttl_seconds: int) -> None:
        """Store a value with a TTL. A no-op during an outage."""
        ...

    async def ping(self) -> bool:
        """Whether the backing store answered."""
        ...

    async def close(self) -> None:
        """Release resources."""
        ...
