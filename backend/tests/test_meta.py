"""Contract metadata endpoint: body, ETag, and conditional requests."""

from __future__ import annotations

from httpx import AsyncClient


async def test_rules_returns_the_contract(client: AsyncClient) -> None:
    response = await client.get("/api/v1/meta/rules")

    assert response.status_code == 200
    body = response.json()
    assert body["contract_version"] == "1.0.0"
    assert [hero["id"] for hero in body["heroes"]] == [
        "iron_man_mk85",
        "captain_america",
        "thor_stormbreaker",
        "doctor_strange",
    ]


async def test_rules_sets_an_etag_and_cache_control(client: AsyncClient) -> None:
    response = await client.get("/api/v1/meta/rules")

    etag = response.headers["ETag"]
    assert etag.startswith('"')
    assert etag.endswith('"')
    assert len(etag) == 66  # 64 hex chars plus the two quotes
    assert response.headers["Cache-Control"] == "public, max-age=60"


async def test_etag_is_stable_across_requests(client: AsyncClient) -> None:
    first = await client.get("/api/v1/meta/rules")
    second = await client.get("/api/v1/meta/rules")

    assert first.headers["ETag"] == second.headers["ETag"]


async def test_matching_if_none_match_returns_304_with_no_body(client: AsyncClient) -> None:
    initial = await client.get("/api/v1/meta/rules")
    etag = initial.headers["ETag"]

    response = await client.get("/api/v1/meta/rules", headers={"If-None-Match": etag})

    assert response.status_code == 304
    assert response.content == b""
    assert response.headers["ETag"] == etag


async def test_stale_if_none_match_returns_the_body(client: AsyncClient) -> None:
    response = await client.get("/api/v1/meta/rules", headers={"If-None-Match": '"deadbeef"'})

    assert response.status_code == 200
    assert response.json()["contract_version"] == "1.0.0"
