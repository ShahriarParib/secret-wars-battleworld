"""Cache adapters: behaviour and graceful degradation."""

from __future__ import annotations

import pytest
from app.cache import MemoryCacheAdapter, RedisCacheAdapter
from redis.exceptions import ConnectionError as RedisConnectionError


async def test_memory_adapter_round_trips() -> None:
    cache = MemoryCacheAdapter()

    assert await cache.get("missing") is None
    await cache.set("k", "v", ttl_seconds=60)
    assert await cache.get("k") == "v"
    assert await cache.ping() is True


async def test_memory_adapter_close_clears() -> None:
    cache = MemoryCacheAdapter()
    await cache.set("k", "v", ttl_seconds=60)
    await cache.close()

    assert await cache.get("k") is None


class _BrokenRedis:
    """A Redis client whose every call fails as if the server were down."""

    async def get(self, _key: str) -> None:
        raise RedisConnectionError("connection refused")

    async def set(self, _key: str, _value: str, *, ex: int = 0) -> None:
        raise RedisConnectionError(f"connection refused (ex={ex})")

    async def ping(self) -> None:
        raise RedisConnectionError("connection refused")

    async def aclose(self) -> None:
        raise RedisConnectionError("connection refused")


async def test_redis_get_degrades_to_a_miss() -> None:
    cache = RedisCacheAdapter(_BrokenRedis())

    assert await cache.get("k") is None


async def test_redis_set_degrades_silently() -> None:
    cache = RedisCacheAdapter(_BrokenRedis())

    await cache.set("k", "v", ttl_seconds=60)  # must not raise


async def test_redis_ping_reports_unhealthy() -> None:
    cache = RedisCacheAdapter(_BrokenRedis())

    assert await cache.ping() is False


async def test_redis_close_degrades_silently() -> None:
    cache = RedisCacheAdapter(_BrokenRedis())

    await cache.close()  # must not raise


async def test_redis_returns_only_strings() -> None:
    class BytesRedis:
        async def get(self, _key: str) -> bytes:
            return b"raw"

    cache = RedisCacheAdapter(BytesRedis())

    assert await cache.get("k") is None


@pytest.mark.parametrize("value", ["", "a", "x" * 100])
async def test_redis_round_trip_with_a_working_client(value: str) -> None:
    class WorkingRedis:
        def __init__(self) -> None:
            self.store: dict[str, str] = {}
            self.ttls: dict[str, int] = {}

        async def get(self, key: str) -> str | None:
            return self.store.get(key)

        async def set(self, key: str, val: str, *, ex: int = 0) -> None:
            self.store[key] = val
            self.ttls[key] = ex

    client = WorkingRedis()
    cache = RedisCacheAdapter(client)
    await cache.set("k", value, ttl_seconds=60)

    assert await cache.get("k") == value
    assert client.ttls["k"] == 60
