"""Server-side progression: contract arithmetic, the API, and cross-device writes."""

from __future__ import annotations

import copy
import uuid
from typing import cast

import pytest
from app.services import progression as service
from app.services.rules_loader import load_rules
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

RULES, _DIGEST = load_rules("contracts/game_rules.v1.json")


async def _register(client: AsyncClient, name: str) -> dict[str, str]:
    response = await client.post("/api/v1/players/register", json={"display_name": name})
    assert response.status_code == 201
    return cast(dict[str, str], response.json())


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _player_id(player: dict[str, str]) -> uuid.UUID:
    return uuid.UUID(player["player_id"])


# --- Contract arithmetic ----------------------------------------------------


def test_fresh_profile_starts_every_hero_at_level_one() -> None:
    profile = service.fresh_progression(RULES)

    assert profile["coins"] == RULES["progression"]["starting_coins"]
    assert [hero["hero_id"] for hero in profile["heroes"]] == [
        hero["id"] for hero in RULES["heroes"]
    ]
    assert all(hero["level"] == 1 for hero in profile["heroes"])
    assert profile["task_progress"] == {}
    assert profile["tasks_claimed"] == []


def test_level_up_costs_come_from_the_contract() -> None:
    costs = RULES["progression"]["level_up_cost"]

    assert service.level_up_cost(RULES, 1) == costs[0]
    assert service.level_up_cost(RULES, len(costs)) == costs[-1]
    assert service.level_up_cost(RULES, RULES["progression"]["max_level"]) is None


def test_level_up_spends_coins_and_raises_one_hero() -> None:
    profile = service.fresh_progression(RULES)
    cost = RULES["progression"]["level_up_cost"][0]
    profile["coins"] = cost + 7

    next_profile = service.level_up(RULES, profile, "iron_man_mk85")

    assert next_profile["coins"] == 7
    iron = next(h for h in next_profile["heroes"] if h["hero_id"] == "iron_man_mk85")
    others = [h for h in next_profile["heroes"] if h["hero_id"] != "iron_man_mk85"]
    assert iron["level"] == 2
    assert all(hero["level"] == 1 for hero in others)


@pytest.mark.parametrize("coins", [0, 399])
def test_level_up_refuses_a_profile_that_cannot_pay(coins: int) -> None:
    profile = service.fresh_progression(RULES)
    profile["coins"] = coins

    with pytest.raises(service.ProgressionError):
        service.level_up(RULES, profile, "iron_man_mk85")


def test_level_up_refuses_an_unknown_hero() -> None:
    profile = service.fresh_progression(RULES)
    profile["coins"] = 10_000

    with pytest.raises(service.ProgressionError):
        service.level_up(RULES, profile, "not_a_hero")


def test_a_won_fight_pays_the_contract_reward() -> None:
    profile = service.fresh_progression(RULES)
    rewards = RULES["progression"]["rewards"]

    next_profile, reward = service.apply_fight(
        RULES,
        profile,
        {
            "hero_id": "iron_man_mk85",
            "status": "won",
            "score": 12_400,
            "dodges": 2,
            "guards": 3,
            "casts": 24,
        },
    )

    # The win also completes Iron Man's "First Blood" task, which pays once on top.
    first_blood = next(t for t in RULES["progression"]["tasks"] if t["id"] == "iron_first_blood")
    assert reward["completed_tasks"] == ["iron_first_blood"]
    assert reward["coins"] == (
        rewards["coins_per_win"]
        + rewards["coins_per_1000_score"] * 12
        + first_blood["reward_coins"]
    )
    assert reward["points"] == (
        rewards["points_per_win"]
        + rewards["points_per_dodge"] * 2
        + rewards["points_per_guard"] * 3
        + first_blood["reward_points"]
    )
    assert next_profile["coins"] == reward["coins"]
    iron = next(h for h in next_profile["heroes"] if h["hero_id"] == "iron_man_mk85")
    assert iron["wins"] == 1
    assert iron["casts"] == 24
    assert iron["points"] == reward["points"]


def test_a_lost_fight_pays_nothing_but_still_counts_defence() -> None:
    profile = service.fresh_progression(RULES)

    next_profile, reward = service.apply_fight(
        RULES,
        profile,
        {
            "hero_id": "iron_man_mk85",
            "status": "lost",
            "score": 0,
            "dodges": 4,
            "guards": 1,
            "casts": 6,
        },
    )

    assert reward == {"coins": 0, "points": 0, "completed_tasks": []}
    iron = next(h for h in next_profile["heroes"] if h["hero_id"] == "iron_man_mk85")
    assert iron["wins"] == 0
    assert iron["dodges"] == 4
    # The dodge task still advanced, because a dodge happened.
    assert next_profile["task_progress"]["iron_dodger"] == 4


