"""The player's progression profile: read it, level a hero up, buy from the store.

The profile is the server's copy of what the client computes in
``frontend/src/engine/progression.ts``. Nothing submitted here is trusted for its
arithmetic: a level-up, a tool and an upgrade are each re-derived from the contract's
price table, so a client can ask but never decide the cost.

Fights are not credited here at all: they are credited only by the real-time match
verifier, after it has replayed the submitted run.

Every write carries the revision the client read. A write that does not match the stored
revision is refused with 409 and the current profile is returned, so a second device
re-reads rather than overwriting progress it never saw.
"""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.api.deps import AppSettings, CurrentPlayer, get_progression_repo
from app.repositories.sql import SqlProgressionRepository
from app.services import progression as progression_service
from app.services.rules_loader import load_rules

router = APIRouter(prefix="/progression", tags=["progression"])

ProgressionRepo = Annotated[SqlProgressionRepository, Depends(get_progression_repo)]

HTTP_422 = 422


class HeroRecord(BaseModel):
    """One hero's persistent record."""

    hero_id: str = Field(min_length=1, max_length=64)
    level: int = Field(ge=1)
    points: int = Field(ge=0)
    wins: int = Field(ge=0)
    dodges: int = Field(ge=0)
    jumps: int = Field(ge=0)
    crouches: int = Field(ge=0)
    casts: int = Field(ge=0)
    upgrades: list[str] = Field(default_factory=list)
    attack_levels: dict[str, int] = Field(default_factory=dict)


class TaskRoundPayload(BaseModel):
    """The round of tasks currently dealt to one hero."""

    hero_id: str = Field(min_length=1, max_length=64)
    round: int = Field(ge=1)
    task_ids: list[str]
    progress: dict[str, int]
    claimed: list[str]


class ProfilePayload(BaseModel):
    """A progression profile, as stored and as returned."""

    coins: int = Field(ge=0)
    heroes: list[HeroRecord] = Field(min_length=1)
    task_rounds: dict[str, TaskRoundPayload] = Field(default_factory=dict)
    inventory: list[str] = Field(default_factory=list)


class ProfileResponse(BaseModel):
    """The stored profile and the revision a later write must quote."""

    revision: int = Field(ge=0)
    profile: ProfilePayload
    barons_defeated: list[str] = Field(default_factory=list)
    # Development-only override. The browser needs the same gate decision as the match
    # endpoints, otherwise a demo server can allow Doom while the map still shows it sealed.
    demo_unlock_all_domains: bool = False


class LevelUpRequest(BaseModel):
    """A request to spend coins on one hero's level."""

    hero_id: str = Field(min_length=1, max_length=64)
    revision: int = Field(ge=0)


class BuyToolRequest(BaseModel):
    """A request to spend coins on one consumable tool."""

    tool_id: str = Field(min_length=1, max_length=64)
    revision: int = Field(ge=0)


class BuyUpgradeRequest(BaseModel):
    """A request to spend coins on one permanent upgrade for one hero."""

    hero_id: str = Field(min_length=1, max_length=64)
    upgrade_id: str = Field(min_length=1, max_length=64)
    revision: int = Field(ge=0)


class BuyAttackLevelRequest(BaseModel):
    """A request to spend coins on one level of one hero attack."""

    hero_id: str = Field(min_length=1, max_length=64)
    slot: str = Field(pattern="^(basic|skill|ult)$")
    revision: int = Field(ge=0)


def _rules(settings: AppSettings) -> dict[str, Any]:
    rules, _digest = load_rules(settings.rules_path)
    return rules


def _invalid(detail: str) -> HTTPException:
    return HTTPException(status_code=HTTP_422, detail=detail)


async def _current(
    repo: SqlProgressionRepository, player_id: Any, rules: dict[str, Any]
) -> tuple[int, dict[str, Any]]:
    """The stored profile and its revision, repairing a row the contract rejects."""
    row = await repo.get_or_create(player_id)
    if row.profile is None:
        return 0, progression_service.fresh_progression(rules)
    try:
        return int(row.profile_revision), progression_service.parse_progression(rules, row.profile)
    except progression_service.ProgressionError:
        # A row that no longer satisfies the contract — a hero removed, a max level
        # lowered — must not brick the account. Persist the repair so reads, purchases and
        # verified fights all observe the same valid profile from then on.
        fresh = progression_service.fresh_progression(rules)
        written = await repo.save_profile(
            player_id=player_id,
            expected_revision=int(row.profile_revision),
            profile=fresh,
        )
        if written is not None:
            return written, fresh
        # Another device repaired or replaced the row concurrently. Read its value rather
        # than overwriting it; a row that is still invalid is refused for this request.
        row = await repo.reload(player_id)
        if row.profile is None:
            return 0, progression_service.fresh_progression(rules)
        try:
            return int(row.profile_revision), progression_service.parse_progression(
                rules, row.profile
            )
        except progression_service.ProgressionError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="The profile changed on another device. Read it again before writing.",
            ) from exc


