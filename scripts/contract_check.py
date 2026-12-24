"""Validate contracts/game_rules.v1.json against its schema and invariants.

Run from the repository root:

    cd backend && uv run python ../scripts/contract_check.py

Exits non-zero and prints every problem it finds. This is the same script the
`contract-check` CI job runs, so a local pass means the same thing as a green
job. It is intentionally strict: the contract is the single source of truth for
balance and scoring, so silent drift is the failure mode this guards against.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

REPO_ROOT = Path(__file__).resolve().parent.parent
CONTRACTS = REPO_ROOT / "contracts"
RULES_PATH = CONTRACTS / "game_rules.v1.json"
SCHEMA_PATH = CONTRACTS / "game_rules.schema.json"

HERO_IDS = {"iron_man_mk85", "captain_america", "thor_stormbreaker", "doctor_strange"}
BARON_IDS = {"ultron_prime", "baron_mordo", "baron_maestro", "proxima_midnight"}
DOOM_ID = "god_emperor_doom"
DOOM_TOTAL_HP = 3900
DOOM_PHASE_HP = [1365, 1365, 1170]
DIFFICULTY_PCT = {"STANDARD": 100, "HEROIC": 125, "INCURSION": 160}
RANK_CUTOFFS = {"S+": 20000, "S": 15000, "A": 11500, "B": 8000, "C": 0}
ASSIST_MULT_PCT = 75
SYNERGY_COUNT = 5
TRIAL_COUNT = 4
RELIC_COUNT = 8

# Combat gauges. The engine reads these; nothing about them may be hardcoded in
# TypeScript, so a typo here has to fail before it reaches the engine.
CTB_THRESHOLD = 1000
RAGE_MIN = 0
RAGE_MAX = 100
SYNERGY_MIN = 0
SYNERGY_MAX = 200
ABILITY_SLOTS = ("basic", "skill", "ult")


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def check_schema(rules: dict[str, Any], schema: dict[str, Any]) -> list[str]:
    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema)
    return [
        f"schema: {'.'.join(str(p) for p in err.absolute_path) or '<root>'}: {err.message}"
        for err in sorted(
            validator.iter_errors(rules),
            key=lambda err: [str(part) for part in err.absolute_path],
        )
    ]


def check_roster(rules: dict[str, Any]) -> list[str]:
    errors: list[str] = []

    hero_ids = {hero["id"] for hero in rules["heroes"]}
    if hero_ids != HERO_IDS:
        errors.append(f"hero roster must be exactly {sorted(HERO_IDS)}, got {sorted(hero_ids)}")

    barons = [v for v in rules["villains"] if v.get("baron")]
    baron_ids = {v["id"] for v in barons}
    if baron_ids != BARON_IDS:
        errors.append(f"baron roster must be exactly {sorted(BARON_IDS)}, got {sorted(baron_ids)}")

    gate = rules["gates"]["doomstadt"]
    if gate["requires_all_barons_defeated"] is not True:
        errors.append("gates.doomstadt.requires_all_barons_defeated must be true")
    if set(gate["baron_ids"]) != BARON_IDS:
        errors.append("gates.doomstadt.baron_ids must list all four Barons")

    return errors


def check_heroes(rules: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    for hero in rules["heroes"]:
        tiers = [tier["tier"] for tier in hero["tiers"]]
        if tiers != [0, 1, 2, 3]:
            errors.append(f"{hero['id']}: tiers must be exactly 0,1,2,3 in order, got {tiers}")
        for tier in hero["tiers"]:
            for stat in ("hp", "atk", "def", "spd", "crit"):
                if not isinstance(tier[stat], int):
                    errors.append(f"{hero['id']} tier {tier['tier']}: {stat} must be an integer")
        for slot in ("basic", "skill", "ult"):
            ability = hero["kit"][slot]
            numeric_fields = (
                "power_pct",
                "cooldown_turns",
                "energy_cost",
                "energy_gain",
                "break_pips",
            )
            for field in numeric_fields:
                if not isinstance(ability[field], int):
                    errors.append(f"{hero['id']}.{slot}: {field} must be an integer")
    return errors


def check_counts(rules: dict[str, Any]) -> list[str]:
    errors: list[str] = []

    if len(rules["synergies"]) != SYNERGY_COUNT:
        errors.append(f"expected {SYNERGY_COUNT} synergies, got {len(rules['synergies'])}")
    if len(rules["trials"]) != TRIAL_COUNT:
        errors.append(f"expected {TRIAL_COUNT} trials, got {len(rules['trials'])}")
    if len(rules["relics"]) != RELIC_COUNT:
        errors.append(f"expected {RELIC_COUNT} relics, got {len(rules['relics'])}")

    for baron in (v for v in rules["villains"] if v.get("baron")):
        if len(baron["relics"]) != 2:
            errors.append(f"{baron['id']}: expected 2 relics, got {len(baron['relics'])}")
        owned = {relic["id"] for relic in rules["relics"] if relic["baron_id"] == baron["id"]}
        if owned != set(baron["relics"]):
            errors.append(
                f"{baron['id']}: relic ids {sorted(baron['relics'])} do not match {sorted(owned)}"
            )

    return errors


def check_doom(rules: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    doom = next((v for v in rules["villains"] if v["id"] == DOOM_ID), None)
    if doom is None:
        return [f"{DOOM_ID} is missing"]

    phases = doom["phases"]
    if len(phases) != 3:
        errors.append(f"{DOOM_ID} must have exactly 3 phases, got {len(phases)}")

    hp = [phase["hp"] for phase in phases]
    if hp != DOOM_PHASE_HP:
        errors.append(f"{DOOM_ID} phase hp must be {DOOM_PHASE_HP}, got {hp}")
    if sum(hp) != DOOM_TOTAL_HP:
        errors.append(f"{DOOM_ID} total hp must be {DOOM_TOTAL_HP}, got {sum(hp)}")
    if doom["hp"] != DOOM_TOTAL_HP:
        errors.append(f"{DOOM_ID}.hp must be {DOOM_TOTAL_HP}, got {doom['hp']}")

    if not any(move["name"] == "BEYONDER COLLAPSE" for phase in phases for move in phase["moves"]):
        errors.append(f"{DOOM_ID} must include the BEYONDER COLLAPSE move")

    return errors


def check_combat(rules: dict[str, Any]) -> list[str]:
    """Validate the combat section the engine reads its gauges from."""
    errors: list[str] = []
    combat = rules["combat"]

    if combat["turn_queue"]["ctb_threshold"] != CTB_THRESHOLD:
        errors.append(
            f"combat.turn_queue.ctb_threshold must be {CTB_THRESHOLD}, "
            f"got {combat['turn_queue']['ctb_threshold']}"
        )

    rage = combat["rage"]
    if (rage["min"], rage["max"]) != (RAGE_MIN, RAGE_MAX):
        errors.append(f"combat.rage range must be {RAGE_MIN}..{RAGE_MAX}, got {rage}")
    if rage["gain_per_hit"] > rage["max"]:
        errors.append("combat.rage.gain_per_hit must not exceed combat.rage.max")
    if rage["gain_per_ally_down"] > rage["max"]:
        errors.append("combat.rage.gain_per_ally_down must not exceed combat.rage.max")

    attack = combat["villain_attack"]
    if attack["baron_target"] not in ("single", "all"):
        errors.append(
            f"combat.villain_attack.baron_target must be single or all, "
            f"got {attack['baron_target']}"
        )

    synergy = combat["synergy"]
    if (synergy["min"], synergy["max"]) != (SYNERGY_MIN, SYNERGY_MAX):
        errors.append(
            f"combat.synergy range must be {SYNERGY_MIN}..{SYNERGY_MAX}, got {synergy}"
        )
    if sorted(synergy["gain_by_slot"]) != sorted(ABILITY_SLOTS):
        errors.append(
            f"combat.synergy.gain_by_slot must cover exactly {list(ABILITY_SLOTS)}, "
            f"got {sorted(synergy['gain_by_slot'])}"
        )

    team_up = combat["team_up"]
    if team_up["requires_full_gauge"] and team_up["gauge_cost"] != synergy["max"]:
        errors.append(
            "combat.team_up.gauge_cost must equal combat.synergy.max when a full "
            f"gauge is required, got {team_up['gauge_cost']}"
        )

    # The countdown must point at a move that actually exists on Doom's final
    # phase, or the engine would announce a move it can never resolve.
    collapse = combat["beyonder_collapse"]
    doom = next((v for v in rules["villains"] if v["id"] == DOOM_ID), None)
    if doom is None:
        errors.append(f"{DOOM_ID} is missing")
    else:
        final_moves = {move["id"] for move in doom["phases"][-1]["moves"]}
        if collapse["move_id"] not in final_moves:
            errors.append(
                f"combat.beyonder_collapse.move_id {collapse['move_id']!r} is not a "
                f"move on Doom's final phase ({sorted(final_moves)})"
            )

    return errors


def check_scoring(rules: dict[str, Any]) -> list[str]:
    errors: list[str] = []

    scoring = rules["scoring"]
    if scoring["rank_cutoffs"] != RANK_CUTOFFS:
        errors.append(f"rank cutoffs must be {RANK_CUTOFFS}, got {scoring['rank_cutoffs']}")
    if scoring["assist_mult_pct"] != ASSIST_MULT_PCT:
        errors.append(f"assist mult must be {ASSIST_MULT_PCT}, got {scoring['assist_mult_pct']}")
    if rules["constants"]["assist_mult_pct"] != ASSIST_MULT_PCT:
        errors.append("constants.assist_mult_pct must match scoring.assist_mult_pct")

    found = {entry["id"]: entry["multiplier_pct"] for entry in rules["difficulty"]}
    if found != DIFFICULTY_PCT:
        errors.append(f"difficulty multipliers must be {DIFFICULTY_PCT}, got {found}")

    if "min_clear_ms" not in scoring:
        errors.append("scoring.min_clear_ms is required")

    return errors


def main() -> int:
    if not RULES_PATH.is_file():
        print(f"::error::missing contract {RULES_PATH}")
        return 1
    if not SCHEMA_PATH.is_file():
        print(f"::error::missing schema {SCHEMA_PATH}")
        return 1

    rules = load_json(RULES_PATH)
    schema = load_json(SCHEMA_PATH)

    errors = [
        *check_schema(rules, schema),
        *check_roster(rules),
        *check_heroes(rules),
        *check_counts(rules),
        *check_doom(rules),
        *check_combat(rules),
        *check_scoring(rules),
    ]

    if errors:
        for error in errors:
            print(f"::error::{error}")
        return 1

    barons = sum(1 for v in rules["villains"] if v.get("baron"))
    print(
        f"contract OK: {len(rules['heroes'])} heroes, {barons} barons, "
        f"{len(rules['relics'])} relics, Doom 3 phases / {DOOM_TOTAL_HP} hp"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
