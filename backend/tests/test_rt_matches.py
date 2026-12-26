"""Real-time match verification: server seed, replay re-run, claim and timing checks."""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from app.services import rt_anti_cheat, rt_engine
from app.services.rt_replay_codec import (
    RT_REPLAY_VERSION,
    RtReplay,
    RtReplayHero,
    RtReplaySetup,
    decode_rt_replay,
    encode_rt_replay,
)
from app.services.rules_loader import load_rules
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

RULES, _DIGEST = load_rules("contracts/game_rules.v1.json")

VILLAIN = "ultron_prime"
HERO = "iron_man_mk85"
#: The side, tools and upgrades every test fight is opened with.
SIDE = "left"
TOOLS: tuple[str, ...] = ()
UPGRADES: tuple[str, ...] = ()


def _posture_reader(state: rt_engine.RtState) -> list[dict[str, Any]]:
    """Cast whenever the contract allows, and take the posture each telegraph calls for."""
    if state.pending_phase_transition:
        return [{"kind": "phase_complete"}]
    actions: list[dict[str, Any]] = []
    telegraph = state.telegraph
    if telegraph is not None and telegraph.ticks_left <= 3 and not telegraph.unblockable:
        postures = RULES["combat"]["realtime"]["postures"]
        if telegraph.kind in postures["jump_avoids"] and rt_engine.can_jump(state):
            actions.append({"kind": "jump"})
        elif telegraph.kind in postures["crouch_avoids"] and rt_engine.can_crouch(state, True):
            actions.append({"kind": "crouch", "active": True})
    if rt_engine.can_cast(state, "skill"):
        actions.append({"kind": "cast", "slot": "skill"})
    elif rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic", "part": "head"})
    return actions


def _play(
    seed: int,
    *,
    villain_id: str = VILLAIN,
    tier: int = 0,
    max_ticks: int = 6000,
) -> tuple[str, rt_engine.RtState, int]:
    """Play a scripted fight and return its encoded replay, final state and duration."""
    state = rt_engine.create_rt_fight(
        RULES,
        villain_id,
        [
            {
                "hero_id": HERO,
                "tier": tier,
                "side": SIDE,
                "tools": list(TOOLS),
                "upgrades": list(UPGRADES),
            }
        ],
        "STANDARD",
        seed,
    )
    actions: list[dict[str, Any]] = []
    for tick in range(max_ticks):
        if state.status != "ongoing":
            break
        tick_actions = _posture_reader(state)
        actions.extend({"tick": tick, "action": action} for action in tick_actions)
        state, _events = rt_engine.step_rt(state, tick_actions)

    replay = RtReplay(
        version=RT_REPLAY_VERSION,
        setup=RtReplaySetup(
            contract_version=str(RULES["contract_version"]),
            villain_id=villain_id,
            difficulty_id="STANDARD",
            seed=seed,
            heroes=(RtReplayHero(HERO, SIDE, tier, TOOLS, UPGRADES),),
        ),
        ticks=state.tick,
        actions=tuple(actions),
    )
    # Report the wall clock the simulation itself implies, so a genuine run passes the
    # timing checks rather than failing them on an artificial number.
    duration_ms = rt_anti_cheat.sim_floor_ms(RULES, state.tick) + 1000
    return encode_rt_replay(replay), state, duration_ms


async def _register(client: AsyncClient, name: str) -> dict[str, str]:
    response = await client.post("/api/v1/players/register", json={"display_name": name})
    assert response.status_code == 201
    return cast(dict[str, str], response.json())


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _start(client: AsyncClient, token: str, villain_id: str = VILLAIN) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/rt/matches/start",
        json={
            "villain_id": villain_id,
            "difficulty_id": "STANDARD",
            "heroes": [
                {
                    "hero_id": HERO,
                    "tier": 0,
                    "side": SIDE,
                    "tools": list(TOOLS),
                    "upgrades": list(UPGRADES),
                }
            ],
        },
        headers=_auth(token),
    )
    assert response.status_code == 201, response.text
    return cast(dict[str, Any], response.json())


def _claim(state: rt_engine.RtState) -> dict[str, Any]:
    scored = rt_engine.score_rt_fight(state)
    return {
        "claimed_score": int(scored["score"]),
        "claimed_rank": str(scored["rank"]),
        "claimed_turns": rt_engine.rt_turns_taken(state),
    }


# --- The verifier, without a request ---------------------------------------