async def _write(
    repo: SqlProgressionRepository,
    player_id: Any,
    stored_revision: int,
    quoted_revision: int,
    profile: dict[str, Any],
) -> int:
    """Persist a new profile, refusing a write from a device that has not seen the latest.

    ``quoted_revision`` is what the client read. When it does not match what is stored,
    another device has written since, and applying this write would silently discard that
    device's progress — so the request is refused and the client re-reads.
    """
    if quoted_revision != stored_revision:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="The profile changed on another device. Read it again before writing.",
        )
    written = await repo.save_profile(
        player_id=player_id, expected_revision=stored_revision, profile=profile
    )
    if written is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="The profile changed on another device. Read it again before writing.",
        )
    return written


def _response(
    row: Any, revision: int, profile: dict[str, Any], settings: AppSettings
) -> ProfileResponse:
    defeated = row.barons_defeated or {}
    ids = defeated.get("ids", []) if isinstance(defeated, dict) else []
    return ProfileResponse(
        revision=revision,
        profile=ProfilePayload(**profile),
        barons_defeated=[str(item) for item in ids],
        demo_unlock_all_domains=settings.demo_unlock_all_domains,
    )


@router.get("", response_model=ProfileResponse)
async def read_profile(
    player: CurrentPlayer,
    repo: ProgressionRepo,
    settings: AppSettings,
) -> ProfileResponse:
    """Return the player's profile, creating a fresh one on first use."""
    row = await repo.get_or_create(player.id)
    revision, profile = await _current(repo, player.id, _rules(settings))
    return _response(row, revision, profile, settings)


@router.post("/level-up", response_model=ProfileResponse)
async def level_up(
    payload: LevelUpRequest,
    player: CurrentPlayer,
    repo: ProgressionRepo,
    settings: AppSettings,
) -> ProfileResponse:
    """Spend coins to raise one hero a level, at the contract's price."""
    rules = _rules(settings)
    row = await repo.get_or_create(player.id)
    revision, profile = await _current(repo, player.id, rules)
    try:
        next_profile = progression_service.level_up(rules, profile, payload.hero_id)
    except progression_service.ProgressionError as exc:
        raise _invalid(str(exc)) from exc

    written = await _write(repo, player.id, revision, payload.revision, next_profile)
    return _response(row, written, next_profile, settings)


@router.post("/buy-tool", response_model=ProfileResponse)
async def buy_tool(
    payload: BuyToolRequest,
    player: CurrentPlayer,
    repo: ProgressionRepo,
    settings: AppSettings,
) -> ProfileResponse:
    """Spend coins on one consumable tool, at the contract's price."""
    rules = _rules(settings)
    row = await repo.get_or_create(player.id)
    revision, profile = await _current(repo, player.id, rules)
    try:
        next_profile = progression_service.buy_tool(rules, profile, payload.tool_id)
    except progression_service.ProgressionError as exc:
        raise _invalid(str(exc)) from exc

    written = await _write(repo, player.id, revision, payload.revision, next_profile)
    return _response(row, written, next_profile, settings)


@router.post("/buy-upgrade", response_model=ProfileResponse)
async def buy_upgrade(
    payload: BuyUpgradeRequest,
    player: CurrentPlayer,
    repo: ProgressionRepo,
    settings: AppSettings,
) -> ProfileResponse:
    """Spend coins on one permanent upgrade for one hero, at the contract's price."""
    rules = _rules(settings)
    row = await repo.get_or_create(player.id)
    revision, profile = await _current(repo, player.id, rules)
    try:
        next_profile = progression_service.buy_upgrade(
            rules, profile, payload.hero_id, payload.upgrade_id
        )
    except progression_service.ProgressionError as exc:
        raise _invalid(str(exc)) from exc

    written = await _write(repo, player.id, revision, payload.revision, next_profile)
    return _response(row, written, next_profile, settings)


@router.post("/buy-attack-level", response_model=ProfileResponse)
async def buy_attack_level(
    payload: BuyAttackLevelRequest,
    player: CurrentPlayer,
    repo: ProgressionRepo,
    settings: AppSettings,
) -> ProfileResponse:
    """Spend coins on exactly one attack level, at the contract's price."""
    rules = _rules(settings)
    row = await repo.get_or_create(player.id)
    revision, profile = await _current(repo, player.id, rules)
    try:
        next_profile = progression_service.buy_attack_level(
            rules, profile, payload.hero_id, payload.slot
        )
    except progression_service.ProgressionError as exc:
        raise _invalid(str(exc)) from exc

    written = await _write(repo, player.id, revision, payload.revision, next_profile)
    return _response(row, written, next_profile, settings)


__all__ = ["router"]
