"""Cache adapters."""

from __future__ import annotations

from app.cache.memory_adapter import MemoryCacheAdapter
from app.cache.protocols import CacheAdapter
from app.cache.redis_adapter import RedisCacheAdapter

__all__ = ["CacheAdapter", "MemoryCacheAdapter", "RedisCacheAdapter"]
