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
ARC_TRIAL_ID = "arc_calibration"
DOOM_TOTAL_HP = 3900
DOOM_PHASE_HP = [1365, 1365, 1170]
DIFFICULTY_PCT = {"STANDARD": 100, "HEROIC": 125, "INCURSION": 160}
RANK_CUTOFFS = {"S+": 20000, "S": 15000, "A": 11500, "B": 8000, "C": 0}
ASSIST_MULT_PCT = 75
SYNERGY_COUNT = 5
TRIAL_COUNT = 4
RELIC_COUNT = 8

# The live-combat layer. Every one of these is read by the stage and by the engine's
# lane resolution, so a typo here has to fail before it reaches either.
LANE_COUNT = 3
LIVE_TICK_RATE_HZ = 60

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
                "charges",
                "reload_ticks",
                "level_power_bonus_pct",
                "max_level",
                "energy_cost",
                "energy_gain",
                "break_pips",
            )
            for field in numeric_fields:
                if not isinstance(ability[field], int):
                    errors.append(f"{hero['id']}.{slot}: {field} must be an integer")
            costs = ability["level_costs"]
            if len(costs) != ability["max_level"] - 1:
                errors.append(
                    f"{hero['id']}.{slot}: level_costs must hold max_level - 1 entries"
                )
            if any(not isinstance(cost, int) or cost <= 0 for cost in costs):
                errors.append(f"{hero['id']}.{slot}: level_costs must be positive integers")
            if ability["charges"] <= 0 or ability["reload_ticks"] <= 0:
                errors.append(f"{hero['id']}.{slot}: charges and reload_ticks must be positive")
        basic, skill, ult = (hero["kit"][slot] for slot in ("basic", "skill", "ult"))
        if not basic["charges"] > skill["charges"] > ult["charges"]:
            errors.append(f"{hero['id']}: stronger attacks must carry fewer charges")
        if not basic["reload_ticks"] < skill["reload_ticks"] < ult["reload_ticks"]:
            errors.append(f"{hero['id']}: stronger attacks must reload more slowly")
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

    return errors


def check_timing(rules: dict[str, Any]) -> list[str]:
    """Validate the presentation windows the stage and the trial read.

    The stage draws shrinking rings and a parry telegraph, and a window wider than the
    animation it belongs to would be unwinnable or free. These ordering invariants are
    the ones a client cannot repair at runtime, so they fail here instead.
    """
    errors: list[str] = []
    timing = rules["timing"]

    ring = timing["combat_ring"]
    if not ring["perfect_window_ms"] <= ring["good_window_ms"] <= ring["shrink_ms"]:
        errors.append(
            "timing.combat_ring must satisfy perfect_window_ms <= good_window_ms <= shrink_ms"
        )

    parry = timing["parry"]
    if not parry["perfect_window_ms"] <= parry["window_ms"] <= parry["telegraph_ms"]:
        errors.append("timing.parry must satisfy perfect_window_ms <= window_ms <= telegraph_ms")

    feedback = timing["feedback"]
    if feedback["hitstop_crit_ms"] < feedback["hitstop_ms"]:
        errors.append("timing.feedback.hitstop_crit_ms must not be shorter than hitstop_ms")

    live = timing["live"]
    if live["iframe_ms"] < live["dash_ms"]:
        errors.append("timing.live.iframe_ms must cover the dash it protects")
    if live["telegraph_ms"] <= 0 or live["auto_basic_ms"] <= 0:
        errors.append("timing.live.telegraph_ms and auto_basic_ms must be positive")

    return errors


def check_live(rules: dict[str, Any]) -> list[str]:
    """Validate the live-combat blocks the stage and the engine read.

    The lane count and the tick rate are structural: the stage lays out its lanes from
    one and steps its simulation at the other, so neither may drift from the values the
    rest of the build assumes.
    """
    errors: list[str] = []
    combat = rules["combat"]

    defense = combat["defense"]
    if defense["lanes"] != LANE_COUNT:
        errors.append(f"combat.defense.lanes must be {LANE_COUNT}, got {defense['lanes']}")
    if not 0 <= defense["guard_mitigation_pct"] < 100:
        errors.append("combat.defense.guard_mitigation_pct must be in 0..99")
    if defense["beam_reflect_pct"] > 100:
        errors.append("combat.defense.beam_reflect_pct must not exceed 100")

    hot_swap = combat["hot_swap"]
    threshold = combat["turn_queue"]["ctb_threshold"]
    if hot_swap["charge_grant"] != threshold:
        errors.append(
            "combat.hot_swap.charge_grant must equal combat.turn_queue.ctb_threshold, "
            f"got {hot_swap['charge_grant']} and {threshold}"
        )

    if rules["game"]["tick_rate_hz"] != LIVE_TICK_RATE_HZ:
        errors.append(
            f"game.tick_rate_hz must be {LIVE_TICK_RATE_HZ}, got {rules['game']['tick_rate_hz']}"
        )

    return errors


