"""Server-side verification of a submitted real-time match.

The turn-based verifier in :mod:`app.services.anti_cheat` re-runs a replay through
:mod:`app.services.sim_engine`. The real-time game records a different thing — a setup,
a tick count and tick-indexed decisions — so it needs its own verifier over
:mod:`app.services.rt_engine`. The shape is deliberately the same, so the two read
alike: three outcomes, stable reason codes, nothing the client says trusted.

The recomputed score, rank and turn count are authoritative. What the client claimed is
kept only so a mismatch can be described. A run reaches the leaderboard only when it
verifies.

Timing is checked against the wall clock rather than a presentation floor. A real-time
fight is simulated at a fixed tick rate, so ``ticks / tick_rate`` is the shortest time the
fight can have taken: anything faster than that was not played, and anything much longer
than the server measured is a fabricated duration.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Final

from app.security.signing import SessionTokenError, verify_session_token
from app.services import rt_engine
from app.services.rt_replay_codec import RtReplay, RtReplayError, decode_rt_replay
from app.services.rt_replay_runner import RtReplayRun, run_rt_replay

VERIFIED: Final = "verified"
FLAGGED: Final = "flagged"
REJECTED: Final = "rejected"

DOOM_VILLAIN_ID: Final = "god_emperor_doom"

#: Tolerance for the wall-clock check, in milliseconds. A client that reports a duration
#: slightly longer than the server measured is a slow network or a backgrounded tab.
WALL_CLOCK_SLACK_MS: Final = 5000

#: Reason codes. These strings are persisted and used as metric labels, so renaming one
#: breaks dashboards. They are codes, not credentials.
TOKEN_INVALID: Final = "token_invalid"  # noqa: S105
TOKEN_EXPIRED: Final = "token_expired"  # noqa: S105
TOKEN_RULES_MISMATCH: Final = "token_rules_mismatch"  # noqa: S105
TOKEN_BINDING_MISMATCH: Final = "token_binding_mismatch"  # noqa: S105

DOMAIN_LOCKED: Final = "domain_locked"

REPLAY_INVALID: Final = "replay_invalid"
REPLAY_SETUP_MISMATCH: Final = "replay_setup_mismatch"
FIGHT_NOT_WON: Final = "fight_not_won"

CLEAR_TOO_FAST: Final = "clear_too_fast"
CLEAR_EXCEEDS_WALL_CLOCK: Final = "clear_exceeds_wall_clock"

SCORE_MISMATCH: Final = "score_mismatch"
RANK_MISMATCH: Final = "rank_mismatch"
TURNS_MISMATCH: Final = "turns_mismatch"
SCORE_ABOVE_CAP: Final = "score_above_cap"

#: Upper bound on a submitted replay, in bytes. A long Doom fight is a few hundred short
#: tokens; the limit exists so a hostile body cannot cost unbounded decode work.
MAX_REPLAY_BYTES: Final = 64 * 1024


@dataclass(frozen=True)
class RtMatchContext:
    """The server-side facts a real-time submission is checked against.

    Every field comes from the database or the server clock. ``started_at`` in particular
    is the server's record of when the match was opened, so a client cannot shorten its
    own clear time by lying about it.
    """

    match_id: str
    player_id: str
    villain_id: str
    hero_ids: tuple[str, ...]
    #: The tier the server authorized for each hero, in party order.
    hero_tiers: tuple[int, ...]
    #: The side of the villain the server authorized each hero to enter from.
    hero_sides: tuple[str, ...]
    #: The tools the server authorized each hero to carry in.
    hero_tools: tuple[tuple[str, ...], ...]
    #: The upgrades the server authorized for each hero.
    hero_upgrades: tuple[tuple[str, ...], ...]
    #: Authorized attack levels in basic, skill, ult order for each hero.
    hero_attack_levels: tuple[tuple[int, int, int], ...]
    difficulty_id: str
    seed: int
    started_at: datetime
    barons_defeated: frozenset[str]
    demo_unlock_all_domains: bool = False


@dataclass(frozen=True)
class RtSubmission:
    """What the client sent with a real-time finish request."""

    session_token: str
    replay: str
    claimed_score: int
    claimed_rank: str
    claimed_turns: int
    claimed_duration_ms: int
    engine_version: str


@dataclass(frozen=True)
class RtVerificationResult:
    """The verdict, the authoritative numbers, and why."""

    status: str
    reasons: tuple[str, ...] = ()
    score: int | None = None
    rank: str | None = None
    turns_taken: int | None = None
    #: Present when the replay ran, so the caller can store it without re-decoding.
    run: RtReplayRun | None = None
    detail: dict[str, Any] = field(default_factory=dict)

    @property
    def is_verified(self) -> bool:
        """Whether the run may be ranked."""
        return self.status == VERIFIED

    def reasons_payload(self) -> dict[str, Any]:
        """The JSON shape stored in ``matches.flag_reasons``."""
        return {"reasons": list(self.reasons)}


def _reject(reason: str, detail: dict[str, Any] | None = None) -> RtVerificationResult:
    return RtVerificationResult(status=REJECTED, reasons=(reason,), detail=detail or {})


def _baron_ids(rules: dict[str, Any]) -> frozenset[str]:
    gate = rules["gates"]["doomstadt"]
    return frozenset(str(baron) for baron in gate["baron_ids"])


def domain_locked(rules: dict[str, Any], context: RtMatchContext) -> bool:
    """Whether this player may start a run against this villain at all.

    The gate is the contract's: Doomstadt needs every Baron defeated. The demo switch
    bypasses it for development only.
    """
    if context.demo_unlock_all_domains:
        return False
    if context.villain_id != DOOM_VILLAIN_ID:
        return False
    gate = rules["gates"]["doomstadt"]
    if not gate.get("requires_all_barons_defeated", True):
        return False
    return not _baron_ids(rules) <= context.barons_defeated


def sim_floor_ms(rules: dict[str, Any], ticks: int) -> int:
    """The shortest wall-clock time a real-time fight of this many ticks can take."""
    rate = int(rules["game"]["tick_rate_hz"])
    return ticks * 1000 // rate


def score_cap(rules: dict[str, Any], villain_id: str) -> int:
    """The highest score the scoring formula can produce against this villain."""
    scoring = rules["scoring"]
    hardest = max(int(entry["multiplier_pct"]) for entry in rules["difficulty"])
    villain = rt_engine.find_villain(rules, villain_id)
    par_turns = int(villain["par_turns"]) if villain is not None else 0
    ceiling = (
        int(scoring["base_points"])
        + par_turns * int(scoring["points_per_turn_saved"])
        + int(scoring["par_bonus"])
        + int(scoring["no_damage_bonus"])
    )
    return ceiling * hardest // 100


def _check_timing(
    rules: dict[str, Any],
    context: RtMatchContext,
    submission: RtSubmission,
    replay: RtReplay,
    now: datetime,
) -> list[str]:
    reasons: list[str] = []
    duration = submission.claimed_duration_ms
    if duration < sim_floor_ms(rules, replay.ticks):
        reasons.append(CLEAR_TOO_FAST)

    elapsed_ms = int((now - context.started_at).total_seconds() * 1000)
    if duration > elapsed_ms + WALL_CLOCK_SLACK_MS:
        reasons.append(CLEAR_EXCEEDS_WALL_CLOCK)
    return reasons


def _check_claim(submission: RtSubmission, score: int, rank: str, turns: int) -> list[str]:
    reasons: list[str] = []
    if submission.claimed_score != score:
        reasons.append(SCORE_MISMATCH)
    if submission.claimed_rank != rank:
        reasons.append(RANK_MISMATCH)
    if submission.claimed_turns != turns:
        reasons.append(TURNS_MISMATCH)
    return reasons


def verify_rt_submission(
    *,
    rules: dict[str, Any],
    context: RtMatchContext,
    submission: RtSubmission,
    secret: str,
    now: datetime,
) -> RtVerificationResult:
    """Verify one real-time finish request and return the authoritative outcome.

    Order matters: the token is checked before anything expensive, the domain gate before
    the replay is decoded, and the replay before the timings — so a cheap rejection never
    costs a full fight simulation.
    """
    if domain_locked(rules, context):
        return _reject(DOMAIN_LOCKED)

    try:
        token = verify_session_token(
            submission.session_token,
            secret=secret,
            now=now,
            expected_rules_version=str(rules["contract_version"]),
        )
    except SessionTokenError as exc:
        message = str(exc)
        if "expired" in message:
            return _reject(TOKEN_EXPIRED)
        if "rules" in message:
            return _reject(TOKEN_RULES_MISMATCH)
        return _reject(TOKEN_INVALID)

    if (
        token.match_id != context.match_id
        or token.player_id != context.player_id
        or token.seed != context.seed
    ):
        return _reject(TOKEN_BINDING_MISMATCH)

    if len(submission.replay.encode("utf-8")) > MAX_REPLAY_BYTES:
        return _reject(REPLAY_INVALID, {"error": "replay is too large"})

    try:
        replay = decode_rt_replay(submission.replay)
    except RtReplayError as exc:
        return _reject(REPLAY_INVALID, {"error": str(exc)})

    if not setup_matches_context(replay.setup, context):
        return _reject(REPLAY_SETUP_MISMATCH)

    try:
        run = run_rt_replay(rules, replay)
    except (RtReplayError, rt_engine.EngineError) as exc:
        return _reject(REPLAY_INVALID, {"error": str(exc)})

    if run.state.status != "won":
        return RtVerificationResult(
            status=REJECTED,
            reasons=(FIGHT_NOT_WON,),
            run=run,
            turns_taken=rt_engine.rt_turns_taken(run.state),
        )

    scored = rt_engine.score_rt_fight(run.state)
    score = int(scored["score"])
    rank = str(scored["rank"])
    turns = rt_engine.rt_turns_taken(run.state)

    reasons = _check_timing(rules, context, submission, replay, now)
    reasons += _check_claim(submission, score, rank, turns)
    if score > score_cap(rules, context.villain_id):
        reasons.append(SCORE_ABOVE_CAP)

    reasons = list(dict.fromkeys(reasons))
    status = FLAGGED if reasons else VERIFIED

    return RtVerificationResult(
        status=status,
        reasons=tuple(reasons),
        score=score,
        rank=rank,
        turns_taken=turns,
        run=run,
        detail={"assist_score": int(scored["assist_score"])},
    )


def setup_matches_context(setup: Any, context: RtMatchContext) -> bool:
    """Whether every opening-state field equals what the server authorized."""
    return not (
        setup.villain_id != context.villain_id
        or setup.difficulty_id != context.difficulty_id
        or setup.seed != context.seed
        or tuple(hero.hero_id for hero in setup.heroes) != context.hero_ids
        or tuple(hero.tier for hero in setup.heroes) != context.hero_tiers
        or tuple(hero.side for hero in setup.heroes) != context.hero_sides
        or tuple(hero.tools for hero in setup.heroes) != context.hero_tools
        or tuple(hero.upgrades for hero in setup.heroes) != context.hero_upgrades
        or tuple(hero.attack_levels for hero in setup.heroes) != context.hero_attack_levels
    )


__all__ = [
    "CLEAR_EXCEEDS_WALL_CLOCK",
    "CLEAR_TOO_FAST",
    "DOMAIN_LOCKED",
    "FIGHT_NOT_WON",
    "FLAGGED",
    "RANK_MISMATCH",
    "REJECTED",
    "REPLAY_INVALID",
    "REPLAY_SETUP_MISMATCH",
    "SCORE_ABOVE_CAP",
    "SCORE_MISMATCH",
    "TOKEN_BINDING_MISMATCH",
    "TOKEN_EXPIRED",
    "TOKEN_INVALID",
    "TOKEN_RULES_MISMATCH",
    "TURNS_MISMATCH",
    "VERIFIED",
    "RtMatchContext",
    "RtSubmission",
    "RtVerificationResult",
    "domain_locked",
    "score_cap",
    "setup_matches_context",
    "sim_floor_ms",
    "verify_rt_submission",
]
