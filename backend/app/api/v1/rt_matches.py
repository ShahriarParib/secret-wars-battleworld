"""Real-time match lifecycle: open a run, then verify and credit its replay.

The turn-based flow in :mod:`app.api.v1.matches` and this one share the same two-step
shape — the server issues the seed at start, and the client submits a replay at finish —
but they speak different wire formats and run different engines, so they are separate
endpoints rather than one endpoint with a mode flag. A client cannot choose which one it
used: the prefix on the submitted replay decides, and an undecodable prefix is rejected.

What the server does at finish, in order: verify the signed session token, decode the
replay, re-run it through the real-time engine, recompute score, rank and turns, check the
claim and the timings, then — only for a run that verifies — close the match, publish it to
the leaderboard and credit the player's progression from the fight the server just
replayed. The reward the client shows is therefore the server's, not the client's.
"""

from __future__ import annotations

import gzip
import hashlib
import secrets
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Path, status
from pydantic import BaseModel, Field

from app.api.deps import (
    AppSettings,
    CurrentPlayer,
    FinishLimiter,
    LeaderboardStoreDep,
    SessionDep,
    StartLimiter,
    enforce_rate_limit,
    get_match_repo,
    get_progression_repo,
)
from app.cache.leaderboard import board_key
from app.models.db import Player
from app.observability.anticheat import record_verification
from app.repositories.sql import SqlMatchRepository, SqlProgressionRepository
from app.security.signing import sign_session_token
from app.services import progression as progression_service
from app.services import rt_anti_cheat, rt_engine
from app.services.rt_replay_codec import decode_rt_replay
from app.services.rules_loader import load_rules

router = APIRouter(prefix="/rt/matches", tags=["real-time matches"])

HTTP_422 = 422

SEED_MAX = 0xFFFFFFFF

MatchRepo = Annotated[SqlMatchRepository, Depends(get_match_repo)]
ProgressionRepo = Annotated[SqlProgressionRepository, Depends(get_progression_repo)]


class HeroSetup(BaseModel):
    """One hero, the tier it fights at, and what it brings."""

    hero_id: str = Field(min_length=1, max_length=64)
    tier: int = Field(ge=0, le=3)
    #: Which side of the villain the hero enters from.
    side: str = Field(default="left", pattern="^(left|right)$")
    #: Consumable tools carried into the fight.
    tools: list[str] = Field(default_factory=list)
    #: Permanent upgrades the hero owns. The server checks these against its own profile.
    upgrades: list[str] = Field(default_factory=list)
    #: Claimed attack levels in basic, skill, ult order. The server compares them with its
    #: profile and stores the authorized tuple on the match.
    attack_levels: tuple[int, int, int] = (1, 1, 1)


class StartRequest(BaseModel):
    """Setup for a new real-time run."""

    villain_id: str = Field(min_length=1, max_length=64)
    difficulty_id: str = Field(min_length=1, max_length=16)
    #: A duel is fought by exactly one hero.
    heroes: list[HeroSetup] = Field(min_length=1, max_length=1)


class StartResponse(BaseModel):
    """The opened match and the token that must accompany its finish."""

    match_id: str
    seed: int
    rules_version: str
    session_token: str
    expires_at: datetime


class FinishRequest(BaseModel):
    """A finished run: the replay plus what the client believes the result was."""

    session_token: str = Field(min_length=1, max_length=2048)
    replay: str = Field(min_length=1)
    engine_version: str = Field(min_length=1, max_length=32)
    claimed_score: int = Field(ge=0)
    claimed_rank: str = Field(min_length=1, max_length=4)
    claimed_turns: int = Field(ge=0)
    claimed_duration_ms: int = Field(ge=0)


class FinishResponse(BaseModel):
    """The verdict, the authoritative numbers, and what the fight paid."""

    match_id: str
    verification_status: str
    score: int | None
    rank: str | None
    turns_taken: int | None
    flag_reasons: list[str]
    #: The profile after the fight, when the run verified and the server credited it.
    progression: dict[str, Any] | None = None
    progression_revision: int | None = None
    reward: dict[str, Any] | None = None
    #: Barons cleared by this verified run, including one defeated by this fight.
    barons_defeated: list[str] = Field(default_factory=list)


def _rules(settings: AppSettings) -> dict[str, Any]:
    rules, _digest = load_rules(settings.rules_path)
    return rules


