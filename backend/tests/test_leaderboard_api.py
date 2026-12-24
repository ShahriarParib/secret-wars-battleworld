"""Leaderboard reads, the realtime stream and replay publication.

The stream tests use the in-memory store the test application wires up, which is the
same fan-out path the API takes when Redis is unavailable. They assert on the wire
format (``event:``/``data:`` frames, heartbeat comments) rather than on the store's
internals, so the SSE contract is what is under test.
"""

from __future__ import annotations

import asyncio
import gzip
import json
import uuid
from collections.abc import AsyncGenerator, AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from app.api.v1.leaderboard import (
    LeaderboardEntry,
    _load_entries,
    leaderboard_events,
)
from app.cache.leaderboard import (
    CHANNEL,
    MAX_MEMBERS,
    InMemoryLeaderboardStore,
    RedisLeaderboardStore,
    board_key,
    build_leaderboard_store,
)
from app.cache.memory_adapter import MemoryCacheAdapter
from app.models.db import Match
from app.repositories.sql import SqlMatchRepository, SqlPlayerRepository
from app.services import sim_engine
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from tests.support_runs import PARTY, encoded_run

VILLAIN = "ultron_prime"
DIFFICULTY = "STANDARD"


async def _register(client: AsyncClient, name: str = "Boarder") -> dict[str, str]:
    response = await client.post("/api/v1/players/register", json={"display_name": name})
    assert response.status_code == 201, response.text
    return {"Authorization": f"Bearer {response.json()['token']}"}


def _start_body(villain_id: str = VILLAIN) -> dict[str, Any]:
    return {
        "villain_id": villain_id,
        "difficulty_id": DIFFICULTY,
        "heroes": [{"hero_id": hero_id, "tier": tier} for hero_id, tier in PARTY],
    }


async def _play_and_finish(
    client: AsyncClient,
    headers: dict[str, str],
    *,
    villain_id: str = VILLAIN,
    spoof_score: int | None = None,
) -> dict[str, Any]:
    started = await client.post(
        "/api/v1/matches/start", json=_start_body(villain_id), headers=headers
    )
    assert started.status_code == 201, started.text
    body = started.json()

    encoded, _replay, state = encoded_run(villain_id, DIFFICULTY, body["seed"])
    scored = sim_engine.score_fight(state)
    finish = {
        "session_token": body["session_token"],
        "replay": encoded,
        "engine_version": "0.2.0",
        "claimed_score": spoof_score if spoof_score is not None else int(scored["score"]),
        "claimed_rank": str(scored["rank"]),
        "claimed_turns": int(state.turn),
        "claimed_duration_ms": 600_000,
    }
    response = await client.post(
        f"/api/v1/matches/{body['match_id']}/finish", json=finish, headers=headers
    )
    assert response.status_code == 200, response.text
    return {**body, "finish": response.json()}


@pytest.fixture(autouse=True)
def _plausible_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Backdate ``started_at`` so a clear time is possible within the test's lifetime."""
    original = SqlMatchRepository.start_in_progress

    async def start_in_progress(self: SqlMatchRepository, **kwargs: Any) -> Match:
        kwargs["started_at"] = kwargs["started_at"] - timedelta(minutes=15)
        return await original(self, **kwargs)

    monkeypatch.setattr(SqlMatchRepository, "start_in_progress", start_in_progress)


# --- Reads ------------------------------------------------------------------


async def test_an_empty_board_returns_no_entries(client: AsyncClient) -> None:
    response = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY},
    )

    assert response.status_code == 200
    assert response.json() == {
        "villain_id": VILLAIN,
        "difficulty_id": DIFFICULTY,
        "entries": [],
    }


async def test_a_verified_run_appears_on_the_board(client: AsyncClient) -> None:
    headers = await _register(client)
    played = await _play_and_finish(client, headers)

    response = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY},
    )

    assert response.status_code == 200
    entries = response.json()["entries"]
    assert len(entries) == 1
    assert entries[0]["match_id"] == played["match_id"]
    assert entries[0]["position"] == 1
    assert entries[0]["score"] == played["finish"]["score"]
    assert entries[0]["display_name"] == "Boarder"