def _context(seed: int, *, elapsed_ms: int = 60_000) -> rt_anti_cheat.RtMatchContext:
    return rt_anti_cheat.RtMatchContext(
        match_id="m1",
        player_id="p1",
        villain_id=VILLAIN,
        hero_ids=(HERO,),
        hero_tiers=(0,),
        hero_sides=(SIDE,),
        hero_tools=(TOOLS,),
        hero_upgrades=(UPGRADES,),
        hero_attack_levels=((1, 1, 1),),
        difficulty_id="STANDARD",
        seed=seed,
        started_at=datetime.now(UTC) - timedelta(milliseconds=elapsed_ms),
        barons_defeated=frozenset(),
    )


def test_a_genuine_replay_verifies() -> None:
    seed = 7
    replay, state, duration_ms = _play(seed)
    assert state.status == "won"

    result = rt_anti_cheat.verify_rt_submission(
        rules=RULES,
        context=_context(seed),
        submission=rt_anti_cheat.RtSubmission(
            session_token=_token(seed),
            replay=replay,
            claimed_duration_ms=duration_ms,
            engine_version="1.0.0",
            **_claim(state),
        ),
        secret="[REDACTED]",
        now=datetime.now(UTC),
    )

    assert result.status == rt_anti_cheat.VERIFIED
    assert result.reasons == ()
    assert result.score == _claim(state)["claimed_score"]


def test_a_replay_with_forged_attack_levels_does_not_match_the_authorized_setup() -> None:
    replay, _state, _duration_ms = _play(7)
    decoded = decode_rt_replay(replay)
    original = decoded.setup.heroes[0]
    forged = encode_rt_replay(
        RtReplay(
            version=RT_REPLAY_VERSION,
            setup=RtReplaySetup(
                contract_version=decoded.setup.contract_version,
                villain_id=decoded.setup.villain_id,
                difficulty_id=decoded.setup.difficulty_id,
                seed=decoded.setup.seed,
                heroes=(
                    RtReplayHero(
                        hero_id=original.hero_id,
                        side=original.side,
                        tier=original.tier,
                        tools=original.tools,
                        upgrades=original.upgrades,
                        attack_levels=(2, 1, 1),
                    ),
                ),
            ),
            ticks=decoded.ticks,
            actions=decoded.actions,
        )
    )

    assert rt_anti_cheat.setup_matches_context(decode_rt_replay(replay).setup, _context(7))
    assert not rt_anti_cheat.setup_matches_context(decode_rt_replay(forged).setup, _context(7))


def test_a_spoofed_score_is_flagged_not_ranked() -> None:
    seed = 7
    replay, state, duration_ms = _play(seed)
    claim = _claim(state)
    claim["claimed_score"] += 1

    result = rt_anti_cheat.verify_rt_submission(
        rules=RULES,
        context=_context(seed),
        submission=rt_anti_cheat.RtSubmission(
            session_token=_token(seed),
            replay=replay,
            claimed_duration_ms=duration_ms,
            engine_version="1.0.0",
            **claim,
        ),
        secret="[REDACTED]",
        now=datetime.now(UTC),
    )

    assert result.status == rt_anti_cheat.FLAGGED
    assert rt_anti_cheat.SCORE_MISMATCH in result.reasons
    assert result.is_verified is False


def test_a_replay_from_another_seed_is_rejected() -> None:
    replay, state, duration_ms = _play(7)

    result = rt_anti_cheat.verify_rt_submission(
        rules=RULES,
        context=_context(99),
        submission=rt_anti_cheat.RtSubmission(
            session_token=_token(99),
            replay=replay,
            claimed_duration_ms=duration_ms,
            engine_version="1.0.0",
            **_claim(state),
        ),
        secret="[REDACTED]",
        now=datetime.now(UTC),
    )

    assert result.status == rt_anti_cheat.REJECTED
    assert result.reasons == (rt_anti_cheat.REPLAY_SETUP_MISMATCH,)


def test_a_replay_faster_than_the_simulation_is_flagged() -> None:
    seed = 7
    replay, state, _duration = _play(seed)

    result = rt_anti_cheat.verify_rt_submission(
        rules=RULES,
        context=_context(seed),
        submission=rt_anti_cheat.RtSubmission(
            session_token=_token(seed),
            replay=replay,
            claimed_duration_ms=1,
            engine_version="1.0.0",
            **_claim(state),
        ),
        secret="[REDACTED]",
        now=datetime.now(UTC),
    )

    assert result.status == rt_anti_cheat.FLAGGED
    assert rt_anti_cheat.CLEAR_TOO_FAST in result.reasons