def _defeated_barons(progression: Any) -> frozenset[str]:
    payload = progression.barons_defeated or {}
    ids = payload.get("ids", []) if isinstance(payload, dict) else []
    return frozenset(str(item) for item in ids)


def _attack_levels(value: Any) -> tuple[int, int, int]:
    """Read one stored basic/skill/ult level tuple."""
    basic, skill, ult = value
    return int(basic), int(skill), int(ult)


async def _authorized_profile(
    repo: SqlProgressionRepository, player_id: Any, rules: dict[str, Any]
) -> dict[str, Any]:
    """Read the authoritative profile, repairing a row the current contract rejects."""
    row = await repo.get_or_create(player_id)
    if row.profile is None:
        return progression_service.fresh_progression(rules)
    try:
        return progression_service.parse_progression(rules, row.profile)
    except progression_service.ProgressionError:
        fresh = progression_service.fresh_progression(rules)
        written = await repo.save_profile(
            player_id=player_id,
            expected_revision=int(row.profile_revision),
            profile=fresh,
        )
        if written is not None:
            return fresh
        # Another device repaired or replaced the row concurrently. Read its value rather
        # than overwriting it; a row that is still invalid is refused for this request.
        row = await repo.reload(player_id)
        if row.profile is None:
            return progression_service.fresh_progression(rules)
        try:
            return progression_service.parse_progression(rules, row.profile)
        except progression_service.ProgressionError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="The profile changed on another device. Read it again before starting.",
            ) from exc


def _reject_status(reasons: tuple[str, ...]) -> int:
    if rt_anti_cheat.DOMAIN_LOCKED in reasons:
        return status.HTTP_403_FORBIDDEN
    if any(reason.startswith("token_") for reason in reasons):
        return status.HTTP_401_UNAUTHORIZED
    return HTTP_422


def _signature(match_id: uuid.UUID, score: int, seed: int) -> str:
    """Stable digest of the accepted result, so a stored row is self-describing."""
    material = f"{match_id}:{score}:{seed}".encode()
    return hashlib.sha256(material).hexdigest()


