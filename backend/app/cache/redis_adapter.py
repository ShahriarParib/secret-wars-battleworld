"""Redis cache adapter with graceful degradation.

Redis is optional. When it is unreachable, reads return None and writes are
dropped, so a Redis outage can never turn into a 500 on a player request.
``/readyz`` reports this as ``degraded`` rather than failing.
"""

from __future__ import annotations

import logging
from typing import Any

import redis.asyncio as redis
from redis.exceptions import RedisError

logger = logging.getLogger(__name__)

#: Errors that mean "Redis is unavailable", not "this call was wrong".
UNAVAILABLE: tuple[type[Exception], ...] = (RedisError, OSError, TimeoutError)


class RedisCacheAdapter:
    """Redis-backed cache that degrades instead of raising."""

    def __init__(self, client: Any) -> None:
        self._client = client

    @classmethod
    def from_url(cls, url: str) -> RedisCacheAdapter:
        """Build an adapter from a Redis URL."""
        return cls(redis.from_url(url, decode_responses=True))

    @property
    def is_redis(self) -> bool:
        """Whether this adapter is backed by Redis at all.

        The realtime leaderboard store needs richer commands than the cache port
        offers (sorted sets, Pub/Sub), so it asks for the underlying client rather than
        re-implementing those on top of get/set.
        """
        return True

    @property
    def client(self) -> Any:
        """The underlying Redis client, for callers that need sorted sets or Pub/Sub."""
        return self._client

    async def get(self, key: str) -> str | None:
        try:
            value = await self._client.get(key)
        except UNAVAILABLE as exc:
            logger.warning("cache get degraded", extra={"key": key, "error": str(exc)})
            return None
        return value if isinstance(value, str) else None

    async def set(self, key: str, value: str, *, ttl_seconds: int) -> None:
        try:
            await self._client.set(key, value, ex=ttl_seconds)
        except UNAVAILABLE as exc:
            logger.warning("cache set degraded", extra={"key": key, "error": str(exc)})

    async def ping(self) -> bool:
        try:
            return bool(await self._client.ping())
        except UNAVAILABLE as exc:
            logger.warning("cache ping degraded", extra={"error": str(exc)})
            return False

    async def close(self) -> None:
        try:
            await self._client.aclose()
        except UNAVAILABLE as exc:
            logger.warning("cache close degraded", extra={"error": str(exc)})
