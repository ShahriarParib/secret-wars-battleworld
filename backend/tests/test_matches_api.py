"""Match lifecycle API: start, finish, verification outcomes and double submits.

These run against the real application and a real (SQLite) database, so they exercise
the conditional update that makes a concurrent double submit return 409, not a mock of
it. The replays are played by the engine (see ``support_runs``), so a "valid" finish is
a run the server genuinely re-simulates.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from app.models.db import Match
from app.observability.anticheat import ANTICHEAT_FLAGS, MATCH_VERIFICATIONS
from app.repositories.sql import SqlMatchRepository, SqlPlayerRepository, SqlProgressionRepository
from app.services import sim_engine
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from tests.support_runs import BARON_IDS, PARTY, encoded_run

VILLAIN = "ultron_prime"
DIFFICULTY = "STANDARD"
SEED = 2024


async def _register(client: AsyncClient, name: str = "Tester") -> dict[str, str]:
    response = await client.post("/api/v1/players/register", json={"display_name": name})
    assert response.status_code == 201, response.text
    token = response.json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _start_body(villain_id: str = VILLAIN, difficulty_id: str = DIFFICULTY) -> dict[str, Any]:
    return {
        "villain_id": villain_id,
        "difficulty_id": difficulty_id,
        "heroes": [{"hero_id": hero_id, "tier": tier} for hero_id, tier in PARTY],
    }


def _finish_body(
    token: str,
    *,
    villain_id: str = VILLAIN,
    seed: int = SEED,
    duration_ms: int = 600_000,
) -> dict[str, Any]:
    encoded, _replay, state = encoded_run(villain_id, DIFFICULTY, seed)
    scored = sim_engine.score_fight(state)
    return {
        "session_token": token,
        "replay": encoded,
        "engine_version": "0.2.0",
        "claimed_score": int(scored["score"]),
        "claimed_rank": str(scored["rank"]),
        "claimed_turns": int(state.turn),
        "claimed_duration_ms": duration_ms,
    }


async def _start(
    client: AsyncClient,
    headers: dict[str, str],
    villain_id: str = VILLAIN,
    difficulty_id: str = DIFFICULTY,
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/matches/start", json=_start_body(villain_id, difficulty_id), headers=headers
    )
    assert response.status_code == 201, response.text
    body: dict[str, Any] = response.json()
    return body


async def _grant_all_barons(
    session_factory: async_sessionmaker[AsyncSession], player_token: str
) -> None:
    """Mark every Baron defeated for a player, so Doomstadt opens."""
    from app.services.tokens import hash_token

    async with session_factory() as session:
        player = await SqlPlayerRepository(session).get_by_token_sha256(hash_token(player_token))
        assert player is not None
        progression = await SqlProgressionRepository(session).get_or_create(player.id)
        progression.barons_defeated = {"ids": list(BARON_IDS)}
        await session.commit()


def _token_of(headers: dict[str, str]) -> str:
    return headers["Authorization"].removeprefix("Bearer ")


@pytest.fixture(autouse=True)
def _plausible_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Backdate ``started_at`` so a clear time is possible within the test's lifetime.

    A real run takes minutes; a test finishes in milliseconds, so every duration would
    trip the wall-clock check. Backdating at the repository boundary keeps the endpoint
    and the verifier untouched while giving the tests a run that could actually have
    happened.
    """
    original = SqlMatchRepository.start_in_progress

    async def start_in_progress(self: SqlMatchRepository, **kwargs: Any) -> Match:
        kwargs["started_at"] = kwargs["started_at"] - timedelta(minutes=15)
        return await original(self, **kwargs)

    monkeypatch.setattr(SqlMatchRepository, "start_in_progress", start_in_progress)


# --- Start ------------------------------------------------------------------


async def test_start_requires_authentication(client: AsyncClient) -> None:
    response = await client.post("/api/v1/matches/start", json=_start_body())

    assert response.status_code == 401


async def test_start_opens_a_match_and_issues_a_token(client: AsyncClient) -> None:
    headers = await _register(client)

    body = await _start(client, headers)

    assert uuid.UUID(body["match_id"])
    assert 0 <= body["seed"] <= 0xFFFFFFFF
    assert body["rules_version"] == "1.0.0"
    assert body["session_token"].startswith("swb1.")
    assert body["expires_at"]


async def test_start_issues_a_fresh_seed_each_time(client: AsyncClient) -> None:
    headers = await _register(client)

    seeds = {(await _start(client, headers))["seed"] for _ in range(5)}

    # Collision-free in practice; the point is that the client does not choose.
    assert len(seeds) == 5


