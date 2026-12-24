"""One-time player tokens.

The plaintext token is generated, returned to the caller exactly once, and never
stored. Only its SHA-256 hash reaches the database, so a dump cannot be replayed
against the API.
"""

from __future__ import annotations

import hashlib
import secrets

#: 32 bytes of entropy, URL-safe.
TOKEN_BYTES = 32


def generate_token() -> str:
    """Return a fresh opaque bearer token."""
    return secrets.token_urlsafe(TOKEN_BYTES)


def hash_token(token: str) -> str:
    """Return the lowercase hex SHA-256 of a token.

    SHA-256 is appropriate here, not a password KDF: the token is 256 bits of
    CSPRNG output, so it is not brute-forceable, and there is no per-login cost
    budget to protect.
    """
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def verify_token(token: str, expected_sha256: str) -> bool:
    """Constant-time comparison of a token against a stored hash."""
    return secrets.compare_digest(hash_token(token), expected_sha256)
