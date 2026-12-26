"""Server-side progression: contract arithmetic, the API, and cross-device writes."""

from __future__ import annotations

import copy
import uuid
from typing import cast

import pytest
from app.services import progression as service
from app.services.rules_loader import load_rules
from fastapi import FastAPI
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
    assert profile["task_rounds"] == {}
    assert profile["inventory"] == []
    assert all(hero["upgrades"] == [] for hero in profile["heroes"])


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
            "jumps": 1,
            "crouches": 1,
            "casts": 24,
        },
    )

    # A win pays the contract's reward plus whatever tasks the round's hand completed.
    completed = [
        next(t for t in RULES["progression"]["tasks"] if t["id"] == task_id)
        for task_id in reward["completed_tasks"]
    ]
    assert reward["coins"] == (
        rewards["coins_per_win"]
        + rewards["coins_per_1000_score"] * 12
        + sum(int(task["reward_coins"]) for task in completed)
    )
    assert reward["points"] == (
        rewards["points_per_win"]
        + rewards["points_per_dodge"] * 2
        + sum(int(task["reward_points"]) for task in completed)
    )
    assert next_profile["coins"] == reward["coins"]
    iron = next(h for h in next_profile["heroes"] if h["hero_id"] == "iron_man_mk85")
    assert iron["wins"] == 1
    assert iron["casts"] == 24
    assert iron["jumps"] == 1
    assert iron["crouches"] == 1
    assert iron["points"] == reward["points"]


def test_a_lost_fight_pays_nothing_and_never_advances_a_task() -> None:
    profile = service.fresh_progression(RULES)

    next_profile, reward = service.apply_fight(
        RULES,
        profile,
        {
            "hero_id": "iron_man_mk85",
            "status": "lost",
            "score": 0,
            "dodges": 4,
            "jumps": 4,
            "crouches": 0,
            "casts": 6,
        },
    )

    assert reward["coins"] == 0
    assert reward["points"] == 0
    assert reward["completed_tasks"] == []
    assert reward["round_cleared"] is False
    iron = next(h for h in next_profile["heroes"] if h["hero_id"] == "iron_man_mk85")
    assert iron["wins"] == 0
    assert iron["dodges"] == 4
    assert next_profile["task_rounds"] == {}


def test_a_task_pays_once_when_its_dedicated_game_completes() -> None:
    profile = service.fresh_progression(RULES)
    task = next(t for t in RULES["progression"]["tasks"] if t["id"] == "first_blood")
    dealt = service.task_round_for(RULES, profile, "iron_man_mk85")
    assert task["id"] in dealt["task_ids"]

    first, first_reward = service.apply_task_game(RULES, profile, "iron_man_mk85", task["id"])
    assert first_reward["completed_tasks"] == ["first_blood"]
    assert first_reward["coins"] == int(task["reward_coins"])
    assert "first_blood" in first["task_rounds"]["iron_man_mk85"]["claimed"]

    with pytest.raises(service.ProgressionError):
        service.apply_task_game(RULES, first, "iron_man_mk85", task["id"])


def test_completing_every_task_game_clears_the_round_and_deals_the_next() -> None:
    profile = service.fresh_progression(RULES)
    hero_id = "iron_man_mk85"
    dealt = service.task_round_for(RULES, profile, hero_id)
    rounds_rules = RULES["progression"]["task_rounds"]
    rewards = []
    next_profile = profile
    for task_id in dealt["task_ids"]:
        next_profile, reward = service.apply_task_game(RULES, next_profile, hero_id, task_id)
        rewards.append(reward)

    assert rewards[-1]["round_cleared"] is True
    completed = [task_id for reward in rewards for task_id in reward["completed_tasks"]]
    assert completed == dealt["task_ids"]
    task_coins = sum(
        int(task["reward_coins"])
        for task in RULES["progression"]["tasks"]
        if task["id"] in dealt["task_ids"]
    )
    task_points = sum(
        int(task["reward_points"])
        for task in RULES["progression"]["tasks"]
        if task["id"] in dealt["task_ids"]
    )
    assert sum(int(reward["coins"]) for reward in rewards) == (
        int(rounds_rules["round_clear_bonus_coins"]) + task_coins
    )
    assert sum(int(reward["points"]) for reward in rewards) == (
        int(rounds_rules["round_clear_bonus_points"]) + task_points
    )
    following = next_profile["task_rounds"][hero_id]
    assert following["round"] == int(dealt["round"]) + 1
    assert following["progress"] == {}
    assert following["claimed"] == []


def test_two_heroes_are_dealt_different_hands() -> None:
    profile = service.fresh_progression(RULES)
    hands = {
        hero["id"]: service.task_round_for(RULES, profile, hero["id"])["task_ids"]
        for hero in RULES["heroes"]
    }
    assert len({tuple(hand) for hand in hands.values()}) == len(hands)


def test_buying_a_tool_spends_coins_and_fills_the_inventory() -> None:
    profile = service.fresh_progression(RULES)
    tool = RULES["progression"]["store"]["tools"][0]
    profile["coins"] = int(tool["price"]) + 5

    next_profile = service.buy_tool(RULES, profile, tool["id"])

    assert next_profile["coins"] == 5
    assert next_profile["inventory"] == [tool["id"]]
    assert service.tools_for_fight(RULES, next_profile) == [tool["id"]]