def test_a_duration_longer_than_the_server_measured_is_flagged() -> None:
    seed = 7
    replay, state, duration_ms = _play(seed)

    result = rt_anti_cheat.verify_rt_submission(
        rules=RULES,
        context=_context(seed, elapsed_ms=100),
        submission=rt_anti_cheat.RtSubmission(
            session_token=_token(seed),
            replay=replay,
            claimed_duration_ms=duration_ms,
            engine_version="1.0.0",
            **_claim(state),
        ),
        secret="[REDACTED]",
        now=datetime.now(UTC),
    )

    assert rt_anti_cheat.CLEAR_EXCEEDS_WALL_CLOCK in result.reasons


def test_a_tampered_token_is_rejected() -> None:
    seed = 7
    replay, state, duration_ms = _play(seed)

    result = rt_anti_cheat.verify_rt_submission(
        rules=RULES,
        context=_context(seed),
        submission=rt_anti_cheat.RtSubmission(
            session_token=_token(seed) + "x",
            replay=replay,
            claimed_duration_ms=duration_ms,
            engine_version="1.0.0",
            **_claim(state),
        ),
        secret="[REDACTED]",
        now=datetime.now(UTC),
    )

    assert result.status == rt_anti_cheat.REJECTED
    assert result.reasons == (rt_anti_cheat.TOKEN_INVALID,)


def test_an_undecodable_replay_is_rejected() -> None:
    seed = 7
    state = rt_engine.create_rt_fight(
        RULES, VILLAIN, [{"hero_id": HERO, "tier": 0, "side": SIDE}], "STANDARD", seed
    )

    result = rt_anti_cheat.verify_rt_submission(
        rules=RULES,
        context=_context(seed),
        submission=rt_anti_cheat.RtSubmission(
            session_token=_token(seed),
            replay="not-a-replay",
            claimed_duration_ms=10_000,
            engine_version="1.0.0",
            **_claim(state)
            if state.status == "won"
            else {
                "claimed_score": 0,
                "claimed_rank": "C",
                "claimed_turns": 0,
            },
        ),
        secret="[REDACTED]",
        now=datetime.now(UTC),
    )

    assert result.status == rt_anti_cheat.REJECTED
    assert result.reasons == (rt_anti_cheat.REPLAY_INVALID,)


def test_a_fight_that_was_not_won_is_rejected_with_no_score() -> None:
    """A replay that stops before the villain falls is not a clear, so it is not scored."""
    seed = 7
    state = rt_engine.create_rt_fight(
        RULES, VILLAIN, [{"hero_id": HERO, "tier": 0, "side": SIDE}], "STANDARD", seed
    )
    for _tick in range(120):
        state, _events = rt_engine.step_rt(state, [])
    assert state.status == "ongoing"

    replay = RtReplay(
        version=RT_REPLAY_VERSION,
        setup=RtReplaySetup(
            contract_version=str(RULES["contract_version"]),
            villain_id=VILLAIN,
            difficulty_id="STANDARD",
            seed=seed,
            heroes=(RtReplayHero(HERO, SIDE, 0, (), ()),),
        ),
        ticks=state.tick,
        actions=(),
    )

    result = rt_anti_cheat.verify_rt_submission(
        rules=RULES,
        context=_context(seed),
        submission=rt_anti_cheat.RtSubmission(
            session_token=_token(seed),
            replay=encode_rt_replay(replay),
            claimed_score=0,
            claimed_rank="C",
            claimed_turns=0,
            claimed_duration_ms=rt_anti_cheat.sim_floor_ms(RULES, state.tick) + 1000,
            engine_version="1.0.0",
        ),
        secret="[REDACTED]",
        now=datetime.now(UTC),
    )

    assert result.status == rt_anti_cheat.REJECTED
    assert result.reasons == (rt_anti_cheat.FIGHT_NOT_WON,)
    assert result.score is None


