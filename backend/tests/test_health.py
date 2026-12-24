"""Health, readiness, metrics and request-id behaviour."""

from __future__ import annotations

from app.observability.request_id import REQUEST_ID_HEADER
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient


async def test_healthz_returns_ok_without_io(client: AsyncClient) -> None:
    response = await client.get("/healthz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


async def test_healthz_is_reachable_with_and_without_the_api_prefix(client: AsyncClient) -> None:
    root = await client.get("/healthz")
    prefixed = await client.get("/api/v1/healthz")

    assert root.status_code == 200
    assert prefixed.status_code == 200
    assert prefixed.json() == {"status": "ok"}


async def test_prefixed_readyz_matches_the_root_probe(client: AsyncClient) -> None:
    response = await client.get("/api/v1/readyz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "database": "ok", "cache": "ok"}


async def test_readyz_ok_when_database_and_cache_are_up(client: AsyncClient) -> None:
    response = await client.get("/readyz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "database": "ok", "cache": "ok"}


async def test_readyz_degraded_when_cache_is_down(client: AsyncClient, app: FastAPI) -> None:
    app.state.cache._healthy = False

    response = await client.get("/readyz")

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "degraded"
    assert body["cache"] == "degraded"
    assert body["database"] == "ok"


async def test_readyz_503_when_database_is_down(client: AsyncClient, app: FastAPI) -> None:
    class BrokenFactory:
        def __call__(self) -> object:
            raise RuntimeError("database unavailable")

    app.state.session_factory = BrokenFactory()

    response = await client.get("/readyz")

    assert response.status_code == 503
    body = response.json()
    assert body["status"] == "down"
    assert body["database"] == "down"


async def test_metrics_exposes_prometheus_text(client: AsyncClient) -> None:
    await client.get("/healthz")

    response = await client.get("/metrics")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    assert "swb_http_requests_total" in response.text


async def test_request_id_is_generated_when_absent(client: AsyncClient) -> None:
    response = await client.get("/healthz")

    assert REQUEST_ID_HEADER in response.headers
    assert len(response.headers[REQUEST_ID_HEADER]) >= 32


async def test_request_id_is_propagated_when_supplied(client: AsyncClient) -> None:
    response = await client.get("/healthz", headers={REQUEST_ID_HEADER: "trace-abc-123"})

    assert response.headers[REQUEST_ID_HEADER] == "trace-abc-123"


async def test_an_unsafe_inbound_request_id_is_replaced(client: AsyncClient) -> None:
    response = await client.get("/healthz", headers={REQUEST_ID_HEADER: "bad id <script>"})

    assert response.headers[REQUEST_ID_HEADER] != "bad id <script>"
    assert len(response.headers[REQUEST_ID_HEADER]) >= 32


async def test_an_oversized_inbound_request_id_is_replaced(client: AsyncClient) -> None:
    response = await client.get("/healthz", headers={REQUEST_ID_HEADER: "a" * 200})

    assert len(response.headers[REQUEST_ID_HEADER]) <= 64


async def test_metrics_are_not_recorded_for_probes(client: AsyncClient) -> None:
    await client.get("/healthz")
    await client.get("/readyz")
    await client.get("/api/v1/healthz")

    body = (await client.get("/metrics")).text

    assert 'path="/healthz"' not in body
    assert 'path="/readyz"' not in body
    assert 'path="/api/v1/healthz"' not in body


async def test_metrics_label_the_route_template_not_the_raw_path(client: AsyncClient) -> None:
    await client.post("/api/v1/players/register", json={"display_name": "MetricFan"})

    body = (await client.get("/metrics")).text

    assert 'path="/players/register"' in body


async def test_an_unhandled_error_still_yields_a_500(app: FastAPI) -> None:
    @app.get("/boom")
    async def boom() -> None:
        raise RuntimeError("deliberate")

    # raise_app_exceptions=False models a real server, where Starlette's handler
    # turns the exception into a 500 instead of propagating it into the test.
    transport = ASGITransport(app=app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://testserver") as server:
        response = await server.get("/boom")

    # The exception must reach the error handler as a JSON 500, not be masked by
    # the middleware tripping over its own unbound response, and the request id
    # must survive so the failure stays traceable in the logs.
    assert response.status_code == 500
    assert response.json() == {"detail": "Internal Server Error"}
    assert REQUEST_ID_HEADER in response.headers
