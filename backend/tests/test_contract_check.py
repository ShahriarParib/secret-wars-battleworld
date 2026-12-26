"""The contract checker must fail on real drift, not just pass on good data."""

from __future__ import annotations

import copy
import importlib.util
import json
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "contract_check.py"


def _load_script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("contract_check", SCRIPT_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {SCRIPT_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


contract_check = _load_script()


@pytest.fixture
def rules() -> dict[str, Any]:
    data: dict[str, Any] = json.loads(
        (REPO_ROOT / "contracts" / "game_rules.v1.json").read_text(encoding="utf-8")
    )
    return data


@pytest.fixture
def schema() -> dict[str, Any]:
    data: dict[str, Any] = json.loads(
        (REPO_ROOT / "contracts" / "game_rules.schema.json").read_text(encoding="utf-8")
    )
    return data


def test_the_shipped_contract_passes_every_check(
    rules: dict[str, Any], schema: dict[str, Any]
) -> None:
    errors = [
        *contract_check.check_schema(rules, schema),
        *contract_check.check_roster(rules),
        *contract_check.check_heroes(rules),
        *contract_check.check_counts(rules),
        *contract_check.check_doom(rules),
        *contract_check.check_scoring(rules),
    ]

    assert errors == []


def test_schema_rejects_a_contract_missing_a_required_section(
    rules: dict[str, Any], schema: dict[str, Any]
) -> None:
    broken = copy.deepcopy(rules)
    del broken["scoring"]

    assert contract_check.check_schema(broken, schema)


def test_roster_check_catches_a_swapped_hero(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["heroes"][0]["id"] = "iron_man_mk50"

    errors = contract_check.check_roster(broken)

    assert any("hero roster" in error for error in errors)


def test_roster_check_catches_a_baron_removed_from_the_gate(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["gates"]["doomstadt"]["baron_ids"].pop()

    errors = contract_check.check_roster(broken)

    assert any("baron_ids" in error for error in errors)


def test_hero_check_catches_a_missing_tier(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["heroes"][0]["tiers"].pop()

    errors = contract_check.check_heroes(broken)

    assert any("tiers must be exactly 0,1,2,3" in error for error in errors)


def test_count_check_catches_a_missing_relic(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["relics"].pop()

    errors = contract_check.check_counts(broken)

    assert any("expected 8 relics" in error for error in errors)


def test_count_check_catches_a_relic_pointing_at_the_wrong_baron(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["relics"][0]["baron_id"] = "baron_mordo"

    errors = contract_check.check_counts(broken)

    assert any("relic ids" in error for error in errors)


def test_doom_check_catches_wrong_phase_hp(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["villains"][-1]["phases"][0]["hp"] = 1400

    errors = contract_check.check_doom(broken)

    assert any("phase hp" in error for error in errors)
    assert any("total hp" in error for error in errors)


def test_doom_check_catches_a_missing_beyonder_collapse(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    for phase in broken["villains"][-1]["phases"]:
        phase["moves"] = [m for m in phase["moves"] if m["name"] != "BEYONDER COLLAPSE"]

    errors = contract_check.check_doom(broken)

    assert any("BEYONDER COLLAPSE" in error for error in errors)


def test_scoring_check_catches_a_loosened_rank_cutoff(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["scoring"]["rank_cutoffs"]["S+"] = 18000

    errors = contract_check.check_scoring(broken)

    assert any("rank cutoffs" in error for error in errors)


def test_scoring_check_catches_a_changed_difficulty_multiplier(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["difficulty"][0]["multiplier_pct"] = 110

    errors = contract_check.check_scoring(broken)

    assert any("difficulty multipliers" in error for error in errors)


def test_body_parts_check_passes_on_the_shipped_contract(rules: dict[str, Any]) -> None:
    assert contract_check.check_body_parts(rules) == []


def test_body_parts_check_catches_a_non_neutral_default(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["combat"]["body_parts"]["default_id"] = "head"

    errors = contract_check.check_body_parts(broken)

    assert any("neutral part" in error for error in errors)


def test_body_parts_check_catches_an_unlisted_default(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    broken["combat"]["body_parts"]["default_id"] = "tail"

    errors = contract_check.check_body_parts(broken)

    assert any("is not one of" in error for error in errors)


def test_body_parts_check_catches_duplicate_ids_and_regions(rules: dict[str, Any]) -> None:
    broken = copy.deepcopy(rules)
    parts = broken["combat"]["body_parts"]["parts"]
    parts[1]["id"] = parts[0]["id"]
    parts[2]["region"] = parts[0]["region"]

    errors = contract_check.check_body_parts(broken)

    assert any("ids must be unique" in error for error in errors)
    assert any("regions must be unique" in error for error in errors)