def test_doomstadt_is_locked_until_every_baron_has_fallen() -> None:
    context = rt_anti_cheat.RtMatchContext(
        match_id="m1",
        player_id="p1",
        villain_id="god_emperor_doom",
        hero_ids=(HERO,),
        hero_tiers=(0,),
        hero_sides=(SIDE,),
        hero_tools=(TOOLS,),
        hero_upgrades=(UPGRADES,),
        hero_attack_levels=((1, 1, 1),),
        difficulty_id="STANDARD",
        seed=1,
        started_at=datetime.now(UTC),
        barons_defeated=frozenset({"ultron_prime"}),
    )

    assert rt_anti_cheat.domain_locked(RULES, context) is True

    unlocked = rt_anti_cheat.RtMatchContext(
        **{
            **{
                field: getattr(context, field)
                for field in (
                    "match_id",
                    "player_id",
                    "villain_id",
                    "hero_ids",
                    "hero_tiers",
                    "hero_sides",
                    "hero_tools",
                    "hero_upgrades",
                    "hero_attack_levels",
                    "difficulty_id",
                    "seed",
                    "started_at",
                )
            },
            "barons_defeated": frozenset(RULES["gates"]["doomstadt"]["baron_ids"]),
        }
    )
    assert rt_anti_cheat.domain_locked(RULES, unlocked) is False


def test_a_baron_domain_is_never_locked() -> None:
    assert rt_anti_cheat.domain_locked(RULES, _context(1)) is False


def test_the_score_cap_is_the_scoring_formula_ceiling() -> None:
    scoring = RULES["scoring"]
    hardest = max(int(entry["multiplier_pct"]) for entry in RULES["difficulty"])
    villain = rt_engine.find_villain(RULES, VILLAIN)
    assert villain is not None
    expected = (
        (
            int(scoring["base_points"])
            + int(villain["par_turns"]) * int(scoring["points_per_turn_saved"])
            + int(scoring["par_bonus"])
            + int(scoring["no_damage_bonus"])
        )
        * hardest
        // 100
    )

    assert rt_anti_cheat.score_cap(RULES, VILLAIN) == expected


# --- The API ----------------------------------------------------------------


async def _play_and_wait(
    started: dict[str, Any], *, villain_id: str = VILLAIN
) -> tuple[str, rt_engine.RtState, int]:
    """Play the fight locally, then wait until the server's clock allows the claimed time.

    The server checks the claimed duration against how long the match has been open, which
    is exactly what a real client satisfies by taking that long. A test that simulates the
    fight instantly has to make up the difference.
    """
    replay, state, duration_ms = _play(started["seed"], villain_id=villain_id)
    await asyncio.sleep(max(0.0, (duration_ms - rt_anti_cheat.WALL_CLOCK_SLACK_MS) / 1000 + 0.2))
    return replay, state, duration_ms


async def test_start_requires_a_bearer_token(client: AsyncClient) -> None:
    response = await client.post(
        "/api/v1/rt/matches/start",
        json={
            "villain_id": VILLAIN,
            "difficulty_id": "STANDARD",
            "heroes": [
                {
                    "hero_id": HERO,
                    "tier": 0,
                    "side": SIDE,
                    "tools": list(TOOLS),
                    "upgrades": list(UPGRADES),
                }
            ],
        },
    )
    assert response.status_code == 401


async def test_start_issues_a_server_seed(client: AsyncClient) -> None:
    player = await _register(client, "RtStarter")

    started = await _start(client, player["token"])

    assert started["rules_version"] == RULES["contract_version"]
    assert 0 <= started["seed"] <= rt_matches_seed_max()
    assert started["session_token"].startswith("swb1.")


async def test_start_rejects_an_unknown_villain(client: AsyncClient) -> None:
    player = await _register(client, "RtBadVillain")
    response = await client.post(
        "/api/v1/rt/matches/start",
        json={
            "villain_id": "not_a_villain",
            "difficulty_id": "STANDARD",
            "heroes": [
                {
                    "hero_id": HERO,
                    "tier": 0,
                    "side": SIDE,
                    "tools": list(TOOLS),
                    "upgrades": list(UPGRADES),
                }
            ],
        },
        headers=_auth(player["token"]),
    )
    assert response.status_code == 422


async def test_start_rejects_doomstadt_before_the_barons_fall(client: AsyncClient) -> None:
    player = await _register(client, "RtEarlyDoom")
    response = await client.post(
        "/api/v1/rt/matches/start",
        json={
            "villain_id": "god_emperor_doom",
            "difficulty_id": "STANDARD",
            "heroes": [
                {
                    "hero_id": HERO,
                    "tier": 0,
                    "side": SIDE,
                    "tools": list(TOOLS),
                    "upgrades": list(UPGRADES),
                }
            ],
        },
        headers=_auth(player["token"]),
    )
    assert response.status_code == 403


