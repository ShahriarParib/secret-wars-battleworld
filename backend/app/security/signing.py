"""HMAC-SHA256 session tokens for a single match.

A session token is minted by ``POST /matches/start`` and presented with
``POST /matches/{id}/finish``. It binds four things together:

- the match it belongs to
- the player who started it
- the PRNG seed, so the client cannot re-roll randomness for a better run
- the ``rules_version`` of the contract the fight was started under, so a token cannot
  be carried across a balance change

The signature is HMAC-SHA256 over the exact bytes of the payload, compared with
:func:`hmac.compare_digest` so verification does not leak the expected MAC through
timing. The secret is server-side only and never reaches a client.

The token is not encrypted. It carries no secret: everything in it is either already
known to the client or a value the server can re-derive. Signing is what makes it
trustworthy.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Final

#: Current token format. Bump when the payload shape changes.
TOKEN_VERSION: Final = 1

#: Marker that makes a token recognisable at a glance in logs and bug reports.
TOKEN_PREFIX: Final = "swb1"  # noqa: S105 - a format marker, not a credential

#: Length of a SHA-256 digest, in bytes.
_MAC_BYTES: Final = hashlib.sha256().digest_size

#: Longest payload the decoder will consider, so a hostile token cannot cost unbounded
#: JSON parsing before it is rejected.
_MAX_PAYLOAD_BYTES: Final = 1024


class SessionTokenError(ValueError):
    """A token is malformed, unsigned, tampered with, or expired."""


@dataclass(frozen=True)
class SessionToken:
    """The verified claims inside a session token."""

    match_id: str
    player_id: str
    seed: int
    rules_version: str
    issued_at: int
    expires_at: int


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    try:
        return base64.urlsafe_b64decode(text + padding)
    except (binascii.Error, ValueError) as exc:
        raise SessionTokenError("token segment is not valid base64url") from exc


def _mac(secret: str, payload: bytes) -> bytes:
    return hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()


def sign_session_token(
    *,
    secret: str,
    match_id: str,
    player_id: str,
    seed: int,
    rules_version: str,
    issued_at: datetime,
    ttl_seconds: int,
) -> str:
    """Mint a signed session token.

    ``issued_at`` must be timezone-aware. The token is
    ``swb1.<payload>.<mac>`` with both segments base64url without padding.
    """
    if not secret:
        raise SessionTokenError("signing secret must not be empty")
    if ttl_seconds <= 0:
        raise SessionTokenError("ttl_seconds must be positive")
    if issued_at.tzinfo is None:
        raise SessionTokenError("issued_at must be timezone-aware")

    issued = int(issued_at.timestamp())
    payload = json.dumps(
        {
            "v": TOKEN_VERSION,
            "mid": match_id,
            "pid": player_id,
            "seed": seed,
            "rv": rules_version,
            "iat": issued,
            "exp": issued + ttl_seconds,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")

    return f"{TOKEN_PREFIX}.{_b64encode(payload)}.{_b64encode(_mac(secret, payload))}"


def verify_session_token(
    token: str,
    *,
    secret: str,
    now: datetime,
    expected_rules_version: str | None = None,
    leeway_seconds: int = 0,
) -> SessionToken:
    """Verify a session token and return its claims.

    Checks, in order: shape, MAC (constant-time), payload shape, version, expiry, and
    finally the rules version when the caller supplies one. The MAC is checked before
    any payload field is read, so an unsigned token can never influence parsing.
    """
    if not secret:
        raise SessionTokenError("signing secret must not be empty")
    if now.tzinfo is None:
        raise SessionTokenError("now must be timezone-aware")

    segments = token.split(".")
    if len(segments) != 3:
        raise SessionTokenError("token must have three segments")
    prefix, payload_b64, mac_b64 = segments
    if prefix != TOKEN_PREFIX:
        raise SessionTokenError(f"unsupported token prefix {prefix!r}")
    if len(payload_b64) > _MAX_PAYLOAD_BYTES:
        raise SessionTokenError("token payload is too long")

    payload = _b64decode(payload_b64)
    presented_mac = _b64decode(mac_b64)
    if len(presented_mac) != _MAC_BYTES:
        raise SessionTokenError("token MAC has the wrong length")

    # Constant-time: a mismatch must cost the same whether the MAC is nearly right or
    # entirely wrong.
    if not hmac.compare_digest(_mac(secret, payload), presented_mac):
        raise SessionTokenError("token signature does not verify")

    try:
        claims: Any = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SessionTokenError("token payload is not valid JSON") from exc
    if not isinstance(claims, dict):
        raise SessionTokenError("token payload must be an object")

    if claims.get("v") != TOKEN_VERSION:
        raise SessionTokenError(f"unsupported token version {claims.get('v')!r}")

    try:
        parsed = SessionToken(
            match_id=str(claims["mid"]),
            player_id=str(claims["pid"]),
            seed=int(claims["seed"]),
            rules_version=str(claims["rv"]),
            issued_at=int(claims["iat"]),
            expires_at=int(claims["exp"]),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise SessionTokenError("token payload is missing a claim") from exc

    current = int(now.astimezone(UTC).timestamp())
    if current > parsed.expires_at + leeway_seconds:
        raise SessionTokenError("token has expired")
    if parsed.expires_at < parsed.issued_at:
        raise SessionTokenError("token expires before it was issued")

    if expected_rules_version is not None and parsed.rules_version != expected_rules_version:
        raise SessionTokenError(
            f"token was issued for rules {parsed.rules_version}, "
            f"server runs {expected_rules_version}"
        )

    return parsed
