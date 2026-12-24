"""Contract loader, schema validation, and token helpers."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from app.services.rules_loader import (
    RulesInvalidError,
    RulesNotFoundError,
    clear_cache,
    load_rules,
    resolve_rules_path,
    rules_etag,
)
from app.services.tokens import generate_token, hash_token, verify_token

REPO_ROOT = Path(__file__).resolve().parents[2]
RULES_PATH = REPO_ROOT / "contracts" / "game_rules.v1.json"


def test_resolve_relative_path_against_repo_root() -> None:
    resolved = resolve_rules_path("contracts/game_rules.v1.json")

    assert resolved == RULES_PATH


def test_resolve_absolute_path_is_returned_as_is() -> None:
    assert resolve_rules_path(str(RULES_PATH)) == RULES_PATH


def test_load_returns_the_contract_and_its_digest() -> None:
    clear_cache()
    rules, digest = load_rules(str(RULES_PATH))

    assert rules["contract_version"] == "1.0.0"
    assert len(digest) == 64


def test_etag_is_quoted_sha256() -> None:
    clear_cache()
    _rules, digest = load_rules(str(RULES_PATH))

    assert rules_etag(str(RULES_PATH)) == f'"{digest}"'


def test_missing_contract_raises(tmp_path: Path) -> None:
    clear_cache()

    with pytest.raises(RulesNotFoundError):
        load_rules(str(tmp_path / "nope.json"))


def test_invalid_contract_raises(tmp_path: Path) -> None:
    clear_cache()
    bad = tmp_path / "game_rules.v1.json"
    bad.write_text(json.dumps({"contract_version": "9.9.9"}), encoding="utf-8")
    (tmp_path / "game_rules.schema.json").write_text(
        (REPO_ROOT / "contracts" / "game_rules.schema.json").read_text(encoding="utf-8"),
        encoding="utf-8",
    )

    with pytest.raises(RulesInvalidError):
        load_rules(str(bad))

    clear_cache()


def test_tokens_are_unique_and_long_enough() -> None:
    tokens = {generate_token() for _ in range(50)}

    assert len(tokens) == 50
    assert all(len(token) >= 32 for token in tokens)


def test_hash_token_is_stable_and_64_hex() -> None:
    digest = hash_token("some-token")

    assert len(digest) == 64
    assert digest == hash_token("some-token")
    assert digest != hash_token("other-token")


def test_verify_token_matches_only_the_right_token() -> None:
    digest = hash_token("right")

    assert verify_token("right", digest) is True
    assert verify_token("wrong", digest) is False
