"""Portable column types.

Postgres gets native ``UUID``, ``JSONB`` and ``TIMESTAMPTZ``; SQLite gets
equivalents that round-trip the same Python values. This is what lets the unit
tests run on ``sqlite+aiosqlite`` while Compose and CI run on PostgreSQL 16.
"""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import DateTime, String, Text, TypeDecorator
from sqlalchemy.dialects.postgresql import JSONB, UUID


class GUID(TypeDecorator[uuid.UUID]):
    """UUID column: native ``uuid`` on Postgres, 36-char text elsewhere."""

    impl = String(36)
    cache_ok = True

    def load_dialect_impl(self, dialect: Any) -> Any:
        if dialect.name == "postgresql":
            return dialect.type_descriptor(UUID(as_uuid=True))
        return dialect.type_descriptor(String(36))

    def process_bind_param(self, value: uuid.UUID | str | None, dialect: Any) -> Any:
        if value is None:
            return None
        if not isinstance(value, uuid.UUID):
            value = uuid.UUID(str(value))
        if dialect.name == "postgresql":
            return value
        return str(value)

    def process_result_value(self, value: Any, _dialect: Any) -> uuid.UUID | None:
        if value is None:
            return None
        if isinstance(value, uuid.UUID):
            return value
        return uuid.UUID(str(value))


class JSONDict(TypeDecorator[dict[str, Any]]):
    """JSON object column: ``JSONB`` on Postgres, JSON text elsewhere."""

    impl = Text
    cache_ok = True

    def load_dialect_impl(self, dialect: Any) -> Any:
        if dialect.name == "postgresql":
            return dialect.type_descriptor(JSONB())
        return dialect.type_descriptor(Text())

    def process_bind_param(self, value: dict[str, Any] | None, _dialect: Any) -> Any:
        if value is None:
            return None
        return json.dumps(value, separators=(",", ":"), sort_keys=True)

    def process_result_value(self, value: Any, _dialect: Any) -> dict[str, Any] | None:
        if value is None:
            return None
        if isinstance(value, dict):
            return value
        decoded: dict[str, Any] = json.loads(str(value))
        return decoded


def utc_now() -> datetime:
    """Timezone-aware current time, for column defaults."""
    return datetime.now(UTC)


#: Timestamp column that is timezone-aware on Postgres and naive-UTC on SQLite.
TimestampTZ = DateTime(timezone=True)