@router.post("/start", response_model=StartResponse, status_code=status.HTTP_201_CREATED)
async def start_rt_match(
    payload: StartRequest,
    player: CurrentPlayer,
    matches: MatchRepo,
    progression_repo: ProgressionRepo,
    settings: AppSettings,
    limiter: StartLimiter,
) -> StartResponse:
    """Open a real-time match, issue the seed and return a signed session token."""
    enforce_rate_limit(await limiter.check(f"rt-start:{player.id}"))

    rules = _rules(settings)

    if rt_engine.find_villain(rules, payload.villain_id) is None:
        raise HTTPException(status_code=HTTP_422, detail=f"Unknown villain {payload.villain_id}")
    if not any(entry["id"] == payload.difficulty_id for entry in rules["difficulty"]):
        raise HTTPException(
            status_code=HTTP_422, detail=f"Unknown difficulty {payload.difficulty_id}"
        )
    profile = await _authorized_profile(progression_repo, player.id, rules)
    levels = {str(entry["hero_id"]): int(entry["level"]) for entry in profile["heroes"]}
    owned = {str(entry["hero_id"]): list(entry["upgrades"]) for entry in profile["heroes"]}
    attack_levels = {
        str(entry["hero_id"]): tuple(
            int(entry["attack_levels"][slot]) for slot in ("basic", "skill", "ult")
        )
        for entry in profile["heroes"]
    }
    inventory = list(profile["inventory"])
    hero_ids = [hero.hero_id for hero in payload.heroes]
    if len(set(hero_ids)) != len(hero_ids):
        raise HTTPException(status_code=HTTP_422, detail="A party cannot repeat a hero")
    for hero in payload.heroes:
        definition = rt_engine.find_hero(rules, hero.hero_id)
        if definition is None:
            raise HTTPException(status_code=HTTP_422, detail=f"Unknown hero {hero.hero_id}")
        try:
            rt_engine.hero_stats_at(definition, hero.tier)
        except rt_engine.EngineError as exc:
            raise HTTPException(status_code=HTTP_422, detail=str(exc)) from exc
        if hero.tier != levels[hero.hero_id] - 1:
            raise HTTPException(
                status_code=HTTP_422,
                detail=f"{hero.hero_id} is not unlocked at tier {hero.tier}",
            )
        # An upgrade is only real if the server's own profile says the hero owns it, and a
        # tool is only real if it is still in the inventory: a client cannot hand itself
        # stats or consumables it never bought.
        if any(upgrade not in owned[hero.hero_id] for upgrade in hero.upgrades):
            raise HTTPException(
                status_code=HTTP_422,
                detail=f"{hero.hero_id} does not own every upgrade it claimed",
            )
        if any(tool not in inventory for tool in hero.tools):
            raise HTTPException(
                status_code=HTTP_422,
                detail="A tool that is not in the inventory cannot be carried into a fight",
            )
        if hero.attack_levels != attack_levels[hero.hero_id]:
            raise HTTPException(
                status_code=HTTP_422,
                detail=f"{hero.hero_id} attack levels do not match the server profile",
            )

    progression = await progression_repo.get_or_create(player.id)
    context = rt_anti_cheat.RtMatchContext(
        match_id="",
        player_id=str(player.id),
        villain_id=payload.villain_id,
        hero_ids=tuple(hero.hero_id for hero in payload.heroes),
        hero_tiers=tuple(hero.tier for hero in payload.heroes),
        hero_sides=tuple(hero.side for hero in payload.heroes),
        hero_tools=tuple(tuple(hero.tools) for hero in payload.heroes),
        hero_upgrades=tuple(tuple(hero.upgrades) for hero in payload.heroes),
        hero_attack_levels=tuple(hero.attack_levels for hero in payload.heroes),
        difficulty_id=payload.difficulty_id,
        seed=0,
        started_at=datetime.now(UTC),
        barons_defeated=_defeated_barons(progression),
        demo_unlock_all_domains=settings.demo_unlock_all_domains,
    )
    if rt_anti_cheat.domain_locked(rules, context):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(rules["gates"]["doomstadt"]["locked_message"]),
        )

    seed = secrets.randbelow(SEED_MAX + 1)
    now = datetime.now(UTC)
    match = await matches.start_in_progress(
        player_id=player.id,
        villain_id=payload.villain_id,
        hero_ids=[hero.hero_id for hero in payload.heroes],
        hero_tiers=[hero.tier for hero in payload.heroes],
        # The entry side, tools and upgrades are part of the fight the server authorized,
        # so they are bound to the match and re-checked against the replay at finish.
        hero_setup=[
            {
                "hero_id": hero.hero_id,
                "tier": hero.tier,
                "side": hero.side,
                "tools": list(hero.tools),
                "upgrades": list(hero.upgrades),
                "attack_levels": list(hero.attack_levels),
            }
            for hero in payload.heroes
        ],
        difficulty_id=payload.difficulty_id,
        seed=seed,
        started_at=now,
    )

    token = sign_session_token(
        secret=settings.match_signing_secret.get_secret_value(),
        match_id=str(match.id),
        player_id=str(player.id),
        seed=seed,
        rules_version=str(rules["contract_version"]),
        issued_at=now,
        ttl_seconds=settings.match_session_ttl_seconds,
    )

    return StartResponse(
        match_id=str(match.id),
        seed=seed,
        rules_version=str(rules["contract_version"]),
        session_token=token,
        expires_at=datetime.fromtimestamp(
            int(now.timestamp()) + settings.match_session_ttl_seconds, tz=UTC
        ),
    )