async def test_start_rejects_an_unknown_villain(client: AsyncClient) -> None:
    headers = await _register(client)

    response = await client.post(
        "/api/v1/matches/start", json=_start_body("not_a_villain"), headers=headers
    )

    assert response.status_code == 422
    assert "Unknown villain" in response.json()["detail"]


async def test_start_rejects_an_unknown_difficulty(client: AsyncClient) -> None:
    headers = await _register(client)

    response = await client.post(
        "/api/v1/matches/start", json=_start_body(difficulty_id="MYTHIC"), headers=headers
    )

    assert response.status_code == 422


async def test_start_rejects_an_unknown_hero(client: AsyncClient) -> None:
    headers = await _register(client)
    body = _start_body()
    body["heroes"][0]["hero_id"] = "not_a_hero"

    response = await client.post("/api/v1/matches/start", json=body, headers=headers)

    assert response.status_code == 422


async def test_start_rejects_an_impossible_tier(client: AsyncClient) -> None:
    headers = await _register(client)
    body = _start_body()
    body["heroes"][0]["tier"] = 9

    response = await client.post("/api/v1/matches/start", json=body, headers=headers)

    assert response.status_code == 422


async def test_start_rejects_an_empty_party(client: AsyncClient) -> None:
    headers = await _register(client)
    body = _start_body()
    body["heroes"] = []

    response = await client.post("/api/v1/matches/start", json=body, headers=headers)

    assert response.status_code == 422


async def test_start_rejects_doom_before_four_barons(client: AsyncClient) -> None:
    headers = await _register(client)

    response = await client.post(
        "/api/v1/matches/start", json=_start_body("god_emperor_doom"), headers=headers
    )

    assert response.status_code == 403
    assert response.json()["detail"] == "Doomstadt is sealed until all four Barons fall."


async def test_start_allows_doom_after_four_barons(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = await _register(client)
    await _grant_all_barons(session_factory, _token_of(headers))

    body = await _start(client, headers, villain_id="god_emperor_doom")

    assert body["rules_version"] == "1.0.0"


async def test_start_persists_an_in_progress_match(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = await _register(client)
    body = await _start(client, headers)

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(body["match_id"]))

    assert match is not None
    assert match.status == "in_progress"
    assert match.verification_status == "pending"
    assert match.seed == body["seed"]
    assert match.score is None
    assert match.claimed_score is None
    assert match.started_at is not None


async def test_start_is_rate_limited(client: AsyncClient) -> None:
    headers = await _register(client)
    # The test settings default to 30 starts a minute; the 31st must be refused.
    for _ in range(30):
        assert (
            await client.post("/api/v1/matches/start", json=_start_body(), headers=headers)
        ).status_code == 201

    response = await client.post("/api/v1/matches/start", json=_start_body(), headers=headers)

    assert response.status_code == 429
    assert response.headers["Retry-After"]


# --- Finish: the happy path -------------------------------------------------


async def test_a_valid_run_is_verified(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish",
        json=_finish_body(started["session_token"], seed=started["seed"]),
        headers=headers,
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["verification_status"] == "verified"
    assert body["flag_reasons"] == []
    assert body["score"] is not None
    assert body["rank"] in {"S+", "S", "A", "B", "C"}
    assert body["turns_taken"] > 0


async def test_a_verified_run_persists_its_result_and_replay(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )
    assert response.status_code == 200, response.text

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(started["match_id"]))

    assert match is not None
    assert match.status == "completed"
    assert match.verified is True
    assert match.verification_status == "verified"
    assert match.score == response.json()["score"]
    assert match.claimed_score == body["claimed_score"]
    assert match.clear_ms == body["claimed_duration_ms"]
    assert match.replay is not None
    assert match.replay.seed == started["seed"]
    assert match.replay.payload_gzip
    assert match.replay.payload["villain_id"] == VILLAIN


async def test_a_verified_baron_credits_progression(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = await _register(client)
    started = await _start(client, headers)

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish",
        json=_finish_body(started["session_token"], seed=started["seed"]),
        headers=headers,
    )
    assert response.status_code == 200, response.text

    from app.services.tokens import hash_token

    async with session_factory() as session:
        player = await SqlPlayerRepository(session).get_by_token_sha256(
            hash_token(_token_of(headers))
        )
        assert player is not None
        progression = await SqlProgressionRepository(session).get_or_create(player.id)

    assert progression.barons_defeated == {"ids": [VILLAIN]}
    assert progression.relics["ids"]


async def test_a_verified_doom_run_does_not_credit_a_baron(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = await _register(client)
    await _grant_all_barons(session_factory, _token_of(headers))
    started = await _start(client, headers, villain_id="god_emperor_doom")

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish",
        json=_finish_body(
            started["session_token"], villain_id="god_emperor_doom", seed=started["seed"]
        ),
        headers=headers,
    )
    assert response.status_code == 200, response.text

    from app.services.tokens import hash_token

    async with session_factory() as session:
        player = await SqlPlayerRepository(session).get_by_token_sha256(
            hash_token(_token_of(headers))
        )
        assert player is not None
        progression = await SqlProgressionRepository(session).get_or_create(player.id)

    # The granted list is untouched: Doom is not a Baron, so a Doom clear adds nothing.
    assert progression.barons_defeated == {"ids": list(BARON_IDS)}
    assert "god_emperor_doom" not in progression.barons_defeated["ids"]


# --- Finish: flagged runs ---------------------------------------------------


async def test_a_spoofed_score_is_flagged(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body["claimed_score"] = 999_999

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )

    assert response.status_code == 200, response.text
    result = response.json()
    assert result["verification_status"] == "flagged"
    assert "score_mismatch" in result["flag_reasons"]
    # The persisted score is the engine's, never the claim.
    assert result["score"] != 999_999

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(started["match_id"]))

    assert match is not None
    assert match.verified is False
    assert match.verification_status == "flagged"
    assert match.claimed_score == 999_999
    assert "score_mismatch" in match.flag_reasons["reasons"]


