"""Replay download.

A replay is the full record of how a result was produced, so it is only published for
runs the server verified. A flagged, rejected or still-running match has no verified
replay to show and answers 404 rather than 403: whether a given match id has a public
replay is not something a caller needs to be able to probe.
"""

from __future__ import annotations

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Path, status
from fastapi.responses import Response

from app.api.deps import get_match_repo
from app.repositories.sql import SqlMatchRepository

router = APIRouter(prefix="/replays", tags=["replays"])

MatchRepo = Annotated[SqlMatchRepository, Depends(get_match_repo)]


def _payload_json(replay: Any) -> bytes:
    """Return the replay as JSON.

    ``payload`` is the decoded, structured form, which is what a consumer wants:
    ``actions`` are objects rather than the compact wire tokens. ``payload_gzip`` keeps
    the exact bytes the client submitted for audit; it is not what this endpoint serves.
    """
    import json

    return json.dumps(replay.payload, separators=(",", ":"), sort_keys=True).encode()


@router.get("/{match_id}")
async def get_replay(matches: MatchRepo, match_id: Annotated[uuid.UUID, Path()]) -> Response:
    """Return the replay for a verified match."""
    match = await matches.get_by_id(match_id)
    if match is None or match.verification_status != "verified" or match.replay is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Replay not found")

    return Response(
        content=_payload_json(match.replay),
        media_type="application/json",
        headers={"Cache-Control": "public, max-age=3600, immutable"},
    )


__all__ = ["router"]
