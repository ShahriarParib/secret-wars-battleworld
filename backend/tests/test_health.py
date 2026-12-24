"""Health endpoint tests."""

from __future__ import annotations

from httpx import AsyncClient


async def test_healthz_returns_ok(client: AsyncClient) -> None:
    response = await client.get("/api/v1/healthz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


async def test_healthz_content_type_is_json(client: AsyncClient) -> None:
    response = await client.get("/api/v1/healthz")

    assert response.headers["content-type"].startswith("application/json")


async def test_unprefixed_healthz_alias_matches(client: AsyncClient) -> None:
    response = await client.get("/healthz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


async def test_metrics_endpoint_is_exposed_to_the_backend(client: AsyncClient) -> None:
    # The edge (Nginx) denies /metrics publicly; the backend still serves it
    # for the internal Prometheus scraper. The ASGI mount redirects
    # /metrics -> /metrics/, which Prometheus follows.
    response = await client.get("/metrics", follow_redirects=True)

    assert response.status_code == 200
    assert "python_info" in response.text or "python_gc" in response.text


async def test_unknown_route_returns_404(client: AsyncClient) -> None:
    response = await client.get("/api/v1/does-not-exist")

    assert response.status_code == 404
