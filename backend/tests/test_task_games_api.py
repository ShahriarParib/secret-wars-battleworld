"""Authoritative hero task-game lifecycle: seed, replay, credit, and reject tampering."""

from __future__ import annotations

from pathlib import Path
from typing import Any, cast

from app.services import trial_task_game as game
from app.services.rules_loader import load_rules
from httpx import AsyncClient

RULES, _DIGEST = load_rules(
    str(Path(__file__).resolve().parents[2] / "contracts/game_rules.v1.json")
)
HERO = "iron_man_mk85"
TASK = "first_blood"
GAME = "arc_calibration"


async def _register(client: AsyncClient, name: str) -> dict[str, str]:
    response = await client.post("/api/v1/players/register", json={"display_name": name})
    assert response.status_code == 201, response.text
    return cast(dict[str, str], response.json())


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _start(client: AsyncClient, token: str, task_id: str = TASK) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/task-games/start",
        json={"hero_id": HERO, "task_id": task_id},
        headers=_auth(token),
    )
    assert response.status_code == 201, response.text
    return cast(dict[str, Any], response.json())


def _replay(seed: int, game_id: str = GAME, presses: tuple[int, ...] = ()) -> str:
    return game.encode_trial_task_replay(
        game.TrialTaskReplay(
            contract_version=str(RULES["contract_version"]),
            game_id=game_id,
            task_id=TASK,
            hero_id=HERO,
            seed=seed,
            ticks=3600,
            presses=presses,
        )
    )


def _winning_replay(seed: int) -> str:
    state = game._create(RULES, GAME, seed)
    tick_ms = 1000 / int(RULES["game"]["tick_rate_hz"])
    presses: list[int] = []
    for tick in range(3600):
        if state["phase"] == "finished":
            break
        stepped = game._step(state, tick_ms)
        pressed = game._press(stepped)
        if int(pressed["score"]) > int(stepped["score"]):
            presses.append(tick)
            state = pressed
        else:
            state = stepped
    return _replay(seed, presses=tuple(presses))


async def test_a_completed_game_pays_the_task_and_updates_the_profile(client: AsyncClient) -> None:
    player = await _register(client, "TaskWinner")
    started = await _start(client, player["token"])

    response = await client.post(
        "/api/v1/task-games/finish",
        json={
            "session_token": started["session_token"],
            "replay": _winning_replay(int(started["seed"])),
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["completed"] is True
    assert body["rank"] in ("S", "A", "B")
    assert body["reward"]["completed_tasks"] == [TASK]
    assert TASK in body["profile"]["task_rounds"][HERO]["claimed"]
    assert body["revision"] == 1


async def test_a_replay_cannot_be_redirected_to_another_task(client: AsyncClient) -> None:
    player = await _register(client, "TaskSpoofer")
    started = await _start(client, player["token"])
    replay = _winning_replay(int(started["seed"])).replace(TASK, "untouchable", 1)

    response = await client.post(
        "/api/v1/task-games/finish",
        json={"session_token": started["session_token"], "replay": replay},
        headers=_auth(player["token"]),
    )

    assert response.status_code == 401
    assert response.json()["detail"] == "Task token mismatch"


async def test_a_replay_cannot_be_redirected_to_another_game(client: AsyncClient) -> None:
    player = await _register(client, "GameSpoofer")
    started = await _start(client, player["token"])
    replay = _winning_replay(int(started["seed"])).replace(GAME, "sanctum_sigil_trace", 1)

    response = await client.post(
        "/api/v1/task-games/finish",
        json={"session_token": started["session_token"], "replay": replay},
        headers=_auth(player["token"]),
    )

    assert response.status_code == 401
    assert response.json()["detail"] == "Task game mismatch"


async def test_a_failed_game_does_not_pay(client: AsyncClient) -> None:
    player = await _register(client, "TaskLoser")
    started = await _start(client, player["token"])

    response = await client.post(
        "/api/v1/task-games/finish",
        json={"session_token": started["session_token"], "replay": _replay(int(started["seed"]))},
        headers=_auth(player["token"]),
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["completed"] is False
    assert body["rank"] == "C"
    assert body["reward"]["coins"] == 0
    assert body["revision"] == 0


async def test_an_already_completed_task_cannot_be_played_again(client: AsyncClient) -> None:
    player = await _register(client, "TaskRepeater")
    started = await _start(client, player["token"])
    response = await client.post(
        "/api/v1/task-games/finish",
        json={
            "session_token": started["session_token"],
            "replay": _winning_replay(int(started["seed"])),
        },
        headers=_auth(player["token"]),
    )
    assert response.status_code == 200, response.text

    response = await client.post(
        "/api/v1/task-games/start",
        json={"hero_id": HERO, "task_id": TASK},
        headers=_auth(player["token"]),
    )

    assert response.status_code == 422
    assert response.json()["detail"] == "That task is already complete"


async def test_another_player_cannot_finish_a_task_game(client: AsyncClient) -> None:
    owner = await _register(client, "TaskOwner")
    intruder = await _register(client, "TaskIntruder")
    started = await _start(client, owner["token"])

    response = await client.post(
        "/api/v1/task-games/finish",
        json={
            "session_token": started["session_token"],
            "replay": _winning_replay(int(started["seed"])),
        },
        headers=_auth(intruder["token"]),
    )

    assert response.status_code == 401
