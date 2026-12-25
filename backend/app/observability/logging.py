"""Structured JSON logging with request correlation."""

from __future__ import annotations

import logging
import sys
from typing import Final

from pythonjsonlogger.json import JsonFormatter

_CONFIGURED: Final = "swb_logging_configured"


class RequestIdFilter(logging.Filter):
    """Attach the current request id to every record."""

    def filter(self, record: logging.LogRecord) -> bool:
        from app.observability.request_id import get_request_id

        record.request_id = get_request_id()
        return True


def configure_logging(level: str = "INFO") -> None:
    """Install a single stdout JSON handler on the root logger (idempotent)."""
    root = logging.getLogger()
    if getattr(root, _CONFIGURED, False):
        root.setLevel(level)
        return

    handler = logging.StreamHandler(stream=sys.stdout)
    handler.setFormatter(
        JsonFormatter(
            "%(asctime)s %(levelname)s %(name)s %(message)s %(request_id)s",
            rename_fields={"asctime": "timestamp", "levelname": "level"},
        ),
    )
    handler.addFilter(RequestIdFilter())

    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(level)
    setattr(root, _CONFIGURED, True)
