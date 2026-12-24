"""Session-token signing and verification.

The token is the only thing standing between a client and a fabricated match result, so
these tests attack it directly: every field is tampered with, the MAC is forged, the
prefix is swapped, and the expiry is pushed past its window.
"""

from __future__ import annotations

import base64
import json
from datetime import UTC, datetime, timedelta

import pytest
from app.security.signing import (
    TOKEN_PREFIX,
    SessionTokenError,
    sign_session_token,
    verify_session_token,
)

SECRET = "unit-test-signing-secret-not-a-real-key"
NOW = datetime(2026, 12, 25, 12, 0, 0, tzinfo=UTC)


def _token(**overrides: object) -> str:
    kwargs: dict[str, object] = {
        "secret": SECRET,
        "match_id": "match-1",
        "player_id": "player-1",
        "seed": 4242,
        "rules_version": "1.0.0",
        "issued_at": NOW,
        "ttl_seconds": 600,
    }
    kwargs.update(overrides)
    return sign_session_token(**kwargs)  # type: ignore[arg-type]


def _segments(token: str) -> tuple[str, str, str]:
    prefix, payload, mac = token.split(".")
    return prefix, payload, mac


def _rebuild(payload: dict[str, object], mac: str, prefix: str = TOKEN_PREFIX) -> str:
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
    encoded = base64.urlsafe_b64encode(raw).decode().rstrip("=")
    return f"{prefix}.{encoded}.{mac}"


def test_round_trip_returns_every_claim() -> None:
    parsed = verify_session_token(_token(), secret=SECRET, now=NOW)

    assert parsed.match_id == "match-1"
    assert parsed.player_id == "player-1"
    assert parsed.seed == 4242
    assert parsed.rules_version == "1.0.0"
    assert parsed.issued_at == int(NOW.timestamp())
    assert parsed.expires_at == int(NOW.timestamp()) + 600


def test_token_is_unreadable_three_segments_with_the_prefix() -> None:
    prefix, payload, mac = _segments(_token())

    assert prefix == TOKEN_PREFIX
    assert payload
    assert mac
    # The payload is signed, not encrypted, so the claims are visible -- but they are
    # all values the client already knows.
    decoded = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    assert decoded["mid"] == "match-1"


def test_tampered_match_id_is_rejected() -> None:
    _prefix, payload, mac = _segments(_token())
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    claims["mid"] = "someone-elses-match"

    with pytest.raises(SessionTokenError, match="signature"):
        verify_session_token(_rebuild(claims, mac), secret=SECRET, now=NOW)


def test_tampered_score_bearing_claims_are_rejected() -> None:
    """Every claim is covered by the MAC, not just the identity ones."""
    _prefix, payload, mac = _segments(_token())
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))

    for field, forged in (
        ("pid", "another-player"),
        ("seed", 1),
        ("rv", "0.0.1"),
        ("exp", claims["exp"] + 86400),
    ):
        tampered = dict(claims)
        tampered[field] = forged
        with pytest.raises(SessionTokenError, match="signature"):
            verify_session_token(_rebuild(tampered, mac), secret=SECRET, now=NOW)


def test_forged_mac_is_rejected() -> None:
    prefix, payload, _mac = _segments(_token())
    forged = base64.urlsafe_b64encode(b"\x00" * 32).decode().rstrip("=")

    with pytest.raises(SessionTokenError, match="signature"):
        verify_session_token(f"{prefix}.{payload}.{forged}", secret=SECRET, now=NOW)


def test_mac_of_the_wrong_length_is_rejected_before_comparison() -> None:
    prefix, payload, _mac = _segments(_token())
    short = base64.urlsafe_b64encode(b"\x00" * 8).decode().rstrip("=")

    with pytest.raises(SessionTokenError, match="wrong length"):
        verify_session_token(f"{prefix}.{payload}.{short}", secret=SECRET, now=NOW)


def test_a_token_signed_with_another_secret_is_rejected() -> None:
    token = _token(secret="a-different-secret")

    with pytest.raises(SessionTokenError, match="signature"):
        verify_session_token(token, secret=SECRET, now=NOW)


@pytest.mark.parametrize(
    "token",
    [
        "",
        "swb1",
        "swb1.payload",
        "swb1.a.b.c",
        "notswb1.payload.mac",
    ],
)
def test_malformed_tokens_are_rejected(token: str) -> None:
    with pytest.raises(SessionTokenError):
        verify_session_token(token, secret=SECRET, now=NOW)


