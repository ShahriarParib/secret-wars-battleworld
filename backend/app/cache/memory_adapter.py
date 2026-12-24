"""In-process cache adapter.

Used in unit tests and as a local fallback when Redis is not configured.
"""

from __future__ import annotations

import time


class MemoryCacheAdapter:
    """Dict-backed cache with a real, monotonic-clock TTL."""

    def __init__(self) -> None:
        self._store: dict[str, tuple[str, float | None]] = {}
        self._healthy = True

    async def get(self, key: str) -> str | None:
        entry = self._store.get(key)
        if entry is None:
            return None
        value, expires_at = entry
        if expires_at is not None and time.monotonic() >= expires_at:
            del self._store[key]
            return None
        return value

    async def set(self, key: str, value: str, *, ttl_seconds: int) -> None:
        expires_at = time.monotonic() + ttl_seconds if ttl_seconds > 0 else None
        self._store[key] = (value, expires_at)

    async def ping(self) -> bool:
        return self._healthy

    async def close(self) -> None:
        self._store.clear()