def check_body_parts(rules: dict[str, Any]) -> list[str]:
    """Validate the aimed-attack block the engine scales a hit by.

    The default part is the one an ability action that names no part resolves against, so
    it has to be neutral: any other value would silently re-price every replay recorded
    before aiming existed.
    """
    errors: list[str] = []
    block = rules["combat"]["body_parts"]
    parts = block["parts"]
    ids = [part["id"] for part in parts]

    if len(ids) != len(set(ids)):
        errors.append(f"combat.body_parts.parts ids must be unique, got {ids}")

    by_id = {part["id"]: part for part in parts}
    regions = [part["region"] for part in parts]
    if len(regions) != len(set(regions)):
        errors.append(f"combat.body_parts.parts regions must be unique, got {regions}")

    default = by_id.get(block["default_id"])
    if default is None:
        errors.append(
            f"combat.body_parts.default_id {block['default_id']!r} is not one of {sorted(by_id)}"
        )
    elif default["damage_pct"] != 100 or default["extra_break_pips"] != 0:
        errors.append(
            "combat.body_parts.default_id must name a neutral part "
            f"(damage_pct 100, extra_break_pips 0), got {default}"
        )

    return errors


def check_trials(rules: dict[str, Any]) -> list[str]:
    """Validate the Arc Calibration mini-game tuning.

    Only the trial that ships the mini-game carries an ``arc`` block; the others are
    gated to a later slice. The block is required here because the frontend reads every
    number from it, so a missing or self-contradictory block must fail before a build.
    """
    errors: list[str] = []
    trial = next((t for t in rules["trials"] if t["id"] == ARC_TRIAL_ID), None)
    if trial is None:
        return [f"trial {ARC_TRIAL_ID} is missing"]

    arc = trial.get("arc")
    if arc is None:
        return [f"trial {ARC_TRIAL_ID} must carry an arc block"]

    if arc["overdrive_sweet_spot_deg"] < arc["sweet_spot_deg"]:
        errors.append(
            f"{ARC_TRIAL_ID}.arc.overdrive_sweet_spot_deg must not be narrower than sweet_spot_deg"
        )
    if arc["overdrive_mult_pct"] < 100:
        errors.append(f"{ARC_TRIAL_ID}.arc.overdrive_mult_pct must be at least 100")
    if arc["heat_per_miss_pct"] > arc["heat_max_pct"]:
        errors.append(f"{ARC_TRIAL_ID}.arc.heat_per_miss_pct must not exceed heat_max_pct")
    if arc["vent_ms"] >= arc["duration_ms"]:
        errors.append(f"{ARC_TRIAL_ID}.arc.vent_ms must be shorter than duration_ms")
    if arc["rearm_ms"] >= arc["duration_ms"]:
        errors.append(f"{ARC_TRIAL_ID}.arc.rearm_ms must be shorter than duration_ms")
    if arc["max_spin_deg_per_s"] < arc["base_spin_deg_per_s"]:
        errors.append(
            f"{ARC_TRIAL_ID}.arc.max_spin_deg_per_s must not be below base_spin_deg_per_s"
        )
    if arc["sweet_spot_deg"] * 2 > 360:
        errors.append(f"{ARC_TRIAL_ID}.arc.sweet_spot_deg must leave part of the circle unlit")
    if arc["points_per_good"] > arc["points_per_perfect"]:
        errors.append(f"{ARC_TRIAL_ID}.arc.points_per_good must not exceed points_per_perfect")

    cutoffs = trial["rank_cutoffs"]
    if not cutoffs["S"] >= cutoffs["A"] >= cutoffs["B"]:
        errors.append(f"{ARC_TRIAL_ID}.rank_cutoffs must be descending")

    return errors