async def test_entries_are_ordered_by_score_descending(client: AsyncClient) -> None:
    for index, name in enumerate(["First", "Second", "Third"]):
        headers = await _register(client, name)
        await _play_and_finish(
            client, headers, villain_id=("ultron_prime", "baron_mordo")[index % 2]
        )

    # Only the Ultron runs share a board; fetch it.
    response = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY},
    )

    entries = response.json()["entries"]
    scores = [entry["score"] for entry in entries]
    assert scores == sorted(scores, reverse=True)
    assert [entry["position"] for entry in entries] == list(range(1, len(entries) + 1))


async def test_a_flagged_run_is_excluded(client: AsyncClient) -> None:
    headers = await _register(client)
    await _play_and_finish(client, headers, spoof_score=999_999)

    response = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY},
    )

    assert response.json()["entries"] == []


async def test_boards_are_separated_by_villain_and_difficulty(client: AsyncClient) -> None:
    headers = await _register(client)
    await _play_and_finish(client, headers)

    other_villain = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": "baron_mordo", "difficulty_id": DIFFICULTY},
    )
    other_difficulty = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": "HEROIC"},
    )

    assert other_villain.json()["entries"] == []
    assert other_difficulty.json()["entries"] == []


async def test_the_limit_is_honoured(client: AsyncClient) -> None:
    for index in range(3):
        headers = await _register(client, f"Player{index}")
        await _play_and_finish(client, headers)

    response = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY, "limit": 2},
    )

    assert len(response.json()["entries"]) == 2


@pytest.mark.parametrize("limit", [0, -1, 101])
async def test_an_out_of_range_limit_is_rejected(client: AsyncClient, limit: int) -> None:
    response = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY, "limit": limit},
    )

    assert response.status_code == 422


async def test_the_board_needs_no_authentication(client: AsyncClient) -> None:
    response = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY},
    )

    assert response.status_code == 200


async def test_a_missing_villain_parameter_is_rejected(client: AsyncClient) -> None:
    response = await client.get("/api/v1/leaderboard", params={"difficulty_id": DIFFICULTY})

    assert response.status_code == 422


async def test_a_cached_entry_that_was_flagged_later_is_not_served(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """The cache orders ids; the query still decides what is verified."""
    headers = await _register(client)
    played = await _play_and_finish(client, headers)

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(played["match_id"]))
        assert match is not None
        match.verification_status = "flagged"
        match.verified = False
        await session.commit()

    response = await client.get(
        "/api/v1/leaderboard",
        params={"villain_id": VILLAIN, "difficulty_id": DIFFICULTY},
    )

    assert response.json()["entries"] == []


# --- Replays ----------------------------------------------------------------


async def test_a_verified_replay_is_downloadable(client: AsyncClient) -> None:
    headers = await _register(client)
    played = await _play_and_finish(client, headers)

    response = await client.get(f"/api/v1/replays/{played['match_id']}")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/json")
    payload = response.json()
    assert payload["villain_id"] == VILLAIN
    assert payload["difficulty_id"] == DIFFICULTY
    assert payload["seed"] == played["seed"]
    assert payload["actions"]


async def test_a_verified_replay_keeps_the_submitted_bytes_for_audit(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """``payload_gzip`` is the artefact that was verified, kept verbatim."""
    headers = await _register(client)
    played = await _play_and_finish(client, headers)

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(played["match_id"]))
        assert match is not None
        assert match.replay is not None
        stored = match.replay.payload_gzip

    assert stored is not None
    original = gzip.decompress(stored).decode()
    assert original.startswith("swb-replay/1|")
    assert f"|{played['seed']}|" in original