async def test_an_impossible_clear_time_is_flagged(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish",
        json=_finish_body(started["session_token"], seed=started["seed"], duration_ms=1_000),
        headers=headers,
    )

    assert response.status_code == 200, response.text
    assert response.json()["verification_status"] == "flagged"
    assert "clear_too_fast" in response.json()["flag_reasons"]


async def test_a_flagged_run_is_absent_from_the_leaderboard(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body["claimed_score"] = 999_999
    await client.post(f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers)

    board = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY},
    )

    assert board.status_code == 200
    assert board.json()["entries"] == []


async def test_a_flagged_run_has_no_public_replay(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body["claimed_score"] = 999_999
    await client.post(f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers)

    response = await client.get(f"/api/v1/replays/{started['match_id']}")

    assert response.status_code == 404


# --- Finish: rejections -----------------------------------------------------


async def test_a_tampered_token_is_rejected(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    prefix, payload, mac = body["session_token"].split(".")
    body["session_token"] = f"{prefix}.{payload}.{'A' if mac[0] != 'A' else 'B'}{mac[1:]}"

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )

    assert response.status_code == 401
    assert response.json()["detail"]["reasons"] == ["token_invalid"]


async def test_a_token_for_another_match_is_rejected(client: AsyncClient) -> None:
    headers = await _register(client)
    first = await _start(client, headers)
    second = await _start(client, headers)
    body = _finish_body(first["session_token"], seed=first["seed"])
    body["session_token"] = second["session_token"]

    response = await client.post(
        f"/api/v1/matches/{first['match_id']}/finish", json=body, headers=headers
    )

    assert response.status_code == 401
    assert "token_binding_mismatch" in response.json()["detail"]["reasons"]


async def test_a_replay_with_a_different_seed_is_rejected(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"] + 1)

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )

    assert response.status_code == 422
    assert "replay_setup_mismatch" in response.json()["detail"]["reasons"]


async def test_an_undecodable_replay_is_rejected(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body["replay"] = "not-a-replay"

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )

    assert response.status_code == 422
    assert "replay_invalid" in response.json()["detail"]["reasons"]


async def test_a_rejected_submission_leaves_the_match_open(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body["replay"] = "not-a-replay"
    await client.post(f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers)

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(started["match_id"]))

    assert match is not None
    assert match.status == "in_progress"
    assert match.score is None


async def test_an_oversized_replay_is_refused(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body["replay"] = "x" * (64 * 1024 + 1)

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )

    assert response.status_code == 413


async def test_finishing_an_unknown_match_is_404(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)

    response = await client.post(
        f"/api/v1/matches/{uuid.uuid4()}/finish",
        json=_finish_body(started["session_token"], seed=started["seed"]),
        headers=headers,
    )

    assert response.status_code == 404


async def test_finishing_another_players_match_is_404(client: AsyncClient) -> None:
    owner = await _register(client, "Owner")
    started = await _start(client, owner)
    intruder = await _register(client, "Intruder")

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish",
        json=_finish_body(started["session_token"], seed=started["seed"]),
        headers=intruder,
    )

    assert response.status_code == 404


