"""Per-request correlation id, carried in a ContextVar."""

from __future__ import annotations

import uuid
from contextvars import ContextVar, Token

#: Header carrying the correlation id in and out.
REQUEST_ID_HEADER = "X-Request-ID"

#: ASGI scope key holding the id for this request. The ContextVar is reset
#: before Starlette's outermost error handler runs, so an unhandled 500 needs
#: another way to read it; the scope mapping survives the whole call.
REQUEST_ID_SCOPE_KEY = "swb.request_id"

_request_id: ContextVar[str | None] = ContextVar("swb_request_id", default=None)


def get_request_id() -> str | None:
    """Return the current request id, or None outside a request."""
    return _request_id.get()


def set_request_id(value: str | None) -> Token[str | None]:
    """Set the current request id and return the token for resetting."""
    return _request_id.set(value)


def reset_request_id(token: Token[str | None]) -> None:
    """Restore the previous request id."""
    _request_id.reset(token)


def new_request_id() -> str:
    """Generate a fresh request id."""
    return str(uuid.uuid4())
