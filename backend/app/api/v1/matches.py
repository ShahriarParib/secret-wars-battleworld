"""Match lifecycle: start a run, finish it, and have the result verified.

A run is two requests:

1. ``POST /matches/start`` -- the server picks the PRNG seed, records the setup and
   returns a signed session token. The client cannot choose its own randomness, which
   is what stops a player re-rolling a fight until the rolls are favourable.
2. ``POST /matches/{id}/finish`` -- the client submits the replay plus its claim. The
   server re-runs the replay, recomputes the score and rank, and stores the outcome.

Nothing the client claims is trusted. ``claimed_score`` is persisted only so a mismatch
can be described afterwards; the ``score`` written to the row is always the recomputed
one. A run that verifies reaches the leaderboard; a flagged run is persisted with its
reason codes and stays out of it.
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
from app.services import anti_cheat, sim_engine
from app.services.replay_codec import ReplayError, decode_replay
from app.services.rules_loader import load_rules

router = APIRouter(prefix="/matches", tags=["matches"])

#: Starlette renamed these constants and now warns on the old names, which this
#: project's ``filterwarnings = ["error"]`` would turn into failures. The numeric
#: values are stable, so they are used directly.
HTTP_422 = 422
HTTP_413 = 413

#: Upper bound on a submitted replay. A long Doom fight is a few hundred short tokens,
#: so this is generous; it exists so a hostile body cannot cost unbounded gzip work.
MAX_REPLAY_BYTES = 64 * 1024

#: Seed range. Matches the uint32 domain the PRNG normalises into.
SEED_MAX = 0xFFFFFFFF

MatchRepo = Annotated[SqlMatchRepository, Depends(get_match_repo)]
ProgressionRepo = Annotated[SqlProgressionRepository, Depends(get_progression_repo)]


class HeroSetup(BaseModel):
    """One party member and the tier it fights at."""

    hero_id: str = Field(min_length=1, max_length=64)
    tier: int = Field(ge=0, le=3)


class StartMatchRequest(BaseModel):
    """Setup for a new run."""

    villain_id: str = Field(min_length=1, max_length=64)
    difficulty_id: str = Field(min_length=1, max_length=16)
    heroes: list[HeroSetup] = Field(min_length=1, max_length=4)


class StartMatchResponse(BaseModel):
    """The opened match and the token that must accompany its finish."""

    match_id: str
    seed: int
    rules_version: str
    session_token: str
    expires_at: datetime


class FinishMatchRequest(BaseModel):
    """A finished run: the replay plus what the client believes the result was."""

    session_token: str = Field(min_length=1, max_length=2048)
    replay: str = Field(min_length=1)
    engine_version: str = Field(min_length=1, max_length=32)
    claimed_score: int = Field(ge=0)
    claimed_rank: str = Field(min_length=1, max_length=4)
    claimed_turns: int = Field(ge=0)
    claimed_duration_ms: int = Field(ge=0)


class FinishMatchResponse(BaseModel):
    """The verdict. ``score`` and ``rank`` are the server's, not the claim's."""

    match_id: str
    verification_status: str
    score: int | None
    rank: str | None
    turns_taken: int | None
    flag_reasons: list[str]


def _rules(settings: AppSettings) -> dict[str, Any]:
    rules, _digest = load_rules(settings.rules_path)
    return rules


def _defeated_barons(progression: Any) -> frozenset[str]:
    payload = progression.barons_defeated or {}
    ids = payload.get("ids", []) if isinstance(payload, dict) else []
    return frozenset(str(item) for item in ids)


def _reject_status(reasons: tuple[str, ...]) -> int:
    """HTTP status for a rejection that produced no persisted result."""
    if anti_cheat.DOMAIN_LOCKED in reasons:
        return status.HTTP_403_FORBIDDEN
    if any(reason.startswith("token_") for reason in reasons):
        return status.HTTP_401_UNAUTHORIZED
    return HTTP_422


def _signature(match_id: uuid.UUID, score: int, seed: int) -> str:
    """Stable digest of the accepted result, so a stored row is self-describing.

    This is an integrity marker over already-authoritative server values, not a second
    source of truth: nothing reads it back to make a decision.
    """
    material = f"{match_id}:{score}:{seed}".encode()
    return hashlib.sha256(material).hexdigest()


@router.post("/start", response_model=StartMatchResponse, status_code=status.HTTP_201_CREATED)
async def start_match(
    payload: StartMatchRequest,
    player: CurrentPlayer,
    matches: MatchRepo,
    progression_repo: ProgressionRepo,
    settings: AppSettings,
    limiter: StartLimiter,
) -> StartMatchResponse:
    """Open a match, issue the seed and return a signed session token."""
    enforce_rate_limit(await limiter.check(f"start:{player.id}"))

    rules = _rules(settings)

    villain = sim_engine.find_villain(rules, payload.villain_id)
    if villain is None:
        raise HTTPException(
            status_code=HTTP_422,
            detail=f"Unknown villain {payload.villain_id}",
        )
    if not any(entry["id"] == payload.difficulty_id for entry in rules["difficulty"]):
        raise HTTPException(
            status_code=HTTP_422,
            detail=f"Unknown difficulty {payload.difficulty_id}",
        )
    for hero in payload.heroes:
        definition = sim_engine.find_hero(rules, hero.hero_id)
        if definition is None:
            raise HTTPException(
                status_code=HTTP_422,
                detail=f"Unknown hero {hero.hero_id}",
            )
        try:
            sim_engine.hero_stats_at(definition, hero.tier)
        except sim_engine.EngineError as exc:
            raise HTTPException(status_code=HTTP_422, detail=str(exc)) from exc

    progression = await progression_repo.get_or_create(player.id)
    context = anti_cheat.MatchContext(
        match_id="",
        player_id=str(player.id),
        villain_id=payload.villain_id,
        hero_ids=tuple(hero.hero_id for hero in payload.heroes),
        difficulty_id=payload.difficulty_id,
        seed=0,
        started_at=datetime.now(UTC),
        barons_defeated=_defeated_barons(progression),
        demo_unlock_all_domains=settings.demo_unlock_all_domains,
    )
    if anti_cheat.domain_locked(rules, context):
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

    return StartMatchResponse(
        match_id=str(match.id),
        seed=seed,
        rules_version=str(rules["contract_version"]),
        session_token=token,
        expires_at=datetime.fromtimestamp(
            int(now.timestamp()) + settings.match_session_ttl_seconds, tz=UTC
        ),
    )


@router.post("/{match_id}/finish", response_model=FinishMatchResponse)
async def finish_match(
    payload: FinishMatchRequest,
    player: CurrentPlayer,
    session: SessionDep,
    matches: MatchRepo,
    progression_repo: ProgressionRepo,
    leaderboard: LeaderboardStoreDep,
    settings: AppSettings,
    limiter: FinishLimiter,
    match_id: Annotated[uuid.UUID, Path()],
) -> FinishMatchResponse:
    """Verify a submitted run and record its outcome."""
    enforce_rate_limit(await limiter.check(f"finish:{player.id}"))

    if len(payload.replay.encode("utf-8")) > MAX_REPLAY_BYTES:
        raise HTTPException(status_code=HTTP_413, detail="Replay is too large")

    match = await matches.get_by_id(match_id)
    if match is None or match.player_id != player.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Match not found")

    if match.status != "in_progress" or match.started_at is None or match.seed is None:
        # Already finished. The conditional update below would reject this too, but
        # answering here avoids re-running a simulation for a known-lost race.
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Match already finished")

    rules = _rules(settings)
    progression = await progression_repo.get_or_create(player.id)
    now = datetime.now(UTC)

    context = anti_cheat.MatchContext(
        match_id=str(match.id),
        player_id=str(player.id),
        villain_id=match.villain_id,
        hero_ids=tuple(str(hero_id) for hero_id in match.hero_ids.get("ids", [])),
        difficulty_id=match.difficulty_id,
        seed=int(match.seed),
        started_at=_aware(match.started_at),
        barons_defeated=_defeated_barons(progression),
        demo_unlock_all_domains=settings.demo_unlock_all_domains,
    )
    submission = anti_cheat.Submission(
        session_token=payload.session_token,
        replay=payload.replay,
        claimed_score=payload.claimed_score,
        claimed_rank=payload.claimed_rank,
        claimed_turns=payload.claimed_turns,
        claimed_duration_ms=payload.claimed_duration_ms,
        engine_version=payload.engine_version,
    )

    result = anti_cheat.verify_submission(
        rules=rules,
        context=context,
        submission=submission,
        secret=settings.match_signing_secret.get_secret_value(),
        now=now,
    )
    record_verification(result.status, result.reasons)

    if result.status == anti_cheat.REJECTED:
        # A rejected submission produced no score, so there is nothing to persist and
        # the match stays open for a corrected retry within its token's lifetime.
        raise HTTPException(
            status_code=_reject_status(result.reasons),
            detail={"reasons": list(result.reasons)},
        )

    assert result.score is not None
    assert result.rank is not None
    assert result.turns_taken is not None

    try:
        decoded = decode_replay(payload.replay)
    except ReplayError as exc:  # pragma: no cover - verify_submission already decoded it
        raise HTTPException(status_code=HTTP_422, detail=str(exc)) from exc

    replay_payload = {
        "version": decoded.version,
        "contract_version": decoded.setup.contract_version,
        "villain_id": decoded.setup.villain_id,
        "difficulty_id": decoded.setup.difficulty_id,
        "seed": decoded.setup.seed,
        "heroes": [{"hero_id": hero_id, "tier": tier} for hero_id, tier in decoded.setup.heroes],
        "actions": list(decoded.actions),
    }
    replay_gzip = gzip.compress(payload.replay.encode("utf-8"), compresslevel=9)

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
        # The conditional update matched no row: another request closed this match
        # between the read above and here. Nothing was written by this request.
        await session.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Match already finished")

    if result.is_verified:
        await _apply_progression(rules, progression_repo, progression, match.villain_id)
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

    return FinishMatchResponse(
        match_id=str(match.id),
        verification_status=result.status,
        score=result.score,
        rank=result.rank,
        turns_taken=result.turns_taken,
        flag_reasons=list(result.reasons),
    )


async def _apply_progression(
    rules: dict[str, Any],
    progression_repo: SqlProgressionRepository,
    progression: Any,
    villain_id: str,
) -> None:
    """Credit a verified clear: a Baron defeat and the relics it drops."""
    villain = sim_engine.find_villain(rules, villain_id)
    if villain is None or not villain["baron"]:
        return

    defeated = dict(progression.barons_defeated or {})
    ids = list(defeated.get("ids", []))
    if villain_id not in ids:
        ids.append(villain_id)
    defeated["ids"] = sorted(ids)
    progression.barons_defeated = defeated

    relics = dict(progression.relics or {})
    owned = list(relics.get("ids", []))
    for relic in villain.get("relics", []):
        if relic not in owned:
            owned.append(relic)
    relics["ids"] = sorted(owned)
    progression.relics = relics

    await progression_repo.save(progression)


def _aware(value: datetime) -> datetime:
    """Treat a naive timestamp as UTC.

    SQLite round-trips ``DateTime(timezone=True)`` without the offset, so a value read
    back from the test database is naive even though PostgreSQL returns an aware one.
    Normalising here keeps the wall-clock arithmetic identical on both.
    """
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


__all__ = ["Player", "router"]
