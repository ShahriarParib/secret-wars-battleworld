"""Realtime leaderboard store: sorted sets plus Pub/Sub, with an in-memory fallback.

The leaderboard is read far more often than it is written, and every read has to be
cheap enough to sit in front of a browser. So the ranked list lives in a Redis sorted
set -- ``ZADD`` to insert, ``ZREVRANGE`` to read the top N -- and updates are announced
on a Pub/Sub channel so subscribed browsers can refresh without polling.

Redis is optional in this application (``/readyz`` reports it as ``degraded``), so the
store degrades with it. :func:`build_leaderboard_store` returns an in-memory
implementation when the cache adapter is not a reachable Redis, which keeps the API
serving correct results from the database-backed fallback path rather than failing.

Two properties a caller should know:

- **Scores are floats in Redis.** ``ZADD`` takes a double, so a score above 2^53 would
  lose precision. Match scores are far below that, but the member name is what carries
  identity: a member is the match id, and the payload published alongside it carries
  the exact integer score.
- **The in-memory store is per-process.** With more than one API replica and no Redis,
  a subscriber only sees updates published by its own process. That is the degraded
  mode, not the intended one; the SSE stream still emits a heartbeat and still delivers
  whatever its process observes.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from contextlib import suppress
from typing import Any, Final, Protocol, runtime_checkable

from app.cache.protocols import CacheAdapter
from app.cache.redis_adapter import RedisCacheAdapter

logger = logging.getLogger(__name__)

#: Channel every verified result is announced on.
CHANNEL: Final = "swb:leaderboard:updates"

#: Prefix for the sorted set holding one board. A board is the pair
#: ``(villain_id, difficulty_id)``, so the key is ``swb:lb:<villain>:<difficulty>``.
KEY_PREFIX: Final = "swb:lb:"

#: How many entries a board keeps. Anything deeper is read from the database, not from
#: the cache: the cache exists to answer "what is the top of this board" cheaply.
MAX_MEMBERS: Final = 1000


def board_key(villain_id: str, difficulty_id: str) -> str:
    """Redis key for one board."""
    return f"{KEY_PREFIX}{villain_id}:{difficulty_id}"


@runtime_checkable
class UpdateSubscription(Protocol):
    """A live stream of announced updates.

    An object rather than an async generator on purpose: a generator registers itself
    only when it is first advanced, so an update published between creating it and
    consuming it would be lost. Registering in ``subscribe()`` closes that gap.
    """

    def __aiter__(self) -> AsyncIterator[dict[str, Any]]:
        """Iterate announced updates as they arrive."""
        ...

    async def aclose(self) -> None:
        """Stop receiving updates and release resources."""
        ...


@runtime_checkable
class LeaderboardStore(Protocol):
    """Ranked writes, ranked reads and update announcements."""

    async def add(self, key: str, member: str, score: int) -> None:
        """Record a verified result on a board."""
        ...

    async def top(self, key: str, limit: int) -> list[tuple[str, int]] | None:
        """Return ``(member, score)`` pairs best-first, or ``None`` when unavailable.

        ``None`` means "this store cannot answer", which is the caller's cue to read the
        database. An empty list means the board is genuinely empty.
        """
        ...

    async def publish(self, payload: dict[str, Any]) -> None:
        """Announce an update to subscribers."""
        ...

    async def subscribe(self) -> UpdateSubscription:
        """Register for updates and return the subscription.

        Registration completes before this returns, so no update published afterwards
        can be missed.
        """
        ...

    async def close(self) -> None:
        """Release resources."""
        ...


class _MemorySubscription:
    """A queue-backed subscription held by the in-memory store."""

    def __init__(
        self, store: InMemoryLeaderboardStore, queue: asyncio.Queue[dict[str, Any]]
    ) -> None:
        self._store = store
        self._queue = queue
        self._closed = False

    def __aiter__(self) -> AsyncIterator[dict[str, Any]]:
        return self._iterate()

    async def _iterate(self) -> AsyncIterator[dict[str, Any]]:
        while not self._closed:
            yield await self._queue.get()

    async def aclose(self) -> None:
        self._closed = True
        self._store.unsubscribe(self._queue)
        # Wake a consumer blocked on an empty queue so it can see the close.
        self._queue.put_nowait({})


class InMemoryLeaderboardStore:
    """Process-local sorted set and fan-out, used when Redis is unavailable."""

    def __init__(self) -> None:
        self._boards: dict[str, dict[str, int]] = {}
        self._subscribers: set[asyncio.Queue[dict[str, Any]]] = set()

    async def add(self, key: str, member: str, score: int) -> None:
        board = self._boards.setdefault(key, {})
        # ZADD keeps the best score for a member; a worse later run must not lower it.
        board[member] = max(score, board.get(member, score))
        if len(board) > MAX_MEMBERS:
            worst = min(board, key=lambda name: board[name])
            del board[worst]

    async def top(self, key: str, limit: int) -> list[tuple[str, int]] | None:
        board = self._boards.get(key, {})
        ordered = sorted(board.items(), key=lambda item: (-item[1], item[0]))
        return ordered[:limit]

    async def publish(self, payload: dict[str, Any]) -> None:
        for queue in list(self._subscribers):
            # A subscriber that is not consuming must not block the publisher.
            if queue.full():
                with suppress(asyncio.QueueEmpty):  # pragma: no cover - defensive
                    queue.get_nowait()
            queue.put_nowait(payload)

    async def subscribe(self) -> UpdateSubscription:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=128)
        self._subscribers.add(queue)
        return _MemorySubscription(self, queue)

    def unsubscribe(self, queue: asyncio.Queue[dict[str, Any]]) -> None:
        """Drop a subscriber queue. Called by the subscription when it closes."""
        self._subscribers.discard(queue)

    async def close(self) -> None:
        self._boards.clear()
        self._subscribers.clear()


class _RedisSubscription:
    """A Pub/Sub-backed subscription."""

    def __init__(self, pubsub: Any) -> None:
        self._pubsub = pubsub

    def __aiter__(self) -> AsyncIterator[dict[str, Any]]:
        return self._iterate()

    async def _iterate(self) -> AsyncIterator[dict[str, Any]]:
        async for message in self._pubsub.listen():
            if message.get("type") != "message":
                continue
            data = message.get("data")
            if not isinstance(data, str):
                continue
            try:
                decoded = json.loads(data)
            except ValueError:
                logger.warning("leaderboard message is not valid JSON; skipping")
                continue
            if isinstance(decoded, dict):
                yield decoded

    async def aclose(self) -> None:
        await self._pubsub.unsubscribe(CHANNEL)
        await self._pubsub.aclose()


class RedisLeaderboardStore:
    """Redis sorted set and Pub/Sub, degrading to a miss rather than raising."""

    def __init__(self, client: Any) -> None:
        self._client = client

    async def add(self, key: str, member: str, score: int) -> None:
        try:
            await self._client.zadd(key, {member: float(score)})
            # Keep only the best MAX_MEMBERS entries so a board cannot grow without
            # bound. ZREVRANGE with scores gives the cut-off in one round trip.
            ranked = await self._client.zrevrange(key, 0, -1, withscores=True)
            if len(ranked) > MAX_MEMBERS:
                cutoff = ranked[MAX_MEMBERS - 1][1]
                await self._client.zremrangebyscore(key, "-inf", cutoff)
        except Exception as exc:
            logger.warning("leaderboard add degraded", extra={"key": key, "error": str(exc)})

    async def top(self, key: str, limit: int) -> list[tuple[str, int]] | None:
        try:
            ranked = await self._client.zrevrange(key, 0, limit - 1, withscores=True)
        except Exception as exc:
            logger.warning("leaderboard read degraded", extra={"key": key, "error": str(exc)})
            return None
        return [(str(member), int(score)) for member, score in ranked]

    async def publish(self, payload: dict[str, Any]) -> None:
        try:
            await self._client.publish(CHANNEL, json.dumps(payload, separators=(",", ":")))
        except Exception as exc:
            logger.warning("leaderboard publish degraded", extra={"error": str(exc)})

    async def subscribe(self) -> UpdateSubscription:
        pubsub = self._client.pubsub()
        await pubsub.subscribe(CHANNEL)
        return _RedisSubscription(pubsub)

    async def close(self) -> None:
        # The client is owned by the cache adapter, which closes it on shutdown.
        return None


def build_leaderboard_store(cache: CacheAdapter) -> LeaderboardStore:
    """Return the best store available for this cache adapter.

    A Redis adapter that answers ``ping`` gets the shared store. Anything else -- an
    in-memory cache, or a Redis that is down right now -- gets the process-local store,
    so the realtime endpoints keep working instead of failing.
    """
    if isinstance(cache, RedisCacheAdapter) and cache.is_redis:
        return RedisLeaderboardStore(cache.client)
    return InMemoryLeaderboardStore()
