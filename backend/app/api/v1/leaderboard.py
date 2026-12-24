"""Leaderboard reads and a realtime stream.

``GET /leaderboard`` answers from the Redis sorted set when one is available and falls
back to the database when it is not, so a cache outage costs latency rather than
correctness. Only ``verified`` runs are ever ranked.

``GET /leaderboard/stream`` is Server-Sent Events. The connection holds no database
session: a subscription can stay open for hours, and a session held that long would
starve the pool. The handler therefore takes no session dependency at all — updates
come from Pub/Sub (or the in-memory fan-out) and the initial snapshot is fetched in a
short-lived session that is closed before the first byte is written.
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import suppress
from typing import Annotated, Any, Final

from fastapi import APIRouter, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from app.api.deps import LeaderboardStoreDep
from app.cache.leaderboard import LeaderboardStore, board_key
from app.models.db import Match

router = APIRouter(prefix="/leaderboard", tags=["leaderboard"])

logger = logging.getLogger(__name__)

#: Longest a stream waits for an update before sending a comment line. Proxies drop idle
#: connections; a heartbeat keeps the stream alive and lets a client notice a dead one.
HEARTBEAT_SECONDS: Final = 15

#: Bounds on a board read. Deep pages are served by the database, not by the cache.
MAX_LIMIT: Final = 100


class LeaderboardEntry(BaseModel):
    """One ranked result."""

    position: int
    match_id: str
    player_id: str
    display_name: str
    score: int
    rank: str
    turns_taken: int
    clear_ms: int


class LeaderboardResponse(BaseModel):
    """A page of a board."""

    villain_id: str
    difficulty_id: str
    entries: list[LeaderboardEntry]


def _entry(position: int, match: Match, display_name: str) -> LeaderboardEntry:
    # A verified row always has its result columns filled; the assertions document the
    # invariant rather than guard against a value that cannot occur.
    assert match.score is not None
    assert match.rank is not None
    assert match.turns_taken is not None
    assert match.clear_ms is not None
    return LeaderboardEntry(
        position=position,
        match_id=str(match.id),
        player_id=str(match.player_id),
        display_name=display_name,
        score=match.score,
        rank=match.rank,
        turns_taken=match.turns_taken,
        clear_ms=match.clear_ms,
    )


async def _load_entries(
    factory: Any,
    villain_id: str,
    difficulty_id: str,
    limit: int,
    store: Any,
) -> list[LeaderboardEntry]:
    """Read a board, preferring the sorted set and falling back to the database.

    The cache holds match ids in rank order, so a hit still needs one query to resolve
    those ids to rows. That query filters on ``verification_status`` too: a row that was
    flagged after it entered the cache must not appear, and the cache is never trusted to
    be the authority on what is verified.
    """

    cached = await store.top(board_key(villain_id, difficulty_id), limit)

    async with factory() as session:
        if cached:
            ids = [uuid.UUID(member) for member, _score in cached]
            rows = (
                (
                    await session.execute(
                        select(Match)
                        .where(
                            Match.id.in_(ids),
                            Match.verification_status == "verified",
                            Match.villain_id == villain_id,
                            Match.difficulty_id == difficulty_id,
                        )
                        .options(selectinload(Match.player))
                    )
                )
                .scalars()
                .all()
            )
            by_id = {row.id: row for row in rows}
            ordered = [by_id[match_id] for match_id in ids if match_id in by_id]
        else:
            ordered = list(
                (
                    await session.execute(
                        select(Match)
                        .where(
                            Match.villain_id == villain_id,
                            Match.difficulty_id == difficulty_id,
                            Match.verification_status == "verified",
                        )
                        .options(selectinload(Match.player))
                        .order_by(Match.score.desc(), Match.created_at)
                        .limit(limit)
                    )
                )
                .scalars()
                .all()
            )

        return [
            _entry(index + 1, match, match.player.display_name)
            for index, match in enumerate(ordered)
        ]


@router.get("", response_model=LeaderboardResponse)
async def get_leaderboard(
    request: Request,
    store: LeaderboardStoreDep,
    villain_id: Annotated[str, Query(min_length=1, max_length=64)],
    difficulty_id: Annotated[str, Query(min_length=1, max_length=16)],
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = 25,
) -> LeaderboardResponse:
    """Return the top verified results for one villain and difficulty."""
    entries = await _load_entries(
        request.app.state.session_factory, villain_id, difficulty_id, limit, store
    )
    return LeaderboardResponse(villain_id=villain_id, difficulty_id=difficulty_id, entries=entries)


def _sse(event: str, data: dict[str, Any]) -> bytes:
    """One SSE frame."""
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n".encode()


async def leaderboard_events(
    *,
    store: LeaderboardStore,
    snapshot: list[LeaderboardEntry],
    villain_id: str,
    difficulty_id: str,
    is_disconnected: Callable[[], Awaitable[bool]],
    heartbeat_seconds: float = HEARTBEAT_SECONDS,
) -> AsyncGenerator[bytes, None]:
    """Yield SSE frames for one board: a snapshot, then every matching update.

    Kept separate from the route so the frame sequence can be exercised directly. An
    ASGI test transport buffers a response until the application returns, which an open
    stream never does, so driving this generator is the only way to observe the stream's
    behaviour in a unit test.

    The subscription is opened and pumped *before* the snapshot is written. If it were
    opened afterwards, an update published between the snapshot query and the
    subscription starting would be lost, and the client would never be told.
    """
    subscription = await store.subscribe()
    updates: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue(maxsize=128)

    async def pump() -> None:
        """Drain the subscription into a queue the writer can time out on.

        Driving the iteration from its own task keeps the writer free to wait with a
        timeout: cancelling ``__anext__`` directly would leave the iterator mid-advance
        and make ``aclose()`` raise.
        """
        try:
            async for update in subscription:
                await updates.put(update)
        finally:
            await updates.put(None)

    pump_task = asyncio.create_task(pump())
    try:
        yield _sse(
            "snapshot",
            {
                "villain_id": villain_id,
                "difficulty_id": difficulty_id,
                "entries": [entry.model_dump() for entry in snapshot],
            },
        )

        while not await is_disconnected():
            try:
                update = await asyncio.wait_for(updates.get(), timeout=heartbeat_seconds)
            except TimeoutError:
                yield b": heartbeat\n\n"
                continue

            if update is None:
                break
            if (
                update.get("villain_id") == villain_id
                and update.get("difficulty_id") == difficulty_id
            ):
                yield _sse("update", update)
    finally:
        pump_task.cancel()
        with suppress(asyncio.CancelledError):
            await pump_task
        await subscription.aclose()


@router.get("/stream")
async def stream_leaderboard(
    request: Request,
    store: LeaderboardStoreDep,
    villain_id: Annotated[str, Query(min_length=1, max_length=64)],
    difficulty_id: Annotated[str, Query(min_length=1, max_length=16)],
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = 25,
) -> StreamingResponse:
    """Stream leaderboard updates as Server-Sent Events.

    The response is deliberately not buffered: ``X-Accel-Buffering: no`` stops Nginx
    holding frames, and the generator writes each frame as it is produced.

    No database session is held for the life of the stream: the snapshot query uses its
    own short-lived session, and everything after it comes from the update store.
    """
    factory: Any = request.app.state.session_factory

    try:
        snapshot = await _load_entries(factory, villain_id, difficulty_id, limit, store)
    except Exception as exc:
        logger.error("leaderboard snapshot failed", extra={"error": str(exc)})
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Leaderboard is unavailable",
        ) from exc

    frames = leaderboard_events(
        store=store,
        snapshot=snapshot,
        villain_id=villain_id,
        difficulty_id=difficulty_id,
        is_disconnected=request.is_disconnected,
    )

    return StreamingResponse(
        frames,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


__all__ = ["HEARTBEAT_SECONDS", "leaderboard_events", "router"]
