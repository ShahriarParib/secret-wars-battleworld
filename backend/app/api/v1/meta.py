"""Contract metadata endpoints."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, Response

from app.core.config import Settings, get_settings
from app.services.rules_loader import load_rules, rules_etag

router = APIRouter(prefix="/meta", tags=["meta"])


@router.get("/rules", response_model=None)
async def get_rules(
    response: Response,
    settings: Annotated[Settings, Depends(get_settings)],
    if_none_match: Annotated[str | None, Header()] = None,
) -> dict[str, Any] | Response:
    """Return the full rules contract.

    The ETag is the SHA-256 of the contract bytes, so a conditional request
    costs a hash comparison and no body.
    """
    etag = rules_etag(settings.rules_path)

    if if_none_match == etag:
        # 304 must not carry a body.
        return Response(status_code=304, headers={"ETag": etag})

    rules, _digest = load_rules(settings.rules_path)
    response.headers["ETag"] = etag
    response.headers["Cache-Control"] = "public, max-age=60"
    return rules