async def test_finish_requires_authentication(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish",
        json=_finish_body(started["session_token"], seed=started["seed"]),
    )

    assert response.status_code == 401


async def test_finish_is_rate_limited(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])

    # The test settings default to 10 finishes a minute. Rejections leave the match
    # open, so the same match can be resubmitted until the limiter refuses.
    statuses = []
    for _ in range(11):
        response = await client.post(
            f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
        )
        statuses.append(response.status_code)

    assert statuses[-1] == 429
    assert statuses[0] == 200


# --- Finish: double submit --------------------------------------------------


async def test_a_second_submit_of_the_same_match_is_409(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])

    first = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )
    second = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )

    assert first.status_code == 200
    assert second.status_code == 409
    assert second.json()["detail"] == "Match already finished"


async def test_a_second_submit_does_not_overwrite_the_first_result(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    first = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )
    assert first.status_code == 200

    await client.post(f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers)

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(started["match_id"]))

    assert match is not None
    assert match.score == first.json()["score"]
    # Exactly one replay row: the loser of the race wrote nothing.
    assert match.replay is not None


async def test_concurrent_submits_produce_exactly_one_result(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """The conditional UPDATE is what makes this safe; fire both at once."""
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])

    responses = await asyncio.gather(
        *(
            client.post(f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers)
            for _ in range(4)
        )
    )

    statuses = sorted(response.status_code for response in responses)
    assert statuses == [200, 409, 409, 409]

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(started["match_id"]))

    assert match is not None
    assert match.status == "completed"
    assert match.verification_status == "verified"


async def test_a_rejected_then_valid_submit_still_verifies(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    bad = _finish_body(started["session_token"], seed=started["seed"])
    bad["replay"] = "not-a-replay"

    rejected = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=bad, headers=headers
    )
    good = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish",
        json=_finish_body(started["session_token"], seed=started["seed"]),
        headers=headers,
    )

    assert rejected.status_code == 422
    assert good.status_code == 200
    assert good.json()["verification_status"] == "verified"


# --- Observability ----------------------------------------------------------


