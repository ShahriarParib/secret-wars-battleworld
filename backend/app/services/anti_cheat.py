"""Server-side verification of a submitted match.

Nothing a client sends is trusted. A finish request carries a signed session token, a
replay and a claim; this module decides what actually happened by re-running the replay
through :mod:`app.services.sim_engine` and comparing the recomputed result against the
claim. The recomputed score and rank are authoritative; the claimed score is only kept
so an anomaly can be described.

Three outcomes:

- ``verified`` -- the replay is valid, the fight was won, the timings are plausible and
  the claim matches the recomputation. Only this outcome reaches the leaderboard.
- ``flagged``  -- the run is structurally sound but something about it is implausible or
  inconsistent with the claim (a spoofed score, an impossible clear time). The run is
  persisted with its reason codes and excluded from the leaderboard.
- ``rejected`` -- the request could not be verified at all (a bad token, a locked
  domain, an undecodable replay). Nothing is scored.

Every function here is pure: rules, clocks and inputs are parameters. Persistence and
metrics are the caller's job, which is what keeps the verifier unit-testable without a
database or a request.

What the engine already guarantees, and therefore what is not re-checked here: that a
cooldown was not on cooldown, that energy was sufficient, that the turn queue picked the
recorded actor. ``replay_runner`` raises on any of those, so a replay that breaks them
never reaches the plausibility checks -- it is rejected as invalid.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Final

from app.security.signing import SessionTokenError, verify_session_token
from app.services import sim_engine
from app.services.replay_codec import Replay, ReplayError, decode_replay
from app.services.replay_runner import ReplayRun, run_replay

#: Outcome constants, matching ``matches.verification_status``.
VERIFIED: Final = "verified"
FLAGGED: Final = "flagged"
REJECTED: Final = "rejected"

#: The Doom raid is the domain gated behind all four Barons.
DOOM_VILLAIN_ID: Final = "god_emperor_doom"

#: Tolerance for the wall-clock check. A client that reports a duration slightly longer
#: than the server measured is a slow network or a tab that was backgrounded, not an
#: attack; this absorbs that without letting a fabricated duration through.
WALL_CLOCK_SLACK_MS: Final = 5000

# --- Reason codes ------------------------------------------------------------
#: Stable strings persisted in ``matches.flag_reasons`` and used as metric labels. They
#: are part of the operational contract: renaming one breaks dashboards.

#: The token did not verify, expired, or was issued for another match/player/seed/rules.
#: These are reason codes and metric labels, not credentials.
TOKEN_INVALID: Final = "token_invalid"  # noqa: S105
TOKEN_EXPIRED: Final = "token_expired"  # noqa: S105
TOKEN_RULES_MISMATCH: Final = "token_rules_mismatch"  # noqa: S105
TOKEN_BINDING_MISMATCH: Final = "token_binding_mismatch"  # noqa: S105

#: The run was started in a domain the player has not unlocked.
DOMAIN_LOCKED: Final = "domain_locked"

#: The replay could not be decoded, or does not match the engine.
REPLAY_INVALID: Final = "replay_invalid"
REPLAY_SETUP_MISMATCH: Final = "replay_setup_mismatch"

#: The replay ran to a loss, so there is no clear to score.
FIGHT_NOT_WON: Final = "fight_not_won"

#: Timing implausibility.
CLEAR_TOO_FAST: Final = "clear_too_fast"
CLEAR_EXCEEDS_WALL_CLOCK: Final = "clear_exceeds_wall_clock"

#: The claim disagrees with the recomputation.
SCORE_MISMATCH: Final = "score_mismatch"
RANK_MISMATCH: Final = "rank_mismatch"
TURNS_MISMATCH: Final = "turns_mismatch"

#: Event-stream invariants.
EVENTS_NOT_MONOTONIC: Final = "events_not_monotonic"
GAUGE_OUT_OF_RANGE: Final = "gauge_out_of_range"
COOLDOWN_OUT_OF_RANGE: Final = "cooldown_out_of_range"
PHASE_ORDER_INVALID: Final = "phase_order_invalid"
TRIAL_SCORE_ABOVE_CAP: Final = "trial_score_above_cap"

#: Longest cooldown the contract can express. No ability lists more, so a stored
#: cooldown above this came from somewhere other than the engine.
COOLDOWN_MAX_TURNS: Final = 32


@dataclass(frozen=True)
class MatchContext:
    """The server-side facts a submission is checked against.

    All of it comes from the database or the server clock. None of it comes from the
    client, which is the point: ``started_at`` is the server's record of when the match
    was opened, so a client cannot shorten its own clear time by lying about it.
    """

    match_id: str
    player_id: str
    villain_id: str
    hero_ids: tuple[str, ...]
    difficulty_id: str
    seed: int
    started_at: datetime
    #: Baron ids this player has already verified a clear against.
    barons_defeated: frozenset[str]
    #: Development switch that opens Doomstadt without the four Barons.
    demo_unlock_all_domains: bool = False


@dataclass(frozen=True)
class Submission:
    """What the client sent with ``POST /matches/{id}/finish``."""

    session_token: str
    replay: str
    claimed_score: int
    claimed_rank: str
    claimed_turns: int
    claimed_duration_ms: int
    engine_version: str


@dataclass(frozen=True)
class VerificationResult:
    """The verdict, the authoritative numbers and why."""

    status: str
    reasons: tuple[str, ...] = ()
    score: int | None = None
    rank: str | None = None
    turns_taken: int | None = None
    #: Present when the replay ran, so the caller can store it without re-decoding.
    run: ReplayRun | None = None
    detail: dict[str, Any] = field(default_factory=dict)

    @property
    def is_verified(self) -> bool:
        """Whether the run may be ranked."""
        return self.status == VERIFIED

    def reasons_payload(self) -> dict[str, Any]:
        """The JSON shape stored in ``matches.flag_reasons``."""
        return {"reasons": list(self.reasons)}


def _reject(reason: str, detail: dict[str, Any] | None = None) -> VerificationResult:
    return VerificationResult(status=REJECTED, reasons=(reason,), detail=detail or {})


def _baron_ids(rules: dict[str, Any]) -> frozenset[str]:
    gate = rules["gates"]["doomstadt"]
    return frozenset(str(baron) for baron in gate["baron_ids"])


def domain_locked(rules: dict[str, Any], context: MatchContext) -> bool:
    """Whether this player may start a run against this villain at all.

    The gate is the contract's: Doomstadt needs every Baron defeated. The demo switch
    bypasses it for development only and is never on in production, where
    :class:`~app.core.config.Settings` rejects it.
    """
    if context.demo_unlock_all_domains:
        return False
    if context.villain_id != DOOM_VILLAIN_ID:
        return False
    gate = rules["gates"]["doomstadt"]
    if not gate.get("requires_all_barons_defeated", True):
        return False
    return not _baron_ids(rules) <= context.barons_defeated


def presentation_floor_ms(rules: dict[str, Any], actions: tuple[dict[str, Any], ...]) -> int:
    """The shortest wall-clock time the shipped stage needs to present these actions.

    The floor is derived, never configured: every number comes from the contract's
    ``timing`` block and from the replay's own action list, so a client cannot lower it
    and a balance edit cannot silently break it.

    Live combat presents turns as fast as the contract's ``timing.live`` block allows: a
    hero turn costs only the pause before the queue is consulted again, because the hero
    may act the instant their turn arrives, and a villain turn costs only its telegraph,
    because the strike resolves the moment the warning ends. The opening costs one
    telegraph. The last action ends the fight the moment it resolves, so nothing follows
    it.

    Defence actions -- lane changes, guards and hot-swaps -- are free interrupts that
    resolve without advancing the queue, so they cost nothing. Charging them would make
    the floor a guess rather than a bound, and a guessed floor is what flags genuine runs.
    """
    timing = rules["timing"]
    live = timing["live"]
    gap = int(live["hero_ready_gap_ms"])
    telegraph = int(live["telegraph_ms"])

    total = telegraph
    for index, action in enumerate(actions):
        kind = action.get("kind")
        if kind == "villain":
            # The opening already paid for the first telegraph, so only later villain
            # turns add one. Each one is the warning before the strike resolves.
            if index > 0:
                total += telegraph
            continue
        if kind == "ability":
            # The last action ends the fight the moment it resolves, so it pays nothing.
            if index != len(actions) - 1:
                total += gap
        else:
            # Team-Ups, phase-transition completions and every live-combat defence action
            # are interrupts: they resolve without advancing the queue.
            continue
    return total


def trial_score_cap(rules: dict[str, Any], villain_id: str, score: int) -> bool:
    """Whether a score exceeds what any single run can legitimately produce.

    A cleared fight is capped by the scoring formula: base points, the largest possible
    turn bonus and the no-damage bonus, all at the hardest multiplier. Nothing above
    that can come from the engine, so a higher number is an anomaly regardless of how
    the replay looks.
    """
    scoring = rules["scoring"]
    hardest = max(int(entry["multiplier_pct"]) for entry in rules["difficulty"])
    villain = sim_engine.find_villain(rules, villain_id)
    par_turns = int(villain["par_turns"]) if villain is not None else 0
    ceiling = (
        (
            int(scoring["base_points"])
            + par_turns * int(scoring["points_per_turn_saved"])
            + int(scoring["par_bonus"])
            + int(scoring["no_damage_bonus"])
        )
        * hardest
        // 100
    )
    return score > ceiling


def _check_events(run: ReplayRun, rules: dict[str, Any]) -> list[str]:
    """Invariants that must hold over the whole event stream.

    These are cheap, independent of the engine's own arithmetic, and catch a replay
    whose numbers were edited after the fact: turn numbers must never go backwards,
    gauges must stay inside their contract bounds, and Doom's phases must appear in
    order.
    """
    reasons: list[str] = []
    synergy = rules["combat"]["synergy"]
    gauge_min = int(synergy["min"])
    gauge_max = int(synergy["max"])
    energy_max = int(rules["game"]["energy_max"])

    last_turn = -1
    last_phase = 1
    for event in run.events:
        kind = event["type"]
        if kind == "turn_started":
            turn = int(event["turn"])
            if turn < last_turn:
                reasons.append(EVENTS_NOT_MONOTONIC)
                break
            last_turn = turn
        elif kind == "synergy_changed":
            total = int(event["total"])
            if not gauge_min <= total <= gauge_max:
                reasons.append(GAUGE_OUT_OF_RANGE)
                break
        elif kind == "phase_transition_started":
            # Doom's phases must advance one at a time from 1: a stream that jumps
            # straight to phase 3 did not happen.
            phase = int(event["phase"])
            if phase != last_phase + 1:
                reasons.append(PHASE_ORDER_INVALID)
                break
            last_phase = phase

    for frame in run.frames:
        if not gauge_min <= frame.synergy_gauge <= gauge_max:
            reasons.append(GAUGE_OUT_OF_RANGE)
            break
        if any(not 0 <= hero.energy <= energy_max for hero in frame.heroes):
            reasons.append(GAUGE_OUT_OF_RANGE)
            break

    # Deduplicate while preserving order: several frames can trip the same invariant.
    return list(dict.fromkeys(reasons))


def _check_timing(
    rules: dict[str, Any],
    context: MatchContext,
    submission: Submission,
    replay: Replay,
    now: datetime,
) -> list[str]:
    """Wall-clock plausibility of a claimed clear time.

    The floor is what presenting this exact replay takes at best, so a genuine run passes
    and a fabricated duration cannot.
    """
    reasons: list[str] = []
    duration = submission.claimed_duration_ms
    if duration < presentation_floor_ms(rules, replay.actions):
        reasons.append(CLEAR_TOO_FAST)

    elapsed_ms = int((now - context.started_at).total_seconds() * 1000)
    if duration > elapsed_ms + WALL_CLOCK_SLACK_MS:
        reasons.append(CLEAR_EXCEEDS_WALL_CLOCK)
    return reasons


def _check_claim(submission: Submission, score: int, rank: str, turns: int) -> list[str]:
    reasons: list[str] = []
    if submission.claimed_score != score:
        reasons.append(SCORE_MISMATCH)
    if submission.claimed_rank != rank:
        reasons.append(RANK_MISMATCH)
    if submission.claimed_turns != turns:
        reasons.append(TURNS_MISMATCH)
    return reasons


def _check_cooldowns(run: ReplayRun) -> list[str]:
    """Cooldowns and energy must never leave their legal range in any frame.

    The engine refuses an illegal action, so a replay that reached here already obeyed
    the rules it was run under. This is the independent check: it reads the frames
    rather than trusting that the run was produced by the same engine revision, so a
    replay built against a laxer engine cannot slip a negative cooldown or an
    over-max energy through.
    """
    for frame in run.frames:
        for hero in frame.heroes:
            if any(turns < 0 for turns in hero.cooldowns.values()):
                return [COOLDOWN_OUT_OF_RANGE]
            if any(turns > COOLDOWN_MAX_TURNS for turns in hero.cooldowns.values()):
                return [COOLDOWN_OUT_OF_RANGE]
    return []


def verify_submission(
    *,
    rules: dict[str, Any],
    context: MatchContext,
    submission: Submission,
    secret: str,
    now: datetime,
) -> VerificationResult:
    """Verify one finish request and return the authoritative outcome.

    Order matters. The token is checked before anything expensive, the domain gate
    before the replay is decoded, and the replay before the timings -- so a cheap
    rejection never costs a full fight simulation.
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

    try:
        replay = decode_replay(submission.replay)
    except ReplayError as exc:
        return _reject(REPLAY_INVALID, {"error": str(exc)})

    setup = replay.setup
    if (
        setup.villain_id != context.villain_id
        or setup.difficulty_id != context.difficulty_id
        or setup.seed != context.seed
        or tuple(hero_id for hero_id, _tier in setup.heroes) != context.hero_ids
    ):
        return _reject(REPLAY_SETUP_MISMATCH)

    try:
        run = run_replay(rules, replay)
    except (ReplayError, sim_engine.EngineError) as exc:
        return _reject(REPLAY_INVALID, {"error": str(exc)})

    if run.state.status != "won":
        return VerificationResult(
            status=REJECTED,
            reasons=(FIGHT_NOT_WON,),
            run=run,
            turns_taken=run.state.turn,
        )

    scored = sim_engine.score_fight(run.state)
    score = int(scored["score"])
    rank = str(scored["rank"])
    turns = int(run.state.turn)

    reasons = _check_events(run, rules)
    reasons += _check_cooldowns(run)
    reasons += _check_timing(rules, context, submission, replay, now)
    reasons += _check_claim(submission, score, rank, turns)
    if trial_score_cap(rules, context.villain_id, score):
        reasons.append(TRIAL_SCORE_ABOVE_CAP)

    reasons = list(dict.fromkeys(reasons))
    status = FLAGGED if reasons else VERIFIED

    return VerificationResult(
        status=status,
        reasons=tuple(reasons),
        score=score,
        rank=rank,
        turns_taken=turns,
        run=run,
        detail={"assist_score": int(scored["assist_score"])},
    )