async def test_a_replay_for_an_unfinished_match_is_404(client: AsyncClient) -> None:
    headers = await _register(client)
    started = await client.post("/api/v1/matches/start", json=_start_body(), headers=headers)
    assert started.status_code == 201

    response = await client.get(f"/api/v1/replays/{started.json()['match_id']}")

    assert response.status_code == 404


async def test_a_replay_for_an_unknown_match_is_404(client: AsyncClient) -> None:
    response = await client.get(f"/api/v1/replays/{uuid.uuid4()}")

    assert response.status_code == 404


async def test_a_replay_needs_no_authentication(client: AsyncClient) -> None:
    headers = await _register(client)
    played = await _play_and_finish(client, headers)

    response = await client.get(f"/api/v1/replays/{played['match_id']}")

    assert response.status_code == 200


async def test_a_replay_for_another_players_match_is_still_public(client: AsyncClient) -> None:
    owner = await _register(client, "Owner")
    played = await _play_and_finish(client, owner)
    await _register(client, "Reader")

    response = await client.get(f"/api/v1/replays/{played['match_id']}")

    assert response.status_code == 200


async def test_a_replay_falls_back_to_the_json_payload(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """Rows written before the gzip column existed still serve."""
    headers = await _register(client)
    played = await _play_and_finish(client, headers)

    async with session_factory() as session:
        match = await SqlMatchRepository(session).get_by_id(uuid.UUID(played["match_id"]))
        assert match is not None
        assert match.replay is not None
        match.replay.payload_gzip = None
        await session.commit()

    response = await client.get(f"/api/v1/replays/{played['match_id']}")

    assert response.status_code == 200
    assert response.json()["villain_id"] == VILLAIN


# --- SSE --------------------------------------------------------------------


def _frame_event(frame: bytes) -> str:
    """The ``event:`` name of one SSE frame."""
    return frame.decode().split("\n", 1)[0].removeprefix("event: ")


def _frame_data(frame: bytes) -> dict[str, Any]:
    """The decoded ``data:`` payload of one SSE frame."""
    data: dict[str, Any] = json.loads(frame.decode().split("data: ", 1)[1])
    return data


async def _next_frame(frames: AsyncGenerator[bytes, None], wait_seconds: float = 5.0) -> bytes:
    return await asyncio.wait_for(frames.__anext__(), timeout=wait_seconds)


async def _open_stream(
    app: Any,
    snapshot: list[LeaderboardEntry] | None = None,
    *,
    heartbeat_seconds: float = 0.05,
) -> AsyncGenerator[bytes, None]:
    """Open a live frame generator against the application's store."""
    store = app.state.leaderboard
    return leaderboard_events(
        store=store,
        snapshot=snapshot or [],
        villain_id=VILLAIN,
        difficulty_id=DIFFICULTY,
        is_disconnected=_never_disconnected,
        heartbeat_seconds=heartbeat_seconds,
    )


async def _never_disconnected() -> bool:
    return False


async def _pull(iterator: AsyncIterator[dict[str, Any]]) -> dict[str, Any]:
    """Await the next update, as a coroutine a task can be created from."""
    return await iterator.__anext__()


async def test_the_stream_route_declares_an_unbuffered_event_stream(app: Any) -> None:
    """The route's own headers are asserted through its response object."""
    from app.api.v1.leaderboard import stream_leaderboard
    from starlette.requests import Request

    scope: dict[str, Any] = {
        "type": "http",
        "method": "GET",
        "path": "/api/v1/leaderboard/stream",
        "headers": [],
        "query_string": b"",
        "app": app,
        "state": {},
    }
    request = Request(scope)

    response = await stream_leaderboard(
        request=request,
        store=app.state.leaderboard,
        villain_id=VILLAIN,
        difficulty_id=DIFFICULTY,
        limit=25,
    )

    assert response.media_type == "text/event-stream"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-accel-buffering"] == "no"
    await response.body_iterator.aclose()  # type: ignore[attr-defined]


async def test_the_stream_opens_with_a_snapshot(client: AsyncClient, app: Any) -> None:
    headers = await _register(client)
    played = await _play_and_finish(client, headers)
    snapshot = await _load_entries(
        app.state.session_factory, VILLAIN, DIFFICULTY, 25, app.state.leaderboard
    )

    frames = await _open_stream(app, snapshot)
    try:
        first = await _next_frame(frames)
    finally:
        await frames.aclose()

    assert _frame_event(first) == "snapshot"
    data = _frame_data(first)
    assert data["villain_id"] == VILLAIN
    assert [entry["match_id"] for entry in data["entries"]] == [played["match_id"]]


async def test_the_stream_delivers_a_new_result(app: Any) -> None:
    frames = await _open_stream(app)
    try:
        await _next_frame(frames)
        await app.state.leaderboard.publish(
            {
                "match_id": "match-2",
                "villain_id": VILLAIN,
                "difficulty_id": DIFFICULTY,
                "score": 12_345,
                "rank": "S",
            }
        )
        update = await _next_frame(frames)
    finally:
        await frames.aclose()

    assert _frame_event(update) == "update"
    assert _frame_data(update)["match_id"] == "match-2"


async def test_the_stream_ignores_another_board(app: Any) -> None:
    frames = await _open_stream(app)
    try:
        await _next_frame(frames)
        await app.state.leaderboard.publish(
            {
                "match_id": "match-3",
                "villain_id": "baron_mordo",
                "difficulty_id": DIFFICULTY,
                "score": 1,
                "rank": "C",
            }
        )
        # A different board produces no frame; only the heartbeat arrives, and it is a
        # comment line rather than an event.
        heartbeat = await _next_frame(frames, wait_seconds=2.0)
    finally:
        await frames.aclose()

    assert heartbeat.startswith(b": heartbeat")


async def test_the_stream_heartbeats_when_idle(app: Any) -> None:
    frames = await _open_stream(app, heartbeat_seconds=0.05)
    try:
        await _next_frame(frames)
        heartbeat = await _next_frame(frames)
    finally:
        await frames.aclose()

    assert heartbeat == b": heartbeat\n\n"


async def test_a_finished_run_publishes_to_subscribers(client: AsyncClient, app: Any) -> None:
    """The end-to-end path: a verified finish reaches an open stream."""
    headers = await _register(client)
    frames = await _open_stream(app)
    try:
        await _next_frame(frames)
        played = await _play_and_finish(client, headers)
        update = await _next_frame(frames)
    finally:
        await frames.aclose()

    assert _frame_event(update) == "update"
    assert _frame_data(update)["match_id"] == played["match_id"]
    assert _frame_data(update)["score"] == played["finish"]["score"]


async def test_a_flagged_run_does_not_publish(client: AsyncClient, app: Any) -> None:
    headers = await _register(client)
    frames = await _open_stream(app)
    try:
        await _next_frame(frames)
        await _play_and_finish(client, headers, spoof_score=999_999)
        heartbeat = await _next_frame(frames, wait_seconds=2.0)
    finally:
        await frames.aclose()

    assert heartbeat.startswith(b": heartbeat")


async def test_the_stream_stops_when_the_client_disconnects(app: Any) -> None:
    disconnected = asyncio.Event()

    async def is_disconnected() -> bool:
        return disconnected.is_set()

    frames: AsyncGenerator[bytes, None] = leaderboard_events(
        store=app.state.leaderboard,
        snapshot=[],
        villain_id=VILLAIN,
        difficulty_id=DIFFICULTY,
        is_disconnected=is_disconnected,
        heartbeat_seconds=0.05,
    )

    await _next_frame(frames)
    disconnected.set()
    # The generator must end on its own: a stream that ignores a disconnect would hold
    # a subscription and a task for the life of the process.
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(frames.__anext__(), timeout=2.0)


async def test_the_stream_requires_its_board_parameters(client: AsyncClient) -> None:
    response = await client.get("/api/v1/leaderboard/stream")

    assert response.status_code == 422


# --- Store behaviour --------------------------------------------------------


async def test_the_in_memory_store_orders_best_first() -> None:
    store = InMemoryLeaderboardStore()
    key = board_key(VILLAIN, DIFFICULTY)

    await store.add(key, "a", 100)
    await store.add(key, "b", 300)
    await store.add(key, "c", 200)

    assert await store.top(key, 10) == [("b", 300), ("c", 200), ("a", 100)]
    assert await store.top(key, 2) == [("b", 300), ("c", 200)]


async def test_the_store_keeps_a_members_best_score() -> None:
    store = InMemoryLeaderboardStore()
    key = board_key(VILLAIN, DIFFICULTY)

    await store.add(key, "a", 300)
    await store.add(key, "a", 100)

    assert await store.top(key, 10) == [("a", 300)]


async def test_an_empty_board_reads_as_empty_not_missing() -> None:
    store = InMemoryLeaderboardStore()

    assert await store.top(board_key(VILLAIN, DIFFICULTY), 10) == []


async def test_the_store_bounds_its_board() -> None:
    store = InMemoryLeaderboardStore()
    key = board_key(VILLAIN, DIFFICULTY)

    for index in range(MAX_MEMBERS + 10):
        await store.add(key, f"member-{index}", index)

    ranked = await store.top(key, MAX_MEMBERS * 2)

    assert ranked is not None
    assert len(ranked) == MAX_MEMBERS


async def test_a_slow_subscriber_does_not_block_the_publisher() -> None:
    store = InMemoryLeaderboardStore()
    subscription = await store.subscribe()
    iterator = aiter(subscription)
    consumer: asyncio.Task[dict[str, Any]] = asyncio.create_task(
        _pull(iterator),
    )
    await asyncio.sleep(0)

    # Far more than the queue depth: a full queue drops its oldest entry rather than
    # awaiting the consumer, so publishing always completes.
    for index in range(500):
        await store.publish({"index": index})

    assert consumer.done() is False
    received = await asyncio.wait_for(consumer, timeout=2)
    assert "index" in received

    await subscription.aclose()
    await store.close()


async def test_a_subscription_registers_before_it_is_consumed() -> None:
    """No update may be lost between subscribing and iterating.

    An async generator would not register until its first advance, so an update
    published in that gap would never arrive.
    """
    store = InMemoryLeaderboardStore()
    subscription = await store.subscribe()

    await store.publish({"match_id": "early"})

    received = await asyncio.wait_for(_pull(aiter(subscription)), timeout=2)
    assert received == {"match_id": "early"}

    await subscription.aclose()
    await store.close()


async def test_closing_a_subscription_unsubscribes_it() -> None:
    store = InMemoryLeaderboardStore()
    subscription = await store.subscribe()

    await store.publish({"match_id": "x"})
    first = await asyncio.wait_for(_pull(aiter(subscription)), timeout=2)
    assert first["match_id"] == "x"

    await subscription.aclose()

    # With no subscriber left, publishing must not raise on a stale queue.
    await store.publish({"match_id": "y"})
    await store.close()


async def test_build_returns_the_memory_store_for_a_memory_cache() -> None:
    assert isinstance(build_leaderboard_store(MemoryCacheAdapter()), InMemoryLeaderboardStore)


class _FakeRedis:
    """Just enough Redis to drive the sorted-set store without a server."""

    def __init__(self) -> None:
        self.board: dict[str, float] = {}
        self.published: list[tuple[str, str]] = []
        self.raise_on_top = False

    async def zadd(self, _key: str, mapping: dict[str, float]) -> None:
        self.board.update(mapping)

    async def zrevrange(
        self, _key: str, start: int, stop: int, withscores: bool = False
    ) -> list[Any]:
        if self.raise_on_top:
            raise OSError("redis is down")
        ordered = sorted(self.board.items(), key=lambda item: (-item[1], item[0]))
        window = ordered[start : None if stop < 0 else stop + 1]
        # redis-py's RESP2 parser returns [(member, score), ...] for withscores and a
        # flat member list otherwise.
        if withscores:
            return list(window)
        return [member for member, _score in window]

    async def zremrangebyscore(self, _key: str, _minimum: str, maximum: float) -> None:
        cutoff = float(maximum)
        self.board = {member: score for member, score in self.board.items() if score > cutoff}

    async def publish(self, channel: str, message: str) -> None:
        self.published.append((channel, message))


async def test_the_redis_store_writes_and_reads_a_board() -> None:
    client = _FakeRedis()
    store = RedisLeaderboardStore(client)
    key = board_key(VILLAIN, DIFFICULTY)

    await store.add(key, "a", 100)
    await store.add(key, "b", 300)

    assert await store.top(key, 10) == [("b", 300), ("a", 100)]


async def test_the_redis_store_publishes_on_the_shared_channel() -> None:
    client = _FakeRedis()
    store = RedisLeaderboardStore(client)

    await store.publish({"match_id": "m"})

    channel, message = client.published[0]
    assert channel == CHANNEL
    assert json.loads(message) == {"match_id": "m"}


async def test_the_redis_store_reports_a_miss_when_redis_is_down() -> None:
    client = _FakeRedis()
    client.raise_on_top = True
    store = RedisLeaderboardStore(client)

    assert await store.top(board_key(VILLAIN, DIFFICULTY), 10) is None


async def test_the_redis_store_bounds_its_board() -> None:
    client = _FakeRedis()
    store = RedisLeaderboardStore(client)
    key = board_key(VILLAIN, DIFFICULTY)

    for index in range(MAX_MEMBERS + 10):
        await store.add(key, f"member-{index}", index)

    assert len(client.board) <= MAX_MEMBERS


async def test_the_redis_store_swallows_a_write_outage() -> None:
    class Broken(_FakeRedis):
        async def zadd(self, _key: str, _mapping: dict[str, float]) -> None:
            raise OSError("redis is down")

    store = RedisLeaderboardStore(Broken())

    # A cache outage must not turn a verified finish into a 500.
    await store.add(board_key(VILLAIN, DIFFICULTY), "a", 1)


async def test_the_redis_store_swallows_a_publish_outage() -> None:
    class Broken(_FakeRedis):
        async def publish(self, _channel: str, _message: str) -> None:
            raise OSError("redis is down")

    store = RedisLeaderboardStore(Broken())

    await store.publish({"match_id": "m"})


def test_board_key_namespaces_by_villain_and_difficulty() -> None:
    assert board_key(VILLAIN, DIFFICULTY) == f"swb:lb:{VILLAIN}:{DIFFICULTY}"
    assert board_key(VILLAIN, DIFFICULTY) != board_key(VILLAIN, "HEROIC")


async def test_directly_created_matches_still_rank(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """A finished row written through the repository is visible to the board query."""
    async with session_factory() as session:
        player = await SqlPlayerRepository(session).create(
            display_name="Direct", token_sha256="direct-token-digest"
        )
        repo = SqlMatchRepository(session)
        await repo.create(
            player_id=player.id,
            villain_id=VILLAIN,
            hero_ids=[hero_id for hero_id, _tier in PARTY],
            difficulty_id=DIFFICULTY,
            score=9000,
            rank="B",
            turns_taken=8,
            clear_ms=180_000,
            verified=True,
            signature="sig",
        )
        await session.commit()

        board = await repo.leaderboard(villain_id=VILLAIN, difficulty_id=DIFFICULTY, limit=10)

    assert [entry.score for entry in board] == [9000]
    # SQLite round-trips the column without its offset, so the value is naive-UTC here
    # and aware on PostgreSQL. The endpoint normalises both; the repository does not.
    started_at = board[0].started_at
    assert started_at is not None
    assert started_at <= datetime.now(UTC).replace(tzinfo=None) + timedelta(seconds=5)
