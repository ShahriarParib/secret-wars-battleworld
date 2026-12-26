"""Server-seeded hero task games: open one, then verify and credit its replay.

The client receives a seed and a signed session token. At finish it sends only the
tick-indexed moves; the server rebuilds the game and derives completion itself.
"""

from __future__ import annotations

import secrets
from datetime import UTC, datetime
from typing import Annotated, Any, cast

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.api.deps import AppSettings, CurrentPlayer, get_progression_repo
from app.repositories.sql import SqlProgressionRepository
from app.security.signing import SessionTokenError, sign_session_token, verify_session_token
from app.services import progression as progression_service
from app.services import trial_task_game
from app.services.rules_loader import load_rules

router = APIRouter(prefix="/task-games", tags=["task games"])

ProgressionRepo = Annotated[SqlProgressionRepository, Depends(get_progression_repo)]
SEED_MAX = 0xFFFFFFFF
HTTP_422 = 422
TRIAL_RANKS = ("S", "A", "B", "C")


class StartRequest(BaseModel):
    hero_id: str = Field(min_length=1, max_length=64)
    task_id: str = Field(min_length=1, max_length=64)


class StartResponse(BaseModel):
    game_id: str
    seed: int
    session_token: str


class FinishRequest(BaseModel):
    session_token: str = Field(min_length=1, max_length=2048)
    replay: str = Field(min_length=1, max_length=20000)


class FinishResponse(BaseModel):
    completed: bool
    score: int
    rank: str
    revision: int
    profile: dict[str, Any]
    reward: dict[str, Any]


def _rules(settings: AppSettings) -> dict[str, Any]:
    rules, _digest = load_rules(settings.rules_path)
    return rules


def _task(rules: dict[str, Any], hero_id: str, task_id: str) -> dict[str, Any]:
    task = next(
        (
            entry
            for entry in rules["progression"]["tasks"]
            if entry["id"] == task_id and entry["hero_id"] == hero_id
        ),
        None,
    )
    if task is None:
        raise HTTPException(status_code=HTTP_422, detail=f"{hero_id} has no task {task_id}")
    return cast(dict[str, Any], task)


def _clears(rules: dict[str, Any], rank: str) -> bool:
    required = str(rules["progression"]["task_games"]["completion_rank"])
    return TRIAL_RANKS.index(rank) <= TRIAL_RANKS.index(required)


@router.post("/start", response_model=StartResponse, status_code=status.HTTP_201_CREATED)
async def start_task_game(
    payload: StartRequest,
    player: CurrentPlayer,
    repo: ProgressionRepo,
    settings: AppSettings,
) -> StartResponse:
    """Issue the seed for one task's dedicated game."""
    rules = _rules(settings)
    task = _task(rules, payload.hero_id, payload.task_id)
    row = await repo.get_or_create(player.id)
    if row.profile is not None:
        profile = progression_service.parse_progression(rules, row.profile)
        current = progression_service.task_round_for(rules, profile, payload.hero_id)
        if payload.task_id not in current["task_ids"]:
            raise HTTPException(
                status_code=HTTP_422, detail="That task is not in the hero's current round"
            )
        if payload.task_id in current["claimed"]:
            raise HTTPException(status_code=HTTP_422, detail="That task is already complete")

    seed = secrets.randbelow(SEED_MAX + 1)
    token = sign_session_token(
        secret=settings.match_signing_secret.get_secret_value(),
        # The token binds the exact hero task as well as the seed, so a replay cannot be
        # redirected to another task after the game has been opened.
        match_id=f"task-game:{payload.hero_id}:{payload.task_id}",
        player_id=str(player.id),
        seed=seed,
        rules_version=str(rules["contract_version"]),
        issued_at=datetime.now(UTC),
        ttl_seconds=settings.match_session_ttl_seconds,
    )
    return StartResponse(game_id=str(task["game_id"]), seed=seed, session_token=token)


@router.post("/finish", response_model=FinishResponse)
async def finish_task_game(
    payload: FinishRequest,
    player: CurrentPlayer,
    repo: ProgressionRepo,
    settings: AppSettings,
) -> FinishResponse:
    """Replay the submitted moves and credit the task only when the game completes."""
    rules = _rules(settings)
    try:
        token = verify_session_token(
            payload.session_token,
            secret=settings.match_signing_secret.get_secret_value(),
            now=datetime.now(UTC),
            expected_rules_version=str(rules["contract_version"]),
        )
        replay = trial_task_game.decode_trial_task_replay(payload.replay)
        result = trial_task_game.run_trial_task_game(rules, replay)
    except (SessionTokenError, trial_task_game.TrialTaskGameError) as exc:
        raise HTTPException(status_code=HTTP_422, detail=str(exc)) from exc
    if (
        token.player_id != str(player.id)
        or token.seed != replay.seed
        or token.match_id != f"task-game:{replay.hero_id}:{replay.task_id}"
    ):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Task token mismatch")

    # The replay names the hero, task and game it was opened for; the signed seed binds it
    # to this session.
    hero_id = replay.hero_id
    task = _task(rules, hero_id, replay.task_id)
    if replay.game_id != str(task["game_id"]):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Task game mismatch")
    completed = _clears(rules, result.rank)

    row = await repo.get_or_create(player.id)
    revision = 0 if row.profile is None else int(row.profile_revision)
    profile = (
        progression_service.fresh_progression(rules)
        if row.profile is None
        else progression_service.parse_progression(rules, row.profile)
    )
    reward = {"coins": 0, "points": 0, "completed_tasks": [], "round_cleared": False}
    if completed:
        try:
            next_profile, reward = progression_service.apply_task_game(
                rules, profile, hero_id, str(task["id"])
            )
        except progression_service.ProgressionError as exc:
            raise HTTPException(status_code=HTTP_422, detail=str(exc)) from exc
        written = await repo.save_profile(
            player_id=player.id, expected_revision=revision, profile=next_profile
        )
        if written is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="The profile changed on another device. Read it again before finishing.",
            )
        revision = written
        profile = next_profile

    return FinishResponse(
        completed=completed,
        score=result.score,
        rank=result.rank,
        revision=revision,
        profile=profile,
        reward=reward,
    )


__all__ = ["router"]