@router.post("/{match_id}/finish", response_model=FinishResponse)
async def finish_rt_match(
    payload: FinishRequest,
    player: CurrentPlayer,
    session: SessionDep,
    matches: MatchRepo,
    progression_repo: ProgressionRepo,
    leaderboard: LeaderboardStoreDep,
    settings: AppSettings,
    limiter: FinishLimiter,
    match_id: Annotated[uuid.UUID, Path()],
) -> FinishResponse:
    """Verify a submitted real-time run, record it, and credit its reward."""
    enforce_rate_limit(await limiter.check(f"rt-finish:{player.id}"))

    match = await matches.get_by_id(match_id)
    if match is None or match.player_id != player.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Match not found")

    if match.status != "in_progress" or match.started_at is None or match.seed is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Match already finished")

    rules = _rules(settings)
    progression_row = await progression_repo.get_or_create(player.id)
    now = datetime.now(UTC)

    context = rt_anti_cheat.RtMatchContext(
        match_id=str(match.id),
        player_id=str(player.id),
        villain_id=match.villain_id,
        hero_ids=tuple(str(hero_id) for hero_id in match.hero_ids.get("ids", [])),
        hero_tiers=tuple(int(tier) for tier in match.hero_ids.get("tiers", [])),
        hero_sides=tuple(str(side) for side in match.hero_ids.get("sides", [])),
        hero_tools=tuple(
            tuple(str(tool) for tool in tools) for tools in match.hero_ids.get("tools", [])
        ),
        hero_upgrades=tuple(
            tuple(str(upgrade) for upgrade in upgrades)
            for upgrades in match.hero_ids.get("upgrades", [])
        ),
        hero_attack_levels=tuple(
            _attack_levels(levels) for levels in match.hero_ids.get("attack_levels", [])
        ),
        difficulty_id=match.difficulty_id,
        seed=int(match.seed),
        started_at=_aware(match.started_at),
        barons_defeated=_defeated_barons(progression_row),
        demo_unlock_all_domains=settings.demo_unlock_all_domains,
    )
    submission = rt_anti_cheat.RtSubmission(
        session_token=payload.session_token,
        replay=payload.replay,
        claimed_score=payload.claimed_score,
        claimed_rank=payload.claimed_rank,
        claimed_turns=payload.claimed_turns,
        claimed_duration_ms=payload.claimed_duration_ms,
        engine_version=payload.engine_version,
    )

    result = rt_anti_cheat.verify_rt_submission(
        rules=rules,
        context=context,
        submission=submission,
        secret=settings.match_signing_secret.get_secret_value(),
        now=now,
    )
    record_verification(result.status, result.reasons)

    if result.status == rt_anti_cheat.REJECTED:
        # A rejected submission produced no score, so there is nothing to persist and the
        # match stays open for a corrected retry within its token's lifetime.
        raise HTTPException(
            status_code=_reject_status(result.reasons),
            detail={"reasons": list(result.reasons)},
        )

    assert result.score is not None
    assert result.rank is not None
    assert result.turns_taken is not None
    assert result.run is not None

    decoded = decode_rt_replay(payload.replay)
    replay_payload = {
        "version": decoded.version,
        # Kept in the payload as well as on the row, so a downloaded replay says which
        # engine revision produced it without a second request.
        "engine_version": payload.engine_version,
        "contract_version": decoded.setup.contract_version,
        "villain_id": decoded.setup.villain_id,
        "difficulty_id": decoded.setup.difficulty_id,
        "seed": decoded.setup.seed,
        "heroes": [
            {
                "hero_id": hero.hero_id,
                "tier": hero.tier,
                "side": hero.side,
                "tools": list(hero.tools),
                "upgrades": list(hero.upgrades),
                "attack_levels": list(hero.attack_levels),
            }
            for hero in decoded.setup.heroes
        ],
        "actions": list(decoded.actions),
    }
    replay_gzip = gzip.compress(payload.replay.encode("utf-8"), compresslevel=9)

    credited: tuple[dict[str, Any], int, dict[str, Any], list[str]] | None = None
    if result.is_verified:
        # Credit first, inside the same database transaction as closing the match. If the
        # profile changed on another device, the revision guard refuses this write and the
        # match stays open for a retry; it is never ranked while its reward is lost.
        credited = await _credit(rules, progression_repo, progression_row, result)

    finished = await matches.finish(
        match_id=match.id,
        player_id=player.id,
        score=result.score,
        rank=result.rank,
        turns_taken=result.turns_taken,
        clear_ms=payload.claimed_duration_ms,
        signature=_signature(match.id, result.score, int(match.seed)),
        claimed_score=payload.claimed_score,
        verification_status=result.status,
        verified=result.is_verified,
        flag_reasons=result.reasons_payload(),
        engine_version=payload.engine_version,
        seed=int(match.seed),
        replay_payload=replay_payload,
        replay_gzip=replay_gzip,
    )
    if finished is None:
        # Another request closed this match between the read above and here.
        await session.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Match already finished")

    response = FinishResponse(
        match_id=str(match.id),
        verification_status=result.status,
        score=result.score,
        rank=result.rank,
        turns_taken=result.turns_taken,
        flag_reasons=list(result.reasons),
    )

    if not result.is_verified:
        # A flagged run is recorded and kept off the board. It is not credited, because
        # the server cannot trust the fight it describes.
        return response

    # The reward, match closure and replay are now one committed database unit. Publish to
    # the cache only afterwards: a cache write made before commit could rank a match whose
    # transaction later rolls back.
    await session.commit()
    await leaderboard.add(
        board_key(match.villain_id, match.difficulty_id), str(match.id), result.score
    )
    await leaderboard.publish(
        {
            "match_id": str(match.id),
            "villain_id": match.villain_id,
            "difficulty_id": match.difficulty_id,
            "score": result.score,
            "rank": result.rank,
        }
    )

    if credited is not None:
        (
            response.progression,
            response.progression_revision,
            response.reward,
            response.barons_defeated,
        ) = credited
    return response