def test_a_task_pays_once_on_the_fight_that_completes_it() -> None:
    profile = service.fresh_progression(RULES)
    task = next(t for t in RULES["progression"]["tasks"] if t["id"] == "iron_first_blood")
    summary = {
        "hero_id": "iron_man_mk85",
        "status": "won",
        "score": 1000,
        "dodges": 0,
        "guards": 0,
        "casts": 1,
    }

    first, first_reward = service.apply_fight(RULES, profile, summary)
    assert first_reward["completed_tasks"] == ["iron_first_blood"]
    assert first_reward["coins"] >= task["reward_coins"]
    assert "iron_first_blood" in first["tasks_claimed"]

    _second, second_reward = service.apply_fight(RULES, first, summary)
    assert second_reward["completed_tasks"] == []
    assert second_reward["coins"] == first_reward["coins"] - task["reward_coins"]


def test_parse_progression_rejects_what_the_contract_does_not_allow() -> None:
    profile = service.fresh_progression(RULES)

    too_high = copy.deepcopy(profile)
    too_high["heroes"][0]["level"] = RULES["progression"]["max_level"] + 1
    with pytest.raises(service.ProgressionError):
        service.parse_progression(RULES, too_high)

    unknown_hero = copy.deepcopy(profile)
    unknown_hero["heroes"][0]["hero_id"] = "not_a_hero"
    with pytest.raises(service.ProgressionError):
        service.parse_progression(RULES, unknown_hero)

    unknown_task = copy.deepcopy(profile)
    unknown_task["tasks_claimed"] = ["not_a_task"]
    with pytest.raises(service.ProgressionError):
        service.parse_progression(RULES, unknown_task)

    negative = copy.deepcopy(profile)
    negative["coins"] = -1
    with pytest.raises(service.ProgressionError):
        service.parse_progression(RULES, negative)

    missing_hero = copy.deepcopy(profile)
    missing_hero["heroes"] = missing_hero["heroes"][1:]
    with pytest.raises(service.ProgressionError):
        service.parse_progression(RULES, missing_hero)


def test_parse_progression_round_trips_a_stored_profile() -> None:
    profile = service.fresh_progression(RULES)
    profile["coins"] = 1234
    profile["task_progress"]["iron_dodger"] = 4

    assert service.parse_progression(RULES, profile) == profile


# --- The API ----------------------------------------------------------------


async def _seed_profile(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    name: str,
    *,
    coins: int,
    revision: int = 0,
) -> dict[str, str]:
    """Register a player and store a valid profile without using a public credit route."""
    from app.repositories.sql import SqlProgressionRepository

    player = await _register(client, name)
    profile = service.fresh_progression(RULES)
    profile["coins"] = coins
    async with session_factory() as session:
        row = await SqlProgressionRepository(session).get_or_create(_player_id(player))
        row.profile = profile
        row.profile_revision = revision
        await session.commit()
    return player


async def test_read_requires_a_bearer_token(client: AsyncClient) -> None:
    assert (await client.get("/api/v1/progression")).status_code == 401


async def test_first_read_returns_a_fresh_profile_at_revision_zero(client: AsyncClient) -> None:
    player = await _register(client, "FreshPlayer")

    response = await client.get("/api/v1/progression", headers=_auth(player["token"]))

    assert response.status_code == 200
    body = response.json()
    assert body["revision"] == 0
    assert body["profile"]["coins"] == RULES["progression"]["starting_coins"]
    assert len(body["profile"]["heroes"]) == len(RULES["heroes"])
    assert body["barons_defeated"] == []


