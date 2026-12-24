"""Repository layer against a real (SQLite) database."""

from __future__ import annotations

import uuid

from app.repositories.sql import (
    SqlMatchRepository,
    SqlPlayerRepository,
    SqlProgressionRepository,
)
from app.services.tokens import hash_token
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker


async def test_player_create_and_lookups(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        repo = SqlPlayerRepository(session)
        digest = hash_token("token-abc")
        created = await repo.create(display_name="Tester", token_sha256=digest)
        await session.commit()

        assert await repo.get_by_id(created.id) is not None
        assert await repo.get_by_token_sha256(digest) is not None
        assert await repo.get_by_token_sha256("0" * 64) is None
        assert await repo.get_by_id(uuid.uuid4()) is None


async def test_progression_get_or_create_is_idempotent(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        player = await SqlPlayerRepository(session).create(
            display_name="Prog", token_sha256=hash_token("token-prog")
        )
        repo = SqlProgressionRepository(session)

        first = await repo.get_or_create(player.id)
        await session.commit()
        second = await repo.get_or_create(player.id)

        assert first.id == second.id
        assert first.hero_tiers == {}


async def test_match_create_and_leaderboard_filters_unverified(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        player = await SqlPlayerRepository(session).create(
            display_name="Matcher", token_sha256=hash_token("token-match")
        )
        repo = SqlMatchRepository(session)

        await repo.create(
            player_id=player.id,
            villain_id="ultron_prime",
            hero_ids=["iron_man_mk85"],
            difficulty_id="STANDARD",
            score=9000,
            rank="B",
            turns_taken=8,
            clear_ms=180000,
            verified=True,
            signature="sig-1",
        )
        await repo.create(
            player_id=player.id,
            villain_id="ultron_prime",
            hero_ids=["iron_man_mk85"],
            difficulty_id="STANDARD",
            score=99999,
            rank="S+",
            turns_taken=1,
            clear_ms=61000,
            verified=False,
            signature="sig-2",
        )
        await session.commit()

        board = await repo.leaderboard(
            villain_id="ultron_prime", difficulty_id="STANDARD", limit=10
        )

    assert len(board) == 1
    assert board[0].score == 9000


async def test_leaderboard_orders_by_score_descending(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        player = await SqlPlayerRepository(session).create(
            display_name="Order", token_sha256=hash_token("token-order")
        )
        repo = SqlMatchRepository(session)
        for index, score in enumerate([5000, 12000, 8000]):
            await repo.create(
                player_id=player.id,
                villain_id="baron_mordo",
                hero_ids=["thor_stormbreaker"],
                difficulty_id="HEROIC",
                score=score,
                rank="C",
                turns_taken=10,
                clear_ms=200000,
                verified=True,
                signature=f"sig-{index}",
            )
        await session.commit()

        board = await repo.leaderboard(villain_id="baron_mordo", difficulty_id="HEROIC", limit=10)

    assert [m.score for m in board] == [12000, 8000, 5000]


async def test_attach_replay_and_json_round_trip(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        player = await SqlPlayerRepository(session).create(
            display_name="Replay", token_sha256=hash_token("token-replay")
        )
        repo = SqlMatchRepository(session)
        match = await repo.create(
            player_id=player.id,
            villain_id="god_emperor_doom",
            hero_ids=["doctor_strange", "captain_america"],
            difficulty_id="INCURSION",
            score=21000,
            rank="S+",
            turns_taken=15,
            clear_ms=400000,
            verified=True,
            signature="sig-doom",
        )
        await repo.attach_replay(
            match_id=match.id,
            engine_version="0.2.0",
            seed=42,
            payload={"turns": [{"actor": "doctor_strange", "ability": "bolt_of_balthakk"}]},
        )
        await session.commit()

        loaded = await repo.get_by_id(match.id)

    assert loaded is not None
    assert loaded.hero_ids == {"ids": ["doctor_strange", "captain_america"]}
    assert loaded.replay is not None
    assert loaded.replay.seed == 42
    assert loaded.replay.payload["turns"][0]["ability"] == "bolt_of_balthakk"


async def test_touch_last_seen(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    from datetime import UTC, datetime

    async with session_factory() as session:
        repo = SqlPlayerRepository(session)
        player = await repo.create(display_name="Seen", token_sha256=hash_token("token-seen"))
        await session.commit()

        now = datetime.now(UTC)
        await repo.touch_last_seen(player.id, now=now)
        await session.commit()

        reloaded = await repo.get_by_id(player.id)

    assert reloaded is not None
    assert reloaded.last_seen_at is not None