async def _credit(
    rules: dict[str, Any],
    progression_repo: SqlProgressionRepository,
    row: Any,
    result: rt_anti_cheat.RtVerificationResult,
) -> tuple[dict[str, Any], int, dict[str, Any], list[str]] | None:
    """Credit the verified fight and return the new profile, revision and reward.

    A concurrent profile write is retried against a freshly read revision, so neither the
    other device's progress nor this verified fight is silently discarded.
    """
    assert result.run is not None
    state = result.run.state

    hero_id = state.hero.hero_id
    summary = {
        "hero_id": hero_id,
        "status": "won",
        "score": int(result.score or 0),
        "dodges": int(state.dodges),
        "jumps": int(state.jumps),
        "crouches": int(state.crouches),
        "casts": int(state.casts),
        # A win that took no damage is what the perfect-fight task counts, and it is
        # derived from the replayed state rather than from anything the client claimed.
        "perfect": not state.damage_taken,
        # The entry strike is part of the contract, so it lands in every fight that
        # ran long enough for it; the replayed state says whether it had.
        "entry_attack": not state.entry_attack_pending,
        # Tools the hero carried in, so a tool used in the fight leaves the inventory.
        "tools_carried": list(state.hero.tools),
    }

    for _attempt in range(3):
        if row.profile is None:
            revision = 0
            profile = progression_service.fresh_progression(rules)
        else:
            revision = int(row.profile_revision)
            try:
                profile = progression_service.parse_progression(rules, row.profile)
            except progression_service.ProgressionError:
                # The contract changed after this match opened. Credit onto a repaired
                # profile instead of leaving the account permanently uncreditable.
                profile = progression_service.fresh_progression(rules)

        try:
            next_profile, reward = progression_service.apply_fight(rules, profile, summary)
        except progression_service.ProgressionError:
            return None

        written = await progression_repo.save_profile(
            player_id=row.player_id, expected_revision=revision, profile=next_profile
        )
        if written is not None:
            defeated = await _record_baron_defeat(
                rules, progression_repo, row, str(state.villain_id)
            )
            applied_reward = {
                "coins": int(reward["coins"]),
                "points": int(reward["points"]),
                "completed_tasks": list(reward["completed_tasks"]),
                "round_cleared": bool(reward["round_cleared"]),
            }
            return next_profile, written, applied_reward, defeated

        # Another device wrote between this request's read and its guarded update. Re-read
        # and fold this fight into the new profile rather than discarding either write.
        row = await progression_repo.reload(row.player_id)

    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail="The profile kept changing on another device. Read it again before finishing.",
    )


async def _record_baron_defeat(
    rules: dict[str, Any],
    progression_repo: SqlProgressionRepository,
    row: Any,
    villain_id: str,
) -> list[str]:
    """Record a verified Baron clear, which is what unlocks Doomstadt.

    Returns the authoritative defeated-Baron ids after this fight, so the response reports
    the clear it just made instead of the row as it looked before the fight.
    """
    villain = rt_engine.find_villain(rules, villain_id)
    defeated = dict(row.barons_defeated or {})
    ids = list(defeated.get("ids", []))
    if villain is None or not villain["baron"]:
        return [str(item) for item in ids]

    if villain_id not in ids:
        ids.append(villain_id)
    ids = sorted(str(item) for item in ids)
    defeated["ids"] = ids
    row.barons_defeated = defeated

    relics = dict(row.relics or {})
    owned = list(relics.get("ids", []))
    for relic in villain.get("relics", []):
        if relic not in owned:
            owned.append(relic)
    relics["ids"] = sorted(owned)
    row.relics = relics

    await progression_repo.save(row)
    return ids


def _aware(value: datetime) -> datetime:
    """Treat a naive timestamp as UTC.

    SQLite round-trips ``DateTime(timezone=True)`` without the offset, so a value read
    back from the test database is naive even though PostgreSQL returns an aware one.
    """
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


__all__ = ["Player", "router"]
