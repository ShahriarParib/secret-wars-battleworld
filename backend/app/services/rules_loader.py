"""Loads and caches contracts/game_rules.v1.json.

The contract is the single source of truth for balance and scoring. The loader
validates it against contracts/game_rules.schema.json once, then serves the
parsed document from memory. Nothing in the app may hardcode a value that lives
in the contract.

Relative paths are resolved by walking up from this module until a directory
containing the configured path is found. That works both in a checkout (the repo
root holds ``contracts/``) and inside the API image, where the contract is baked
in next to the application package.
"""

from __future__ import annotations

import hashlib
import json
from functools import lru_cache
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

#: backend/app/services/rules_loader.py
_MODULE_DIR = Path(__file__).resolve().parent


class RulesNotFoundError(RuntimeError):
    """The contract file is missing."""


class RulesInvalidError(RuntimeError):
    """The contract file does not satisfy its schema."""


def _candidate_roots() -> list[Path]:
    """Directories to try when resolving a relative contract path."""
    return [*_MODULE_DIR.parents, Path.cwd()]


def resolve_rules_path(configured: str) -> Path:
    """Resolve the contract path, searching upwards for a relative path."""
    path = Path(configured)
    if path.is_absolute():
        return path

    for root in _candidate_roots():
        candidate = root / path
        if candidate.is_file():
            return candidate

    # Nothing matched: report the repo-root-relative location so the error names
    # the path the operator is expected to provide.
    return _MODULE_DIR.parents[2] / path


def _schema_path_for(rules_path: Path) -> Path:
    return rules_path.with_name("game_rules.schema.json")


@lru_cache(maxsize=4)
def _load_cached(resolved: str) -> tuple[dict[str, Any], str]:
    rules_path = Path(resolved)
    if not rules_path.is_file():
        raise RulesNotFoundError(f"game rules contract not found at {rules_path}")

    raw = rules_path.read_bytes()
    data: dict[str, Any] = json.loads(raw.decode("utf-8"))

    schema_path = _schema_path_for(rules_path)
    if not schema_path.is_file():
        raise RulesNotFoundError(f"game rules schema not found at {schema_path}")

    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    errors = sorted(
        Draft202012Validator(schema).iter_errors(data),
        key=lambda err: [str(part) for part in err.absolute_path],
    )
    if errors:
        first = errors[0]
        location = ".".join(str(part) for part in first.absolute_path) or "<root>"
        raise RulesInvalidError(f"contract invalid at {location}: {first.message}")

    return data, hashlib.sha256(raw).hexdigest()


def load_rules(configured_path: str) -> tuple[dict[str, Any], str]:
    """Return ``(rules, sha256_hex)`` for the configured contract path."""
    return _load_cached(str(resolve_rules_path(configured_path)))


def rules_etag(configured_path: str) -> str:
    """Strong ETag for the contract bytes, quoted per RFC 9110."""
    _data, digest = load_rules(configured_path)
    return f'"{digest}"'


def clear_cache() -> None:
    """Drop the parsed contract, for tests that rewrite the file."""
    _load_cached.cache_clear()
