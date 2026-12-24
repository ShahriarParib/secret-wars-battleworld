"""Player registration, one-time tokens, and authenticated identity."""

from __future__ import annotations

from app.repositories.sql import SqlPlayerRepository
from app.services.tokens import hash_token
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker


async def test_register_returns_a_token_once(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    response = await client.post("/api/v1/players/register", json={"display_name": "DoomSlayer"})

    assert response.status_code == 201
    body = response.json()
    assert body["display_name"] == "DoomSlayer"
    assert len(body["token"]) >= 32

    async with session_factory() as session:
        stored = await SqlPlayerRepository(session).get_by_token_sha256(hash_token(body["token"]))

    assert stored is not None
    assert stored.display_name == "DoomSlayer"


async def test_plaintext_token_is_never_stored(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    response = await client.post("/api/v1/players/register", json={"display_name": "IronFan"})
    token = response.json()["token"]

    async with session_factory() as session:
        repo = SqlPlayerRepository(session)
        assert await repo.get_by_token_sha256(token) is None
        assert await repo.get_by_token_sha256(hash_token(token)) is not None


async def test_me_requires_a_bearer_token(client: AsyncClient) -> None:
    assert (await client.get("/api/v1/players/me")).status_code == 401


async def test_me_rejects_an_unknown_token(client: AsyncClient) -> None:
    response = await client.get(
        "/api/v1/players/me", headers={"Authorization": "Bearer nope-not-a-real-token"}
    )

    assert response.status_code == 401


async def test_me_returns_the_authenticated_player(client: AsyncClient) -> None:
    registered = await client.post("/api/v1/players/register", json={"display_name": "CapFan"})
    token = registered.json()["token"]

    response = await client.get("/api/v1/players/me", headers={"Authorization": f"Bearer {token}"})

    assert response.status_code == 200
    body = response.json()
    assert body["display_name"] == "CapFan"
    assert body["is_banned"] is False
    assert body["player_id"] == registered.json()["player_id"]


async def test_me_rejects_a_banned_player(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    registered = await client.post("/api/v1/players/register", json={"display_name": "Cheater"})
    body = registered.json()

    async with session_factory() as session:
        repo = SqlPlayerRepository(session)
        player = await repo.get_by_token_sha256(hash_token(body["token"]))
        assert player is not None
        player.is_banned = True
        await session.commit()

    response = await client.get(
        "/api/v1/players/me", headers={"Authorization": f"Bearer {body['token']}"}
    )

    assert response.status_code == 403


async def test_register_rejects_a_bad_display_name(client: AsyncClient) -> None:
    response = await client.post(
        "/api/v1/players/register", json={"display_name": "<script>alert(1)</script>"}
    )

    assert response.status_code == 422


async def test_register_rejects_a_too_short_name(client: AsyncClient) -> None:
    response = await client.post("/api/v1/players/register", json={"display_name": "a"})

    assert response.status_code == 422
