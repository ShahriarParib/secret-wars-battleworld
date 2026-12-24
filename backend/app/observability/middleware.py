"""Request correlation and request metrics."""

from __future__ import annotations

import time
from collections.abc import Mapping

from fastapi import Request, Response
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint

from app.observability.request_id import (
    REQUEST_ID_HEADER,
    REQUEST_ID_SCOPE_KEY,
    new_request_id,
    reset_request_id,
    set_request_id,
)

#: Probes are excluded so scrapes and health checks do not pollute the metrics.
_EXCLUDED_PATHS = frozenset(
    {"/metrics", "/healthz", "/readyz", "/api/v1/healthz", "/api/v1/readyz"}
)

REQUESTS = Counter(
    "swb_http_requests_total",
    "HTTP requests handled, labelled by method, path template and status.",
    labelnames=("method", "path", "status"),
)

LATENCY = Histogram(
    "swb_http_request_duration_seconds",
    "HTTP request duration in seconds, labelled by method and path template.",
    labelnames=("method", "path"),
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0),
)


def metrics_response() -> Response:
    """Prometheus exposition payload for the internal `/metrics` route."""
    return Response(content=generate_latest(), media_type=CONTENT_TYPE_LATEST)


def request_id_from_scope(scope: Mapping[str, object]) -> str | None:
    """Return the id this middleware assigned, for handlers outside it."""
    value = scope.get(REQUEST_ID_SCOPE_KEY)
    return value if isinstance(value, str) else None


class RequestIdMiddleware(BaseHTTPMiddleware):
    """Propagate `X-Request-ID` in and out, and record request metrics.

    An inbound header is trusted only when it looks like a correlation id
    (bounded length, safe characters), so a caller cannot inject header content
    or bloat every log line.
    """

    MAX_INBOUND_LENGTH = 64

    def _inbound_id(self, request: Request) -> str | None:
        candidate = request.headers.get(REQUEST_ID_HEADER)
        if candidate is None or not 1 <= len(candidate) <= self.MAX_INBOUND_LENGTH:
            return None
        if not all(char.isalnum() or char in "-_." for char in candidate):
            return None
        return candidate

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        request_id = self._inbound_id(request) or new_request_id()
        request.scope[REQUEST_ID_SCOPE_KEY] = request_id
        token = set_request_id(request_id)

        start = time.perf_counter()
        response: Response | None = None
        try:
            response = await call_next(request)
        finally:
            duration = time.perf_counter() - start
            # A handler that raised produced no response, so there is no status to
            # label. The exception must propagate unchanged.
            if response is not None and request.url.path not in _EXCLUDED_PATHS:
                # Use the route template when available so labels stay bounded.
                route = request.scope.get("route")
                path = getattr(route, "path", request.url.path)
                REQUESTS.labels(request.method, path, str(response.status_code)).inc()
                LATENCY.labels(request.method, path).observe(duration)
            reset_request_id(token)

        response.headers[REQUEST_ID_HEADER] = request_id
        return response