def test_expired_token_is_rejected() -> None:
    token = _token(ttl_seconds=60)

    with pytest.raises(SessionTokenError, match="expired"):
        verify_session_token(token, secret=SECRET, now=NOW + timedelta(seconds=61))


def test_leeway_extends_the_expiry_window() -> None:
    token = _token(ttl_seconds=60)

    parsed = verify_session_token(
        token, secret=SECRET, now=NOW + timedelta(seconds=61), leeway_seconds=5
    )
    assert parsed.match_id == "match-1"


def test_rules_version_mismatch_is_rejected() -> None:
    token = _token(rules_version="1.0.0")

    with pytest.raises(SessionTokenError, match="rules"):
        verify_session_token(token, secret=SECRET, now=NOW, expected_rules_version="2.0.0")


def test_matching_rules_version_is_accepted() -> None:
    parsed = verify_session_token(
        _token(rules_version="1.0.0"), secret=SECRET, now=NOW, expected_rules_version="1.0.0"
    )
    assert parsed.rules_version == "1.0.0"


def test_unknown_token_version_is_rejected() -> None:
    _prefix, payload, _mac = _segments(_token())
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    claims["v"] = 99
    # Re-signed, so the MAC is valid: this must fail on the version, not the signature.
    import hashlib
    import hmac as hmac_module

    raw = json.dumps(claims, separators=(",", ":"), sort_keys=True).encode()
    signed = (
        base64.urlsafe_b64encode(hmac_module.new(SECRET.encode(), raw, hashlib.sha256).digest())
        .decode()
        .rstrip("=")
    )

    with pytest.raises(SessionTokenError, match="version"):
        verify_session_token(_rebuild(claims, signed), secret=SECRET, now=NOW)


def test_oversized_payload_is_rejected_before_parsing() -> None:
    huge = base64.urlsafe_b64encode(b"x" * 4096).decode().rstrip("=")
    mac = base64.urlsafe_b64encode(b"\x00" * 32).decode().rstrip("=")

    with pytest.raises(SessionTokenError, match="too long"):
        verify_session_token(f"{TOKEN_PREFIX}.{huge}.{mac}", secret=SECRET, now=NOW)


def test_payload_that_is_not_an_object_is_rejected() -> None:
    import hashlib
    import hmac as hmac_module

    raw = b'["not","an","object"]'
    signed = (
        base64.urlsafe_b64encode(hmac_module.new(SECRET.encode(), raw, hashlib.sha256).digest())
        .decode()
        .rstrip("=")
    )
    encoded = base64.urlsafe_b64encode(raw).decode().rstrip("=")

    with pytest.raises(SessionTokenError, match="object"):
        verify_session_token(f"{TOKEN_PREFIX}.{encoded}.{signed}", secret=SECRET, now=NOW)


def test_missing_claim_is_rejected() -> None:
    import hashlib
    import hmac as hmac_module

    raw = json.dumps({"v": 1, "mid": "m"}, separators=(",", ":"), sort_keys=True).encode()
    signed = (
        base64.urlsafe_b64encode(hmac_module.new(SECRET.encode(), raw, hashlib.sha256).digest())
        .decode()
        .rstrip("=")
    )
    encoded = base64.urlsafe_b64encode(raw).decode().rstrip("=")

    with pytest.raises(SessionTokenError, match="claim"):
        verify_session_token(f"{TOKEN_PREFIX}.{encoded}.{signed}", secret=SECRET, now=NOW)


def test_signing_rejects_a_blank_secret() -> None:
    with pytest.raises(SessionTokenError, match="secret"):
        _token(secret="")


def test_signing_rejects_a_naive_issued_at() -> None:
    # A naive datetime is the input under test, so DTZ001 is the point rather than a bug.
    naive = datetime(2026, 12, 25, 12, 0, 0)  # noqa: DTZ001
    with pytest.raises(SessionTokenError, match="timezone-aware"):
        _token(issued_at=naive)


def test_signing_rejects_a_non_positive_ttl() -> None:
    with pytest.raises(SessionTokenError, match="positive"):
        _token(ttl_seconds=0)


def test_verifying_rejects_a_naive_now() -> None:
    naive = datetime(2026, 12, 25, 12, 0, 0)  # noqa: DTZ001
    with pytest.raises(SessionTokenError, match="timezone-aware"):
        verify_session_token(_token(), secret=SECRET, now=naive)


def test_two_tokens_for_different_seeds_differ() -> None:
    assert _token(seed=1) != _token(seed=2)