async def test_verification_metrics_record_the_outcome(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body["claimed_score"] = 999_999

    before = MATCH_VERIFICATIONS.labels("flagged")._value.get()
    flags_before = ANTICHEAT_FLAGS.labels("score_mismatch")._value.get()
    await client.post(f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers)

    assert MATCH_VERIFICATIONS.labels("flagged")._value.get() == before + 1
    assert ANTICHEAT_FLAGS.labels("score_mismatch")._value.get() == flags_before + 1


async def test_a_rejection_increments_its_reason(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body["replay"] = "not-a-replay"
    before = ANTICHEAT_FLAGS.labels("replay_invalid")._value.get()

    await client.post(f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers)

    assert ANTICHEAT_FLAGS.labels("replay_invalid")._value.get() == before + 1


# --- Repository-level conditional write -------------------------------------


async def test_the_conditional_update_matches_only_an_in_progress_row(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        player = await SqlPlayerRepository(session).create(
            display_name="Race", token_sha256="race-token-digest"
        )
        repo = SqlMatchRepository(session)
        match = await repo.start_in_progress(
            player_id=player.id,
            villain_id=VILLAIN,
            hero_ids=[hero_id for hero_id, _tier in PARTY],
            difficulty_id=DIFFICULTY,
            seed=SEED,
            started_at=datetime.now(UTC),
        )
        await session.commit()

        kwargs: dict[str, Any] = {
            "match_id": match.id,
            "player_id": player.id,
            "score": 100,
            "rank": "C",
            "turns_taken": 10,
            "clear_ms": 300_000,
            "signature": "sig",
            "claimed_score": 100,
            "verification_status": "verified",
            "verified": True,
            "flag_reasons": {"reasons": []},
            "engine_version": "0.2.0",
            "seed": SEED,
            "replay_payload": {"actions": []},
            "replay_gzip": b"",
        }

        first = await repo.finish(**kwargs)
        second = await repo.finish(**kwargs)

    assert first is not None
    assert second is None


async def test_the_conditional_update_rejects_another_player(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        owner = await SqlPlayerRepository(session).create(
            display_name="Owner", token_sha256="owner-token-digest"
        )
        other = await SqlPlayerRepository(session).create(
            display_name="Other", token_sha256="other-token-digest"
        )
        repo = SqlMatchRepository(session)
        match = await repo.start_in_progress(
            player_id=owner.id,
            villain_id=VILLAIN,
            hero_ids=[hero_id for hero_id, _tier in PARTY],
            difficulty_id=DIFFICULTY,
            seed=SEED,
            started_at=datetime.now(UTC),
        )
        await session.commit()

        result = await repo.finish(
            match_id=match.id,
            player_id=other.id,
            score=100,
            rank="C",
            turns_taken=10,
            clear_ms=300_000,
            signature="sig",
            claimed_score=100,
            verification_status="verified",
            verified=True,
            flag_reasons={"reasons": []},
            engine_version="0.2.0",
            seed=SEED,
            replay_payload={"actions": []},
            replay_gzip=b"",
        )

    assert result is None


async def test_leaderboard_query_excludes_flagged_rows(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        player = await SqlPlayerRepository(session).create(
            display_name="Board", token_sha256="board-token-digest"
        )
        repo = SqlMatchRepository(session)
        for index, status in enumerate(["verified", "flagged", "rejected"]):
            match = await repo.start_in_progress(
                player_id=player.id,
                villain_id=VILLAIN,
                hero_ids=[hero_id for hero_id, _tier in PARTY],
                difficulty_id=DIFFICULTY,
                seed=SEED + index,
                started_at=datetime.now(UTC),
            )
            await repo.finish(
                match_id=match.id,
                player_id=player.id,
                score=1000 + index,
                rank="C",
                turns_taken=10,
                clear_ms=300_000,
                signature="sig",
                claimed_score=1000 + index,
                verification_status=status,
                verified=status == "verified",
                flag_reasons={"reasons": []},
                engine_version="0.2.0",
                seed=SEED + index,
                replay_payload={"actions": []},
                replay_gzip=b"",
            )
        await session.commit()

        board = await repo.leaderboard(villain_id=VILLAIN, difficulty_id=DIFFICULTY, limit=10)

    assert [entry.score for entry in board] == [1000]


async def test_get_many_skips_unknown_ids(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        player = await SqlPlayerRepository(session).create(
            display_name="Many", token_sha256="many-token-digest"
        )
        repo = SqlMatchRepository(session)
        match = await repo.start_in_progress(
            player_id=player.id,
            villain_id=VILLAIN,
            hero_ids=[hero_id for hero_id, _tier in PARTY],
            difficulty_id=DIFFICULTY,
            seed=SEED,
            started_at=datetime.now(UTC),
        )
        await session.commit()

        found = await repo.get_many([match.id, uuid.uuid4()])
        none_found = await repo.get_many([])

    assert [entry.id for entry in found] == [match.id]
    assert none_found == []


# --- Wall clock -------------------------------------------------------------


async def test_a_start_time_in_the_future_still_bounds_the_duration(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """A naive SQLite timestamp is read as UTC, not as local time."""
    headers = await _register(client)
    started = await _start(client, headers)

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(started["match_id"]))
        assert match is not None
        match.started_at = datetime.now(UTC) + timedelta(hours=1)
        await session.commit()

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish",
        json=_finish_body(started["session_token"], seed=started["seed"]),
        headers=headers,
    )

    assert response.status_code == 200, response.text
    # A start time in the future makes every duration impossible.
    assert "clear_exceeds_wall_clock" in response.json()["flag_reasons"]


def test_match_model_result_columns_are_nullable() -> None:
    """An in-progress match has no result, so the ORM must allow null."""
    assert Match.__table__.c.score.nullable is True
    assert Match.__table__.c.rank.nullable is True
    assert Match.__table__.c.turns_taken.nullable is True
    assert Match.__table__.c.clear_ms.nullable is True
    assert Match.__table__.c.signature.nullable is True
    assert Match.__table__.c.seed.nullable is True


@pytest.mark.parametrize(
    "field",
    ["claimed_score", "claimed_rank", "claimed_turns", "claimed_duration_ms"],
)
async def test_finish_rejects_a_negative_claim(client: AsyncClient, field: str) -> None:
    headers = await _register(client)
    started = await _start(client, headers)
    body = _finish_body(started["session_token"], seed=started["seed"])
    body[field] = -1

    response = await client.post(
        f"/api/v1/matches/{started['match_id']}/finish", json=body, headers=headers
    )

    assert response.status_code == 422