def test_buying_an_upgrade_belongs_to_one_hero_and_cannot_be_bought_twice() -> None:
    profile = service.fresh_progression(RULES)
    upgrade = RULES["progression"]["store"]["upgrades"][0]
    profile["coins"] = int(upgrade["price"]) * 2

    once = service.buy_upgrade(RULES, profile, "iron_man_mk85", upgrade["id"])
    iron = next(h for h in once["heroes"] if h["hero_id"] == "iron_man_mk85")
    cap = next(h for h in once["heroes"] if h["hero_id"] == "captain_america")
    assert iron["upgrades"] == [upgrade["id"]]
    assert cap["upgrades"] == []

    with pytest.raises(service.ProgressionError):
        service.buy_upgrade(RULES, once, "iron_man_mk85", upgrade["id"])


def test_attack_levels_start_at_one_and_buying_one_raises_exactly_one_attack() -> None:
    profile = service.fresh_progression(RULES)
    profile["coins"] = 1_000
    ability = RULES["heroes"][0]["kit"]["basic"]

    bought = service.buy_attack_level(RULES, profile, "iron_man_mk85", "basic")

    iron = next(hero for hero in bought["heroes"] if hero["hero_id"] == "iron_man_mk85")
    cap = next(hero for hero in bought["heroes"] if hero["hero_id"] == "captain_america")
    assert iron["attack_levels"] == {"basic": 2, "skill": 1, "ult": 1}
    assert cap["attack_levels"] == {"basic": 1, "skill": 1, "ult": 1}
    assert bought["coins"] == 1_000 - int(ability["level_costs"][0])


def test_attack_level_refuses_insufficient_coins_unknown_slots_and_max_level() -> None:
    profile = service.fresh_progression(RULES)
    profile["coins"] = 99
    with pytest.raises(service.ProgressionError):
        service.buy_attack_level(RULES, profile, "iron_man_mk85", "basic")
    with pytest.raises(service.ProgressionError):
        service.buy_attack_level(RULES, profile, "iron_man_mk85", "ultimate")

    rich = service.fresh_progression(RULES)
    rich["coins"] = 10_000
    max_level = RULES["heroes"][0]["kit"]["basic"]["max_level"]
    iron = next(hero for hero in rich["heroes"] if hero["hero_id"] == "iron_man_mk85")
    iron["attack_levels"]["basic"] = max_level
    with pytest.raises(service.ProgressionError):
        service.buy_attack_level(RULES, rich, "iron_man_mk85", "basic")


def test_an_older_profile_migrates_missing_attack_levels_without_losing_progress() -> None:
    profile = service.fresh_progression(RULES)
    profile["coins"] = 777
    profile["inventory"] = ["emp_charge"]
    iron = next(hero for hero in profile["heroes"] if hero["hero_id"] == "iron_man_mk85")
    iron.pop("attack_levels")

    parsed = service.parse_progression(RULES, profile)

    migrated = next(hero for hero in parsed["heroes"] if hero["hero_id"] == "iron_man_mk85")
    assert migrated["attack_levels"] == {"basic": 1, "skill": 1, "ult": 1}
    assert parsed["coins"] == 777
    assert parsed["inventory"] == ["emp_charge"]


def test_a_fight_spends_the_tools_it_carried() -> None:
    profile = service.fresh_progression(RULES)
    profile["inventory"] = ["nano_repair_kit", "emp_charge"]

    next_profile, _reward = service.apply_fight(
        RULES,
        profile,
        {
            "hero_id": "iron_man_mk85",
            "status": "won",
            "score": 0,
            "dodges": 0,
            "jumps": 0,
            "crouches": 0,
            "casts": 0,
            "tools_carried": ["emp_charge"],
        },
    )

    assert next_profile["inventory"] == ["nano_repair_kit"]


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
    unknown_task["task_rounds"] = {
        "iron_man_mk85": {
            "hero_id": "iron_man_mk85",
            "round": 1,
            "task_ids": ["not_a_task"],
            "progress": {},
            "claimed": [],
        }
    }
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
    profile["inventory"] = ["emp_charge"]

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
    assert body["demo_unlock_all_domains"] is False


async def test_read_reports_the_development_gate_without_opening_it_by_default(
    client: AsyncClient, app: FastAPI
) -> None:
    player = await _register(client, "GatePlayer")
    app.state.settings = app.state.settings.model_copy(update={"demo_unlock_all_domains": True})

    response = await client.get("/api/v1/progression", headers=_auth(player["token"]))

    assert response.status_code == 200
    assert response.json()["demo_unlock_all_domains"] is True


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


async def test_attack_level_purchase_is_revision_guarded_and_persisted(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    cost = int(RULES["heroes"][0]["kit"]["basic"]["level_costs"][0])
    # Enough for two purchases: the second request must be refused for its stale revision,
    # not for an empty purse.
    player = await _seed_profile(client, session_factory, "AttackLevel", coins=cost * 4 + 9)
    request = {"hero_id": "iron_man_mk85", "slot": "basic", "revision": 0}

    first = await client.post(
        "/api/v1/progression/buy-attack-level", json=request, headers=_auth(player["token"])
    )
    stale = await client.post(
        "/api/v1/progression/buy-attack-level", json=request, headers=_auth(player["token"])
    )
    read = await client.get("/api/v1/progression", headers=_auth(player["token"]))

    assert first.status_code == 200, first.text
    assert stale.status_code == 409, stale.text
    assert read.status_code == 200
    assert read.json()["revision"] == 1
    assert read.json()["profile"]["coins"] == cost * 3 + 9
    iron = next(
        hero for hero in read.json()["profile"]["heroes"] if hero["hero_id"] == "iron_man_mk85"
    )
    assert iron["attack_levels"]["basic"] == 2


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
    profile["inventory"] = ["emp_charge"]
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
    assert body["profile"]["inventory"] == ["emp_charge"]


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
        row.profile = {"coins": 5, "heroes": [], "task_rounds": {}, "inventory": []}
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
