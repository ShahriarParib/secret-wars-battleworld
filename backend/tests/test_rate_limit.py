"""Sliding-window rate limiting.

Time is injected, so these tests drive the clock rather than sleeping. Both paths are
covered: the shared cache path and the process-local fallback that takes over when the
cache cannot answer.
"""

from __future__ import annotations

import json

import pytest
from app.cache.memory_adapter import MemoryCacheAdapter
from app.security.rate_limit import (
    KEY_PREFIX,
    MAX_STORED_HITS,
    SlidingWindowRateLimiter,
)


class Clock:
    """A clock the test advances by hand."""

    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class DownCache(MemoryCacheAdapter):
    """A cache that reports itself unreachable."""

    async def ping(self) -> bool:
        return False


def _limiter(
    cache: MemoryCacheAdapter,
    clock: Clock,
    *,
    limit: int = 3,
    window: int = 60,
) -> SlidingWindowRateLimiter:
    return SlidingWindowRateLimiter(
        cache, limit=limit, window_seconds=window, clock=clock, wall_clock=clock
    )


def test_rejects_a_non_positive_limit() -> None:
    with pytest.raises(ValueError, match="limit"):
        SlidingWindowRateLimiter(MemoryCacheAdapter(), limit=0, window_seconds=60)


def test_rejects_a_non_positive_window() -> None:
    with pytest.raises(ValueError, match="window"):
        SlidingWindowRateLimiter(MemoryCacheAdapter(), limit=1, window_seconds=0)


async def test_allows_exactly_the_limit_then_denies() -> None:
    clock = Clock()
    limiter = _limiter(MemoryCacheAdapter(), clock)

    decisions = [await limiter.check("player") for _ in range(3)]
    assert all(decision.allowed for decision in decisions)
    assert [decision.remaining for decision in decisions] == [2, 1, 0]

    denied = await limiter.check("player")
    assert denied.allowed is False
    assert denied.remaining == 0
    assert denied.retry_after_seconds >= 1


async def test_denied_requests_do_not_extend_the_lockout() -> None:
    clock = Clock()
    limiter = _limiter(MemoryCacheAdapter(), clock)
    for _ in range(3):
        await limiter.check("player")

    first = await limiter.check("player")
    clock.advance(30)
    second = await limiter.check("player")

    # The denied hits were not recorded, so the window still empties on schedule.
    assert second.retry_after_seconds < first.retry_after_seconds
    assert second.retry_after_seconds == 30


async def test_window_slides_rather_than_resetting() -> None:
    clock = Clock()
    limiter = _limiter(MemoryCacheAdapter(), clock, limit=2, window=60)

    await limiter.check("player")
    clock.advance(30)
    await limiter.check("player")
    assert (await limiter.check("player")).allowed is False

    # The first hit leaves the window at t+60, so a slot opens exactly then.
    clock.advance(30)
    assert (await limiter.check("player")).allowed is True
    assert (await limiter.check("player")).allowed is False


async def test_a_burst_across_a_boundary_cannot_exceed_the_limit() -> None:
    """A fixed window would allow 2 * limit here; a sliding one does not."""
    clock = Clock()
    limiter = _limiter(MemoryCacheAdapter(), clock, limit=5, window=60)

    for _ in range(5):
        await limiter.check("player")
    clock.advance(59)
    for _ in range(5):
        assert (await limiter.check("player")).allowed is False


async def test_keys_are_independent() -> None:
    limiter = _limiter(MemoryCacheAdapter(), Clock(), limit=1)

    assert (await limiter.check("a")).allowed is True
    assert (await limiter.check("b")).allowed is True
    assert (await limiter.check("a")).allowed is False


async def test_shared_path_uses_the_cache_and_reports_its_source() -> None:
    cache = MemoryCacheAdapter()
    limiter = _limiter(cache, Clock())

    decision = await limiter.check("player")

    assert decision.source == "cache"
    stored = await cache.get(f"{KEY_PREFIX}player")
    assert stored is not None
    assert len(json.loads(stored)) == 1


async def test_fallback_path_is_used_when_the_cache_is_down() -> None:
    limiter = _limiter(DownCache(), Clock(), limit=1)

    first = await limiter.check("player")
    second = await limiter.check("player")

    assert first.source == "memory"
    assert first.allowed is True
    assert second.allowed is False


async def test_the_limit_holds_in_the_fallback_path() -> None:
    """A cache outage makes the limit per-process and weaker, never absent."""
    clock = Clock()
    limiter = _limiter(DownCache(), clock, limit=2, window=60)

    await limiter.check("player")
    await limiter.check("player")
    assert (await limiter.check("player")).allowed is False

    clock.advance(61)
    assert (await limiter.check("player")).allowed is True


async def test_the_fallback_path_survives_a_clock_that_goes_backwards() -> None:
    """The local path uses the monotonic clock, so a wall-clock jump cannot widen it."""
    clock = Clock()
    limiter = _limiter(DownCache(), clock, limit=1, window=60)

    await limiter.check("player")
    clock.advance(-3600)
    assert (await limiter.check("player")).allowed is False


async def test_reset_forgets_a_key() -> None:
    limiter = _limiter(MemoryCacheAdapter(), Clock(), limit=1)
    await limiter.check("player")

    await limiter.reset("player")

    assert (await limiter.check("player")).allowed is True


async def test_a_corrupt_cache_entry_is_treated_as_empty() -> None:
    cache = MemoryCacheAdapter()
    await cache.set(f"{KEY_PREFIX}player", "not json", ttl_seconds=60)
    limiter = _limiter(cache, Clock(), limit=1)

    assert (await limiter.check("player")).allowed is True


async def test_a_cache_entry_of_the_wrong_shape_is_treated_as_empty() -> None:
    cache = MemoryCacheAdapter()
    await cache.set(f"{KEY_PREFIX}player", '{"not":"a list"}', ttl_seconds=60)
    limiter = _limiter(cache, Clock(), limit=1)

    assert (await limiter.check("player")).allowed is True


async def test_non_numeric_hits_are_dropped() -> None:
    clock = Clock()
    cache = MemoryCacheAdapter()
    await cache.set(f"{KEY_PREFIX}player", f'["a", {clock.now}]', ttl_seconds=60)
    limiter = _limiter(cache, clock, limit=2)

    decision = await limiter.check("player")

    # Only the numeric hit counted, so this request fills the window rather than
    # tripping it: the string entry was discarded, not treated as a hit.
    assert decision.allowed is True
    assert decision.remaining == 0


async def test_stored_hits_are_capped() -> None:
    cache = MemoryCacheAdapter()
    clock = Clock()
    limiter = _limiter(cache, clock, limit=MAX_STORED_HITS * 2, window=3600)

    for _ in range(MAX_STORED_HITS + 10):
        await limiter.check("player")

    stored = await cache.get(f"{KEY_PREFIX}player")
    assert stored is not None
    assert len(json.loads(stored)) == MAX_STORED_HITS


async def test_properties_report_the_configuration() -> None:
    limiter = _limiter(MemoryCacheAdapter(), Clock(), limit=7, window=90)

    assert limiter.limit == 7
    assert limiter.window_seconds == 90
