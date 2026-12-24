"""Sliding-window rate limiting on top of the existing cache port.

The limiter keeps a log of request timestamps per key and counts the entries inside the
trailing window. That bounds a burst to ``limit`` requests however the requests are
distributed across the window, unlike a fixed window which allows ``2 * limit`` across a
boundary.

Redis is optional in this application (``/readyz`` reports it as ``degraded``), so the
limiter degrades too: when the cache adapter cannot answer, it falls back to a
process-local window instead of failing open. A Redis outage therefore makes the limit
per-process and weaker, never absent.

Two properties a caller should know:

- **Not atomic.** The read-modify-write is not a single Redis operation, so two
  concurrent requests can both observe room in the window. The limit is a guard against
  sustained abuse, not a precise quota. Use it to bound cost, not to enforce a number
  exactly.
- **Clock choice.** The shared path stores wall-clock epoch seconds so that separate
  processes agree; the local path uses the monotonic clock so that a clock adjustment
  cannot widen or collapse a window.
"""

from __future__ import annotations

import json
import logging
import math
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from typing import Final

from app.cache.protocols import CacheAdapter

logger = logging.getLogger(__name__)

#: Key prefix, so rate-limit entries are recognisable in Redis.
KEY_PREFIX: Final = "swb:rl:"

#: Upper bound on how many timestamps are stored per key. Keeps a hostile key from
#: growing the stored value without limit; beyond this the oldest entries are dropped,
#: which can only make the limiter stricter.
MAX_STORED_HITS: Final = 1024


@dataclass(frozen=True)
class RateLimitDecision:
    """The outcome of one rate-limit check."""

    allowed: bool
    limit: int
    remaining: int
    #: Seconds until the oldest hit leaves the window. 0 when allowed.
    retry_after_seconds: int
    #: Whether the decision came from the shared cache or the process-local fallback.
    source: str


class SlidingWindowRateLimiter:
    """Count requests per key inside a trailing window.

    ``clock`` and ``wall_clock`` are injectable so tests can drive time without sleeping.
    """

    def __init__(
        self,
        cache: CacheAdapter,
        *,
        limit: int,
        window_seconds: int,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], float] = time.time,
    ) -> None:
        if limit <= 0:
            raise ValueError("limit must be positive")
        if window_seconds <= 0:
            raise ValueError("window_seconds must be positive")

        self._cache = cache
        self._limit = limit
        self._window = window_seconds
        self._clock = clock
        self._wall_clock = wall_clock
        self._local: dict[str, deque[float]] = {}

    @property
    def limit(self) -> int:
        """Requests permitted per window."""
        return self._limit

    @property
    def window_seconds(self) -> int:
        """Length of the trailing window."""
        return self._window

    async def check(self, key: str) -> RateLimitDecision:
        """Record a request against ``key`` and say whether it is allowed.

        A denied request is not recorded, so a client that keeps hammering does not
        extend its own lockout.
        """
        if await self._cache.ping():
            return await self._check_shared(key)
        return self._check_local(key)

    async def reset(self, key: str) -> None:
        """Forget a key. Used by tests and by administrative tooling."""
        self._local.pop(key, None)
        await self._cache.set(self._cache_key(key), "[]", ttl_seconds=1)

    def _cache_key(self, key: str) -> str:
        return f"{KEY_PREFIX}{key}"

    async def _check_shared(self, key: str) -> RateLimitDecision:
        cache_key = self._cache_key(key)
        now = self._wall_clock()

        hits = self._decode(await self._cache.get(cache_key))
        kept = [hit for hit in hits if now - hit < self._window]

        if len(kept) >= self._limit:
            retry_after = math.ceil(self._window - (now - kept[0]))
            # Rewrite the pruned log so an expired key does not keep its old entries.
            await self._cache.set(cache_key, json.dumps(kept), ttl_seconds=self._window)
            return RateLimitDecision(
                allowed=False,
                limit=self._limit,
                remaining=0,
                retry_after_seconds=max(1, retry_after),
                source="cache",
            )

        kept.append(now)
        if len(kept) > MAX_STORED_HITS:
            kept = kept[-MAX_STORED_HITS:]
        await self._cache.set(cache_key, json.dumps(kept), ttl_seconds=self._window)

        return RateLimitDecision(
            allowed=True,
            limit=self._limit,
            remaining=self._limit - len(kept),
            retry_after_seconds=0,
            source="cache",
        )

    def _check_local(self, key: str) -> RateLimitDecision:
        now = self._clock()
        hits = self._local.setdefault(key, deque())
        while hits and now - hits[0] >= self._window:
            hits.popleft()

        if len(hits) >= self._limit:
            retry_after = math.ceil(self._window - (now - hits[0]))
            return RateLimitDecision(
                allowed=False,
                limit=self._limit,
                remaining=0,
                retry_after_seconds=max(1, retry_after),
                source="memory",
            )

        hits.append(now)
        return RateLimitDecision(
            allowed=True,
            limit=self._limit,
            remaining=self._limit - len(hits),
            retry_after_seconds=0,
            source="memory",
        )

    def _decode(self, raw: str | None) -> list[float]:
        """Parse a stored hit log, tolerating anything a previous process left behind."""
        if raw is None:
            return []
        try:
            decoded = json.loads(raw)
        except (TypeError, ValueError):
            logger.warning("rate limit entry is not valid JSON; treating it as empty")
            return []
        if not isinstance(decoded, list):
            return []
        return [float(item) for item in decoded if isinstance(item, int | float)]