def check_progression(rules: dict[str, Any]) -> list[str]:
    """Validate the persistent-progression block the profile and the hero card read.

    A level buys a tier, so the cost table and the top level have to line up with the
    tier ladder. A task naming a hero the roster does not have could never be completed,
    so it fails here rather than silently never paying out.
    """
    errors: list[str] = []
    progression = rules["progression"]
    max_level = progression["max_level"]

    top_tier = max(tier["tier"] for hero in rules["heroes"] for tier in hero["tiers"])
    if max_level - 1 != top_tier:
        errors.append(
            f"progression.max_level must be one above the top tier ({top_tier}), got {max_level}"
        )

    costs = progression["level_up_cost"]
    if len(costs) != max_level - 1:
        errors.append(
            f"progression.level_up_cost must hold max_level - 1 entries, got {len(costs)}"
        )

    hero_ids = {hero["id"] for hero in rules["heroes"]}
    task_ids: set[str] = set()
    for task in progression["tasks"]:
        if task["id"] in task_ids:
            errors.append(f"progression.tasks: duplicate task id {task['id']}")
        task_ids.add(task["id"])
        if task["hero_id"] not in hero_ids:
            errors.append(f"progression.tasks.{task['id']}: unknown hero {task['hero_id']}")
        if task["goal"] < 1:
            errors.append(f"progression.tasks.{task['id']}: goal must be positive")

    return errors


def check_mini_trials(rules: dict[str, Any]) -> list[str]:
    """Validate the three mini-game blocks added alongside Arc Calibration.

    Each trial that ships a mini-game must carry exactly its own block, so a screen can
    never be handed a trial whose tuning it cannot read.
    """
    errors: list[str] = []
    blocks = {
        "vibranium_ricochet": "ricochet",
        "bifrost_forge_surge": "forge",
        "sanctum_sigil_trace": "sigil",
    }
    by_id = {trial["id"]: trial for trial in rules["trials"]}

    for trial_id, block in blocks.items():
        trial = by_id.get(trial_id)
        if trial is None:
            errors.append(f"trial {trial_id} is missing")
            continue
        tuning = trial.get(block)
        if tuning is None:
            errors.append(f"{trial_id} must carry a {block} block")
            continue
        if tuning["rearm_ms"] >= tuning["duration_ms"]:
            errors.append(f"{trial_id}.{block}.rearm_ms must be shorter than duration_ms")
        if tuning["points_per_good"] > tuning["points_per_perfect"]:
            errors.append(
                f"{trial_id}.{block}.points_per_good must not exceed points_per_perfect"
            )
        cutoffs = trial["rank_cutoffs"]
        if not cutoffs["S"] >= cutoffs["A"] >= cutoffs["B"]:
            errors.append(f"{trial_id}.rank_cutoffs must be descending")

    ricochet = by_id.get("vibranium_ricochet", {}).get("ricochet")
    if ricochet is not None:
        if ricochet["min_sweep_ms"] > ricochet["base_sweep_ms"]:
            errors.append(
                "vibranium_ricochet.ricochet.min_sweep_ms must not exceed base_sweep_ms"
            )
        if ricochet["combo_mult_pct"] < 100:
            errors.append("vibranium_ricochet.ricochet.combo_mult_pct must be at least 100")

    forge = by_id.get("bifrost_forge_surge", {}).get("forge")
    if forge is not None:
        if forge["min_cycle_ms"] > forge["base_cycle_ms"]:
            errors.append("bifrost_forge_surge.forge.min_cycle_ms must not exceed base_cycle_ms")
        if forge["stall_ms"] >= forge["duration_ms"]:
            errors.append("bifrost_forge_surge.forge.stall_ms must be shorter than duration_ms")
        if forge["instability_pct_per_miss"] > forge["instability_max_pct"]:
            errors.append(
                "bifrost_forge_surge.forge.instability_pct_per_miss must not exceed "
                "instability_max_pct"
            )

    sigil = by_id.get("sanctum_sigil_trace", {}).get("sigil")
    if sigil is not None:
        if sigil["max_spin_deg_per_s"] < sigil["base_spin_deg_per_s"]:
            errors.append(
                "sanctum_sigil_trace.sigil.max_spin_deg_per_s must not be below "
                "base_spin_deg_per_s"
            )
        if sigil["sweet_spot_deg"] * 2 > 360:
            errors.append(
                "sanctum_sigil_trace.sigil.sweet_spot_deg must leave part of the ring unlit"
            )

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
        *check_timing(rules),
        *check_live(rules),
        *check_body_parts(rules),
        *check_progression(rules),
        *check_trials(rules),
        *check_mini_trials(rules),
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
