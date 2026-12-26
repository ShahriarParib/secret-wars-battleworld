"""Red-team tests for the match verifier.

Each test is an attack a real client could attempt, checked against the verifier in
isolation (no database, no HTTP). The engine is what produces the replays, so a "valid"
submission here is one the engine genuinely played.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Any

from app.security.signing import sign_session_token
from app.services import anti_cheat, sim_engine
from app.services.replay_codec import Replay, ReplaySetup, decode_replay, encode_replay

from tests.support_runs import BARON_IDS, PARTY, encoded_run, rules

SECRET = "anticheat-test-secret"
NOW = datetime(2026, 12, 25, 12, 0, 0, tzinfo=UTC)

#: Long enough that a Baron clear is plausible against the server clock.
ELAPSED = timedelta(seconds=900)

VILLAIN = "ultron_prime"
DIFFICULTY = "STANDARD"
SEED = 2024


def _context(
    *,
    villain_id: str = VILLAIN,
    barons: frozenset[str] = frozenset(BARON_IDS),
    demo: bool = False,
    started_at: datetime | None = None,
) -> anti_cheat.MatchContext:
    return anti_cheat.MatchContext(
        match_id="match-1",
        player_id="player-1",
        villain_id=villain_id,
        hero_ids=tuple(hero_id for hero_id, _tier in PARTY),
        difficulty_id=DIFFICULTY,
        seed=SEED,
        started_at=started_at or (NOW - ELAPSED),
        barons_defeated=barons,
        demo_unlock_all_domains=demo,
    )


def _token(
    *,
    match_id: str = "match-1",
    player_id: str = "player-1",
    seed: int = SEED,
    rules_version: str = "1.4.0",
    issued_at: datetime | None = None,
    ttl_seconds: int = 3600,
    secret: str = SECRET,
) -> str:
    return sign_session_token(
        secret=secret,
        match_id=match_id,
        player_id=player_id,
        seed=seed,
        rules_version=rules_version,
        issued_at=issued_at or (NOW - ELAPSED),
        ttl_seconds=ttl_seconds,
    )


def _truth(
    villain_id: str = VILLAIN,
) -> tuple[str, anti_cheat.Submission, sim_engine.FightState]:
    """A genuine run plus a claim that matches it exactly."""
    encoded, _replay, state = encoded_run(villain_id, DIFFICULTY, SEED)
    scored = sim_engine.score_fight(state)
    submission = anti_cheat.Submission(
        session_token=_token(),
        replay=encoded,
        claimed_score=int(scored["score"]),
        claimed_rank=str(scored["rank"]),
        claimed_turns=int(state.turn),
        claimed_duration_ms=600_000,
        engine_version="0.2.0",
    )
    return encoded, submission, state


def _verify(
    submission: anti_cheat.Submission,
    context: anti_cheat.MatchContext | None = None,
    *,
    now: datetime = NOW,
    secret: str = SECRET,
) -> anti_cheat.VerificationResult:
    return anti_cheat.verify_submission(
        rules=rules(),
        context=context or _context(),
        submission=submission,
        secret=secret,
        now=now,
    )


# --- The happy path ---------------------------------------------------------


def test_a_genuine_run_verifies() -> None:
    _encoded, submission, state = _truth()

    result = _verify(submission)

    assert result.status == anti_cheat.VERIFIED
    assert result.reasons == ()
    assert result.is_verified is True
    assert result.score == sim_engine.score_fight(state)["score"]
    assert result.turns_taken == state.turn
    assert result.run is not None


def test_the_recomputed_score_is_returned_not_the_claim() -> None:
    _encoded, submission, state = _truth()
    genuine = int(sim_engine.score_fight(state)["score"])

    result = _verify(replace(submission, claimed_score=genuine + 1))

    # Flagged for the mismatch, but the number that comes back is the engine's.
    assert anti_cheat.SCORE_MISMATCH in result.reasons
    assert result.score == genuine


# --- Spoofed claims ---------------------------------------------------------


def test_a_spoofed_score_is_flagged() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, claimed_score=999_999))

    assert result.status == anti_cheat.FLAGGED
    assert anti_cheat.SCORE_MISMATCH in result.reasons
    assert result.is_verified is False


def test_a_spoofed_rank_is_flagged() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, claimed_rank="S+"))

    assert result.status == anti_cheat.FLAGGED
    assert anti_cheat.RANK_MISMATCH in result.reasons


def test_a_spoofed_turn_count_is_flagged() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, claimed_turns=submission.claimed_turns - 1))

    assert result.status == anti_cheat.FLAGGED
    assert anti_cheat.TURNS_MISMATCH in result.reasons


def test_a_flagged_run_is_never_verified_however_many_reasons_it_trips() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(
        replace(
            submission,
            claimed_score=1,
            claimed_rank="C",
            claimed_turns=1,
            claimed_duration_ms=1,
        )
    )

    assert result.status == anti_cheat.FLAGGED
    assert result.is_verified is False
    assert len(result.reasons) >= 4


def test_flag_reasons_payload_is_stable_json() -> None:
    _encoded, submission, _state = _truth()

    payload = _verify(replace(submission, claimed_score=1)).reasons_payload()

    assert payload == {"reasons": [anti_cheat.SCORE_MISMATCH]}


# --- Timing -----------------------------------------------------------------


def test_an_impossible_clear_time_is_flagged() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, claimed_duration_ms=1_000))

    assert result.status == anti_cheat.FLAGGED
    assert anti_cheat.CLEAR_TOO_FAST in result.reasons


def test_a_duration_longer_than_the_server_measured_is_flagged() -> None:
    _encoded, submission, _state = _truth()
    started = NOW - timedelta(seconds=300)

    result = _verify(
        replace(submission, claimed_duration_ms=3_600_000),
        _context(started_at=started),
    )

    assert anti_cheat.CLEAR_EXCEEDS_WALL_CLOCK in result.reasons


def test_the_wall_clock_slack_absorbs_a_slow_client() -> None:
    _encoded, submission, _state = _truth()
    started = NOW - timedelta(seconds=600)

    within_slack = _verify(
        replace(submission, claimed_duration_ms=600_000 + 4_000),
        _context(started_at=started),
    )
    beyond_slack = _verify(
        replace(submission, claimed_duration_ms=600_000 + 6_000),
        _context(started_at=started),
    )

    assert anti_cheat.CLEAR_EXCEEDS_WALL_CLOCK not in within_slack.reasons
    assert anti_cheat.CLEAR_EXCEEDS_WALL_CLOCK in beyond_slack.reasons


def _floor(villain_id: str = VILLAIN) -> int:
    """The presentation floor for a genuine run against ``villain_id``."""
    encoded, _replay, _state = encoded_run(villain_id, DIFFICULTY, SEED)
    return anti_cheat.presentation_floor_ms(rules(), decode_replay(encoded).actions)


def test_a_duration_just_below_the_presentation_floor_is_flagged() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, claimed_duration_ms=_floor() - 1))

    assert anti_cheat.CLEAR_TOO_FAST in result.reasons


def test_a_duration_at_the_presentation_floor_is_not_flagged() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, claimed_duration_ms=_floor()))

    assert anti_cheat.CLEAR_TOO_FAST not in result.reasons


def test_a_genuine_run_presented_at_the_pace_the_stage_actually_uses_verifies() -> None:
    """The floor must be reachable: a real fight is presented in about a minute.

    A floor no genuine run can meet would flag every honest player and empty the
    leaderboard, which is exactly what a flat per-villain minimum did: it demanded four
    minutes for a Baron the stage presents in under forty seconds. The three-phase Doom
    raid is the longest run in the game and still lands well inside two minutes.
    """
    for villain_id in BARON_IDS:
        assert _floor(villain_id) < 60_000
    assert _floor("god_emperor_doom") < 120_000


def test_the_floor_rises_with_the_number_of_presented_turns() -> None:
    contract = rules()
    hero_turn = {"kind": "ability", "hero": 0, "slot": "basic"}

    one = anti_cheat.presentation_floor_ms(contract, (hero_turn,))
    two = anti_cheat.presentation_floor_ms(contract, (hero_turn, hero_turn))

    assert two > one


def test_a_villain_turn_cannot_be_presented_faster_than_its_telegraph() -> None:
    """Live combat resolves a strike the moment its lane warning ends.

    The old floor charged the turn-based telegraph, parry window and strike animation,
    which is not what a live stage spends: the strike resolves when the warning does. The
    bound is therefore the live telegraph alone, so a genuine run is not flagged for
    playing at the pace the stage actually runs at.
    """
    contract = rules()
    telegraph = contract["timing"]["live"]["telegraph_ms"]
    villain_turn = {"kind": "villain"}

    one = anti_cheat.presentation_floor_ms(contract, (villain_turn,))
    two = anti_cheat.presentation_floor_ms(contract, (villain_turn, villain_turn))

    assert two - one >= telegraph


def test_defence_actions_are_free_in_the_presentation_floor() -> None:
    """Lane changes, guards and hot-swaps are interrupts: they must cost nothing.

    A floor that charged them would be guessing at how long a player takes to dodge, and
    a guessed floor is what flags genuine runs.
    """
    contract = rules()
    hero_turn = {"kind": "ability", "hero": 0, "slot": "basic"}
    lane = {"kind": "lane", "hero": 0, "lane": 1}
    guard = {"kind": "guard", "hero": 0}
    swap = {"kind": "swap", "hero": 0}

    plain = anti_cheat.presentation_floor_ms(contract, (hero_turn,))
    defended = anti_cheat.presentation_floor_ms(contract, (lane, guard, swap, hero_turn))

    assert defended == plain


# --- Tokens -----------------------------------------------------------------


def test_a_tampered_token_is_rejected() -> None:
    _encoded, submission, _state = _truth()
    prefix, payload, mac = submission.session_token.split(".")
    # Flip one character of the MAC.
    flipped = "A" if mac[0] != "A" else "B"
    forged = f"{prefix}.{payload}.{flipped}{mac[1:]}"

    result = _verify(replace(submission, session_token=forged))

    assert result.status == anti_cheat.REJECTED
    assert result.reasons == (anti_cheat.TOKEN_INVALID,)


def test_a_token_signed_with_another_secret_is_rejected() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(submission, secret="a-different-secret")

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.TOKEN_INVALID in result.reasons


def test_an_expired_token_is_rejected() -> None:
    _encoded, submission, _state = _truth()
    expired = _token(issued_at=NOW - timedelta(hours=2), ttl_seconds=60)

    result = _verify(replace(submission, session_token=expired))

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.TOKEN_EXPIRED in result.reasons


def test_a_token_for_another_rules_version_is_rejected() -> None:
    _encoded, submission, _state = _truth()
    stale = _token(rules_version="0.9.0")

    result = _verify(replace(submission, session_token=stale))

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.TOKEN_RULES_MISMATCH in result.reasons


def test_a_token_for_another_match_is_rejected() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(
        replace(submission, session_token=_token(match_id="match-2")),
    )

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.TOKEN_BINDING_MISMATCH in result.reasons


def test_a_token_for_another_player_is_rejected() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, session_token=_token(player_id="player-2")))

    assert anti_cheat.TOKEN_BINDING_MISMATCH in result.reasons


def test_a_token_for_another_seed_is_rejected() -> None:
    """Re-rolling randomness is the whole reason the seed is bound into the token."""
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, session_token=_token(seed=SEED + 1)))

    assert anti_cheat.TOKEN_BINDING_MISMATCH in result.reasons


# --- The Doomstadt gate -----------------------------------------------------


def test_doom_before_four_barons_is_rejected() -> None:
    _encoded, submission, _state = _truth("god_emperor_doom")

    result = _verify(submission, _context(villain_id="god_emperor_doom", barons=frozenset()))

    assert result.status == anti_cheat.REJECTED
    assert result.reasons == (anti_cheat.DOMAIN_LOCKED,)
    assert result.score is None


def test_doom_with_three_barons_is_still_rejected() -> None:
    _encoded, submission, _state = _truth("god_emperor_doom")
    three = frozenset(BARON_IDS[:3])

    result = _verify(submission, _context(villain_id="god_emperor_doom", barons=three))

    assert anti_cheat.DOMAIN_LOCKED in result.reasons


def test_doom_with_all_four_barons_is_allowed() -> None:
    _encoded, submission, _state = _truth("god_emperor_doom")

    result = _verify(submission, _context(villain_id="god_emperor_doom"))

    assert result.status == anti_cheat.VERIFIED


def test_the_demo_switch_opens_doomstadt() -> None:
    _encoded, submission, _state = _truth("god_emperor_doom")

    result = _verify(
        submission,
        _context(villain_id="god_emperor_doom", barons=frozenset(), demo=True),
    )

    assert result.status == anti_cheat.VERIFIED


def test_barons_are_never_gated() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(submission, _context(barons=frozenset()))

    assert result.status == anti_cheat.VERIFIED


def test_domain_locked_is_pure() -> None:
    contract = rules()

    assert anti_cheat.domain_locked(contract, _context()) is False
    assert (
        anti_cheat.domain_locked(
            contract, _context(villain_id="god_emperor_doom", barons=frozenset())
        )
        is True
    )


# --- Replays ----------------------------------------------------------------


def test_an_undecodable_replay_is_rejected() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, replay="not-a-replay"))

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.REPLAY_INVALID in result.reasons


def test_a_replay_for_another_villain_is_rejected() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(submission, _context(villain_id="baron_mordo"))

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.REPLAY_SETUP_MISMATCH in result.reasons


def test_a_replay_for_another_difficulty_is_rejected() -> None:
    encoded, _replay, state = encoded_run(VILLAIN, "HEROIC", SEED)
    scored = sim_engine.score_fight(state)
    submission = anti_cheat.Submission(
        session_token=_token(),
        replay=encoded,
        claimed_score=int(scored["score"]),
        claimed_rank=str(scored["rank"]),
        claimed_turns=int(state.turn),
        claimed_duration_ms=600_000,
        engine_version="0.2.0",
    )

    result = _verify(submission)

    assert anti_cheat.REPLAY_SETUP_MISMATCH in result.reasons


def test_a_replay_for_another_party_is_rejected() -> None:
    _encoded, submission, _state = _truth()
    context = _context()
    context = replace(context, hero_ids=("thor_stormbreaker",))

    result = _verify(submission, context)

    assert anti_cheat.REPLAY_SETUP_MISMATCH in result.reasons


def test_a_replay_with_an_impossible_action_is_rejected() -> None:
    _encoded, submission, _state = _truth()
    replay = Replay(
        version=1,
        setup=ReplaySetup(
            contract_version=rules()["contract_version"],
            villain_id=VILLAIN,
            difficulty_id=DIFFICULTY,
            seed=SEED,
            heroes=PARTY,
        ),
        # An ability for a hero the turn queue would never pick.
        actions=({"kind": "ability", "hero": 3, "slot": "ult"},) * 4,
    )

    result = _verify(replace(submission, replay=encode_replay(replay)))

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.REPLAY_INVALID in result.reasons


def test_a_replay_that_never_finishes_is_rejected() -> None:
    _encoded, submission, _state = _truth()
    replay = Replay(
        version=1,
        setup=ReplaySetup(
            contract_version=rules()["contract_version"],
            villain_id=VILLAIN,
            difficulty_id=DIFFICULTY,
            seed=SEED,
            heroes=PARTY,
        ),
        actions=(),
    )

    result = _verify(replace(submission, replay=encode_replay(replay)))

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.FIGHT_NOT_WON in result.reasons


def test_a_replay_that_continues_after_the_fight_ends_is_rejected() -> None:
    _encoded, replay, _state = encoded_run(VILLAIN, DIFFICULTY, SEED)
    extended = Replay(
        version=replay.version,
        setup=replay.setup,
        actions=(*replay.actions, {"kind": "villain"}),
    )
    scored = sim_engine.score_fight(_state)
    submission = anti_cheat.Submission(
        session_token=_token(),
        replay=encode_replay(extended),
        claimed_score=int(scored["score"]),
        claimed_rank=str(scored["rank"]),
        claimed_turns=int(_state.turn),
        claimed_duration_ms=600_000,
        engine_version="0.2.0",
    )

    result = _verify(submission)

    assert result.status == anti_cheat.REJECTED
    assert anti_cheat.REPLAY_INVALID in result.reasons


# --- Score ceiling ----------------------------------------------------------


def test_the_score_ceiling_is_the_hardest_multiplier_on_a_perfect_run() -> None:
    contract = rules()

    # base 8000 + 10 saved turns * 150 + par 1500 + no-damage 2000 = 13000, * 160%.
    assert anti_cheat.trial_score_cap(contract, VILLAIN, 20_800) is False
    assert anti_cheat.trial_score_cap(contract, VILLAIN, 20_801) is True


def test_a_score_above_the_ceiling_is_flagged_even_with_a_valid_replay() -> None:
    _encoded, _submission, _state = _truth()
    # Forge a replay whose engine result is above the ceiling is impossible, so this
    # checks the cap directly rather than through a run.
    assert anti_cheat.trial_score_cap(rules(), VILLAIN, 10_000_000) is True


# --- Event invariants -------------------------------------------------------


def test_a_valid_run_trips_no_event_invariants() -> None:
    _encoded, submission, state = _truth()
    result = _verify(submission)

    assert result.run is not None
    assert anti_cheat._check_events(result.run, rules()) == []
    assert anti_cheat._check_cooldowns(result.run) == []
    assert state.status == "won"


def test_doom_phases_advance_one_at_a_time() -> None:
    _encoded, submission, _state = _truth("god_emperor_doom")
    result = _verify(submission, _context(villain_id="god_emperor_doom"))

    assert result.run is not None
    phases = [
        int(event["phase"])
        for event in result.run.events
        if event["type"] == "phase_transition_started"
    ]
    assert phases == [2, 3]
    assert anti_cheat._check_events(result.run, rules()) == []


def test_turn_numbers_never_go_backwards_in_a_valid_run() -> None:
    _encoded, submission, _state = _truth()
    result = _verify(submission)

    assert result.run is not None
    turns = [int(event["turn"]) for event in result.run.events if event["type"] == "turn_started"]
    assert turns == sorted(turns)


def test_a_rewound_event_stream_is_detected() -> None:
    _encoded, submission, _state = _truth()
    result = _verify(submission)
    assert result.run is not None

    # Rewrite a later turn marker back to 0, so the stream goes backwards.
    rewritten = list(result.run.events)
    turn_indexes = [
        index for index, event in enumerate(rewritten) if event["type"] == "turn_started"
    ]
    assert len(turn_indexes) > 2
    rewritten[turn_indexes[-1]] = {**rewritten[turn_indexes[-1]], "turn": 0}

    assert anti_cheat.EVENTS_NOT_MONOTONIC in anti_cheat._check_events(
        replace(result.run, events=tuple(rewritten)), rules()
    )


def test_a_skipped_doom_phase_is_detected() -> None:
    _encoded, submission, _state = _truth("god_emperor_doom")
    result = _verify(submission, _context(villain_id="god_emperor_doom"))
    assert result.run is not None

    rewritten = [
        {**event, "phase": 3} if event["type"] == "phase_transition_started" else event
        for event in result.run.events
    ]

    assert anti_cheat.PHASE_ORDER_INVALID in anti_cheat._check_events(
        replace(result.run, events=tuple(rewritten)), rules()
    )


def test_a_gauge_outside_its_bounds_is_detected() -> None:
    _encoded, submission, _state = _truth()
    result = _verify(submission)
    assert result.run is not None

    rewritten = [
        {**event, "total": 9_999} if event["type"] == "synergy_changed" else event
        for event in result.run.events
    ]

    assert anti_cheat.GAUGE_OUT_OF_RANGE in anti_cheat._check_events(
        replace(result.run, events=tuple(rewritten)), rules()
    )


def test_a_negative_cooldown_is_detected() -> None:
    _encoded, submission, _state = _truth()
    result = _verify(submission)
    assert result.run is not None

    frame = result.run.frames[-1]
    heroes = tuple(replace(hero, cooldowns={**hero.cooldowns, "ult": -1}) for hero in frame.heroes)
    broken = replace(frame, heroes=heroes)

    assert anti_cheat._check_cooldowns(
        replace(result.run, frames=(*result.run.frames[:-1], broken))
    ) == [anti_cheat.COOLDOWN_OUT_OF_RANGE]


def test_an_absurd_cooldown_is_detected() -> None:
    _encoded, submission, _state = _truth()
    result = _verify(submission)
    assert result.run is not None

    frame = result.run.frames[-1]
    heroes = tuple(
        replace(hero, cooldowns={**hero.cooldowns, "ult": 9_999}) for hero in frame.heroes
    )

    assert anti_cheat._check_cooldowns(
        replace(result.run, frames=(*result.run.frames[:-1], replace(frame, heroes=heroes)))
    ) == [anti_cheat.COOLDOWN_OUT_OF_RANGE]


# --- Ordering ---------------------------------------------------------------


def test_a_locked_domain_is_rejected_before_the_replay_is_decoded() -> None:
    """A cheap rejection must not cost a full fight simulation."""
    _encoded, submission, _state = _truth("god_emperor_doom")

    result = _verify(
        replace(submission, replay="not-a-replay"),
        _context(villain_id="god_emperor_doom", barons=frozenset()),
    )

    assert result.reasons == (anti_cheat.DOMAIN_LOCKED,)


def test_a_bad_token_is_rejected_before_the_replay_is_decoded() -> None:
    _encoded, submission, _state = _truth()

    result = _verify(replace(submission, session_token="swb1.bad.token", replay="not-a-replay"))

    assert result.reasons == (anti_cheat.TOKEN_INVALID,)


def test_reason_codes_are_stable_strings() -> None:
    """They are persisted and used as metric labels, so they must not drift."""
    codes: dict[str, Any] = {
        name: value
        for name, value in vars(anti_cheat).items()
        if name.isupper() and isinstance(value, str)
    }

    assert codes["TOKEN_INVALID"] == "token_invalid"
    assert codes["DOMAIN_LOCKED"] == "domain_locked"
    assert codes["SCORE_MISMATCH"] == "score_mismatch"
    assert codes["CLEAR_TOO_FAST"] == "clear_too_fast"
    assert codes["CLEAR_EXCEEDS_WALL_CLOCK"] == "clear_exceeds_wall_clock"