async def test_start_rejects_a_tier_the_profile_has_not_unlocked(client: AsyncClient) -> None:
    player = await _register(client, "RtTierSpoofer")

    response = await client.post(
        "/api/v1/rt/matches/start",
        json={
            "villain_id": VILLAIN,
            "difficulty_id": "STANDARD",
            "heroes": [{"hero_id": HERO, "tier": 3, "side": SIDE}],
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 422
    assert "not unlocked" in response.json()["detail"]


async def test_start_rejects_a_repeated_hero(client: AsyncClient) -> None:
    player = await _register(client, "RtDuplicateHero")

    response = await client.post(
        "/api/v1/rt/matches/start",
        json={
            "villain_id": VILLAIN,
            "difficulty_id": "STANDARD",
            "heroes": [
                {"hero_id": HERO, "tier": 0, "side": SIDE},
                {"hero_id": HERO, "tier": 0, "side": SIDE},
            ],
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 422
    assert "exactly 1" in response.json()["detail"] or response.json()["detail"]


async def test_finish_rejects_a_replay_whose_tier_changed_after_start(
    client: AsyncClient,
) -> None:
    """A valid tier is not enough: it must be the tier the server authorized at start."""
    player = await _register(client, "RtTierSwap")
    started = await _start(client, player["token"])
    replay, state, duration_ms = _play(started["seed"], tier=3)

    response = await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json={
            "session_token": started["session_token"],
            "replay": replay,
            "engine_version": "1.0.0",
            "claimed_duration_ms": duration_ms,
            **_claim(state),
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 422
    assert response.json()["detail"]["reasons"] == ["replay_setup_mismatch"]


async def test_start_repairs_a_profile_the_contract_no_longer_allows(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    from app.repositories.sql import SqlProgressionRepository

    player = await _register(client, "RtStaleProfile")
    async with session_factory() as session:
        row = await SqlProgressionRepository(session).get_or_create(uuid.UUID(player["player_id"]))
        row.profile = {"coins": 5, "heroes": [], "task_progress": {}, "tasks_claimed": []}
        await session.commit()

    started = await _start(client, player["token"])
    profile = await client.get("/api/v1/progression", headers=_auth(player["token"]))

    assert started["seed"] >= 0
    assert profile.json()["revision"] == 1
    assert profile.json()["profile"]["coins"] == RULES["progression"]["starting_coins"]


async def test_a_verified_run_is_ranked_and_credited(client: AsyncClient) -> None:
    player = await _register(client, "RtWinner")
    started = await _start(client, player["token"])
    replay, state, duration_ms = await _play_and_wait(started)
    assert state.status == "won"

    response = await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json={
            "session_token": started["session_token"],
            "replay": replay,
            "engine_version": "1.0.0",
            "claimed_duration_ms": duration_ms,
            **_claim(state),
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["verification_status"] == "verified"
    assert body["flag_reasons"] == []
    assert body["score"] == _claim(state)["claimed_score"]
    assert body["progression"] is not None
    assert body["reward"]["coins"] > 0
    assert body["barons_defeated"] == [VILLAIN]

    profile = await client.get("/api/v1/progression", headers=_auth(player["token"]))
    assert profile.json()["profile"] == body["progression"]
    assert profile.json()["revision"] == body["progression_revision"]
    assert profile.json()["barons_defeated"] == [VILLAIN]

    board = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": "STANDARD"},
    )
    assert any(entry["match_id"] == started["match_id"] for entry in board.json()["entries"])


async def test_a_spoofed_run_is_recorded_but_not_ranked_or_credited(client: AsyncClient) -> None:
    player = await _register(client, "RtSpoofer")
    started = await _start(client, player["token"])
    replay, state, duration_ms = await _play_and_wait(started)
    claim = _claim(state)
    claim["claimed_score"] += 5000

    response = await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json={
            "session_token": started["session_token"],
            "replay": replay,
            "engine_version": "1.0.0",
            "claimed_duration_ms": duration_ms,
            **claim,
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["verification_status"] == "flagged"
    assert "score_mismatch" in body["flag_reasons"]
    # The server's number, not the client's.
    assert body["score"] == _claim(state)["claimed_score"]
    assert body["progression"] is None

    board = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": "STANDARD"},
    )
    assert all(entry["match_id"] != started["match_id"] for entry in board.json()["entries"])


async def test_a_finish_cannot_be_submitted_twice(client: AsyncClient) -> None:
    player = await _register(client, "RtDouble")
    started = await _start(client, player["token"])
    replay, state, duration_ms = await _play_and_wait(started)
    body = {
        "session_token": started["session_token"],
        "replay": replay,
        "engine_version": "1.0.0",
        "claimed_duration_ms": duration_ms,
        **_claim(state),
    }

    first = await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json=body,
        headers=_auth(player["token"]),
    )
    assert first.status_code == 200

    second = await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json=body,
        headers=_auth(player["token"]),
    )
    assert second.status_code == 409


async def test_a_verified_fight_retries_when_another_device_wins_the_profile_write(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A concurrent profile write must not rank a match while losing its reward."""
    from app.repositories.sql import SqlProgressionRepository

    original = SqlProgressionRepository.save_profile
    attempts = 0

    async def lose_once(self: SqlProgressionRepository, **kwargs: Any) -> int | None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return None
        return await original(self, **kwargs)

    monkeypatch.setattr(SqlProgressionRepository, "save_profile", lose_once)
    player = await _register(client, "RtConcurrentWrite")
    started = await _start(client, player["token"])
    replay, state, duration_ms = await _play_and_wait(started)

    response = await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json={
            "session_token": started["session_token"],
            "replay": replay,
            "engine_version": "1.0.0",
            "claimed_duration_ms": duration_ms,
            **_claim(state),
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 200, response.text
    assert attempts == 2
    assert response.json()["verification_status"] == "verified"
    assert response.json()["reward"]["coins"] > 0


async def test_a_player_cannot_finish_another_players_match(client: AsyncClient) -> None:
    player = await _register(client, "RtIntruder2")
    owner = await _register(client, "RtOwner2")
    started = await _start(client, owner["token"])
    replay, state, duration_ms = _play(started["seed"])

    response = await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json={
            "session_token": started["session_token"],
            "replay": replay,
            "engine_version": "1.0.0",
            "claimed_duration_ms": duration_ms,
            **_claim(state),
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 404


async def test_a_turn_based_replay_is_refused_by_the_real_time_endpoint(
    client: AsyncClient,
) -> None:
    player = await _register(client, "RtWrongFormat")
    started = await _start(client, player["token"])

    response = await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json={
            "session_token": started["session_token"],
            "replay": "swb1|whatever|else",
            "engine_version": "1.0.0",
            "claimed_score": 0,
            "claimed_rank": "C",
            "claimed_turns": 0,
            "claimed_duration_ms": 1000,
        },
        headers=_auth(player["token"]),
    )

    assert response.status_code == 422


async def test_the_stored_replay_round_trips(client: AsyncClient) -> None:
    """What the server kept is the same replay the client sent, decodable again."""
    player = await _register(client, "RtStored")
    started = await _start(client, player["token"])
    replay, state, duration_ms = await _play_and_wait(started)

    await client.post(
        f"/api/v1/rt/matches/{started['match_id']}/finish",
        json={
            "session_token": started["session_token"],
            "replay": replay,
            "engine_version": "1.0.0",
            "claimed_duration_ms": duration_ms,
            **_claim(state),
        },
        headers=_auth(player["token"]),
    )

    stored = await client.get(f"/api/v1/replays/{started['match_id']}")
    assert stored.status_code == 200
    payload = stored.json()
    assert payload["engine_version"] == "1.0.0"
    assert payload["seed"] == started["seed"]
    assert payload["villain_id"] == VILLAIN
    # The stored actions are the decoded form of the exact replay the client sent.
    assert payload["actions"] == [
        {"tick": entry["tick"], "action": entry["action"]}
        for entry in decode_rt_replay(replay).actions
    ]


# --- Helpers ----------------------------------------------------------------


def rt_matches_seed_max() -> int:
    from app.api.v1 import rt_matches

    return rt_matches.SEED_MAX


def _token(seed: int, *, match_id: str = "m1", player_id: str = "p1") -> str:
    from app.security.signing import sign_session_token

    now = datetime.now(UTC)
    return sign_session_token(
        secret="[REDACTED]",
        match_id=match_id,
        player_id=player_id,
        seed=seed,
        rules_version=str(RULES["contract_version"]),
        issued_at=now,
        ttl_seconds=3600,
    )


def _unused(_: uuid.UUID) -> None:
    """Kept so the uuid import documents that match ids are UUIDs."""