async def test_level_up_through_the_api(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    cost = RULES["progression"]["level_up_cost"][0]
    player = await _seed_profile(client, session_factory, "LevelPlayer", coins=cost + 7)

    response = await client.post(
        "/api/v1/progression/level-up",
        json={"hero_id": "iron_man_mk85", "revision": 0},
        headers=_auth(player["token"]),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["revision"] == 1
    assert body["profile"]["coins"] == 7
    iron = next(h for h in body["profile"]["heroes"] if h["hero_id"] == "iron_man_mk85")
    assert iron["level"] == 2


async def test_level_up_refused_without_the_coins(client: AsyncClient) -> None:
    player = await _register(client, "BrokePlayer")

    response = await client.post(
        "/api/v1/progression/level-up",
        json={"hero_id": "iron_man_mk85", "revision": 0},
        headers=_auth(player["token"]),
    )

    assert response.status_code == 422


async def test_a_stale_revision_is_refused_rather_than_overwriting(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """Two devices that both read revision 0 cannot both write."""
    costs = RULES["progression"]["level_up_cost"]
    player = await _seed_profile(client, session_factory, "TwoDevices", coins=costs[0] + costs[1])
    request = {"hero_id": "iron_man_mk85", "revision": 0}

    first = await client.post(
        "/api/v1/progression/level-up", json=request, headers=_auth(player["token"])
    )
    assert first.status_code == 200

    stale = await client.post(
        "/api/v1/progression/level-up", json=request, headers=_auth(player["token"])
    )
    assert stale.status_code == 409

    stored = (await client.get("/api/v1/progression", headers=_auth(player["token"]))).json()
    assert stored["profile"] == first.json()["profile"]
    assert stored["revision"] == first.json()["revision"]


async def test_a_second_device_sees_the_same_profile(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    from app.repositories.sql import SqlProgressionRepository

    player = await _register(client, "CrossDevice")
    profile = service.fresh_progression(RULES)
    thor = next(h for h in profile["heroes"] if h["hero_id"] == "thor_stormbreaker")
    thor["wins"] = 1
    thor["casts"] = 25
    profile["tasks_claimed"] = ["thor_volley"]
    async with session_factory() as session:
        row = await SqlProgressionRepository(session).get_or_create(_player_id(player))
        row.profile = profile
        row.profile_revision = 3
        await session.commit()

    # A second login with the same token is a second device.
    response = await client.get("/api/v1/progression", headers=_auth(player["token"]))

    body = response.json()
    stored_thor = next(h for h in body["profile"]["heroes"] if h["hero_id"] == "thor_stormbreaker")
    assert body["revision"] == 3
    assert stored_thor["wins"] == 1
    assert stored_thor["casts"] == 25
    assert "thor_volley" in body["profile"]["tasks_claimed"]


async def test_level_up_for_an_unknown_hero_is_rejected(client: AsyncClient) -> None:
    player = await _register(client, "BadHero")

    response = await client.post(
        "/api/v1/progression/level-up",
        json={"hero_id": "not_a_hero", "revision": 0},
        headers=_auth(player["token"]),
    )

    assert response.status_code == 422


async def test_there_is_no_unverified_fight_credit_route(client: AsyncClient) -> None:
    """Only the replay verifier may credit a fight."""
    player = await _register(client, "NoFreeCoins")

    response = await client.post(
        "/api/v1/progression/fight",
        json={
            "hero_id": "iron_man_mk85",
            "status": "won",
            "score": 10_000_000,
            "dodges": 0,
            "guards": 0,
            "casts": 0,
            "revision": 0,
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 404


async def test_a_banned_player_cannot_sync(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    from app.repositories.sql import SqlPlayerRepository
    from app.services.tokens import hash_token

    player = await _register(client, "Banned")
    async with session_factory() as session:
        repo = SqlPlayerRepository(session)
        row = await repo.get_by_token_sha256(hash_token(player["token"]))
        assert row is not None
        row.is_banned = True
        await session.commit()

    assert (
        await client.get("/api/v1/progression", headers=_auth(player["token"]))
    ).status_code == 403


async def test_a_stored_profile_the_contract_no_longer_allows_is_reset(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """A row written against an older contract must not brick the account."""
    from app.repositories.sql import SqlProgressionRepository

    player = await _register(client, "StaleRow")
    async with session_factory() as session:
        repo = SqlProgressionRepository(session)
        row = await repo.get_or_create(_player_id(player))
        row.profile = {"coins": 5, "heroes": [], "task_progress": {}, "tasks_claimed": []}
        await session.commit()

    response = await client.get("/api/v1/progression", headers=_auth(player["token"]))

    assert response.status_code == 200
    assert response.json()["revision"] == 1
    assert len(response.json()["profile"]["heroes"]) == len(RULES["heroes"])

    async with session_factory() as session:
        stored = await SqlProgressionRepository(session).get_or_create(_player_id(player))
        assert (
            service.parse_progression(RULES, stored.profile)["coins"]
            == RULES["progression"]["starting_coins"]
        )
