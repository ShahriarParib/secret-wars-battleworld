"""Regenerate contracts/parity_vectors.json from the Python reference math.

Run from the repository root:

    cd backend && uv run python ../scripts/gen_parity_vectors.py

The generated file is committed. Both the Python tests and the TypeScript engine
tests read it, so a drift in either implementation fails CI.
"""

from __future__ import annotations

import importlib
import json
import sys
from pathlib import Path
from types import ModuleType

REPO_ROOT = Path(__file__).resolve().parent.parent

# The script is run as `cd backend && uv run python ../scripts/gen_parity_vectors.py`,
# so the backend package is not on sys.path until we add it. importlib keeps this a
# plain call instead of a late module-level import statement.
sys.path.insert(0, str(REPO_ROOT / "backend"))
rules_math: ModuleType = importlib.import_module("app.core.rules_math")

RULES = json.loads((REPO_ROOT / "contracts" / "game_rules.v1.json").read_text(encoding="utf-8"))
CONST = RULES["constants"]
SCORING = RULES["scoring"]


def damage_vector(
    name: str,
    *,
    atk: int,
    power_pct: int,
    def_: int,
    crit: bool,
    target_broken: bool,
    body_part_pct: int = 100,
) -> dict[str, object]:
    return {
        "id": name,
        "op": "calcDamage",
        "input": {
            "atk": atk,
            "power_pct": power_pct,
            "def": def_,
            "crit": crit,
            "target_broken": target_broken,
            "crit_mult_pct": CONST["crit_mult_pct"],
            "break_mult_pct": CONST["break_mult_pct"],
            "body_part_pct": body_part_pct,
        },
        "expected": rules_math.calc_damage(
            atk=atk,
            power_pct=power_pct,
            def_=def_,
            crit=crit,
            target_broken=target_broken,
            crit_mult_pct=CONST["crit_mult_pct"],
            break_mult_pct=CONST["break_mult_pct"],
            body_part_pct=body_part_pct,
        ),
    }


def incoming_vector(name: str, *, raw: int, def_: int, shield: int) -> dict[str, object]:
    return {
        "id": name,
        "op": "calcIncomingDamage",
        "input": {"raw": raw, "def": def_, "shield": shield},
        "expected": rules_math.calc_incoming_damage(raw=raw, def_=def_, shield=shield),
    }


def reflect_vector(
    name: str, *, raw: int, def_: int, reflect_pct: int, reflect_cap: int
) -> dict[str, object]:
    mitigated = rules_math.calc_mitigated(raw=raw, def_=def_)
    return {
        "id": name,
        "op": "capReflect",
        "input": {
            "raw": raw,
            "def": def_,
            "reflect_pct": reflect_pct,
            "reflect_cap": reflect_cap,
        },
        "intermediate": {"mitigated": mitigated},
        "expected": rules_math.calc_cap_reflect(
            mitigated=mitigated, reflect_pct=reflect_pct, reflect_cap=reflect_cap
        ),
    }


def score_vector(
    name: str,
    *,
    par_turns: int,
    turns_taken: int,
    no_damage: bool,
    difficulty_id: str,
) -> dict[str, object]:
    difficulty = next(d for d in RULES["difficulty"] if d["id"] == difficulty_id)
    score = rules_math.calc_score(
        base_points=SCORING["base_points"],
        par_turns=par_turns,
        turns_taken=turns_taken,
        no_damage=no_damage,
        difficulty_pct=difficulty["multiplier_pct"],
        points_per_turn_saved=SCORING["points_per_turn_saved"],
        par_bonus=SCORING["par_bonus"],
        no_damage_bonus=SCORING["no_damage_bonus"],
    )
    return {
        "id": name,
        "op": "score",
        "input": {
            "base_points": SCORING["base_points"],
            "par_turns": par_turns,
            "turns_taken": turns_taken,
            "no_damage": no_damage,
            "difficulty_id": difficulty_id,
            "difficulty_pct": difficulty["multiplier_pct"],
            "points_per_turn_saved": SCORING["points_per_turn_saved"],
            "par_bonus": SCORING["par_bonus"],
            "no_damage_bonus": SCORING["no_damage_bonus"],
        },
        "intermediate": {
            "turn_bonus": rules_math.calc_turn_bonus(
                par_turns=par_turns,
                turns_taken=turns_taken,
                points_per_turn_saved=SCORING["points_per_turn_saved"],
            )
        },
        "expected": score,
        "expected_rank": rules_math.rank_for_score(score, SCORING["rank_cutoffs"]),
        "expected_assist_score": rules_math.calc_assist_score(
            score=score, assist_mult_pct=SCORING["assist_mult_pct"]
        ),
    }


def mulberry_vector(name: str, *, seed: int, count: int) -> dict[str, object]:
    pairs = rules_math.mulberry32_sequence(seed, count)
    return {
        "id": name,
        "op": "mulberry32",
        "input": {"seed": seed, "count": count},
        "expected_uint32": [value for _state, value in pairs],
        "expected_floats": [rules_math.mulberry32_float(value) for _state, value in pairs],
    }


def build() -> dict[str, object]:
    vectors: list[dict[str, object]] = [
        mulberry_vector("mulberry_seed_0", seed=0, count=4),
        mulberry_vector("mulberry_seed_1", seed=1, count=4),
        mulberry_vector("mulberry_seed_42", seed=42, count=4),
        mulberry_vector("mulberry_seed_max", seed=0xFFFFFFFF, count=3),
        damage_vector(
            "damage_basic_no_mods",
            atk=120,
            power_pct=100,
            def_=110,
            crit=False,
            target_broken=False,
        ),
        damage_vector(
            "damage_skill_crit",
            atk=165,
            power_pct=220,
            def_=110,
            crit=True,
            target_broken=False,
        ),
        damage_vector(
            "damage_broken_target",
            atk=185,
            power_pct=380,
            def_=150,
            crit=False,
            target_broken=True,
        ),
        damage_vector(
            "damage_crit_and_broken",
            atk=185,
            power_pct=380,
            def_=150,
            crit=True,
            target_broken=True,
        ),
        damage_vector(
            "damage_minimum_floor",
            atk=1,
            power_pct=1,
            def_=9999,
            crit=False,
            target_broken=False,
        ),
        damage_vector(
            "damage_zero_defense",
            atk=140,
            power_pct=200,
            def_=0,
            crit=False,
            target_broken=False,
        ),
        damage_vector(
            "damage_aimed_head",
            atk=150,
            power_pct=220,
            def_=110,
            crit=False,
            target_broken=False,
            body_part_pct=150,
        ),
        damage_vector(
            "damage_aimed_leg_crit_broken",
            atk=185,
            power_pct=380,
            def_=150,
            crit=True,
            target_broken=True,
            body_part_pct=70,
        ),
        incoming_vector("incoming_no_shield", raw=500, def_=120, shield=0),
        incoming_vector("incoming_partial_shield", raw=500, def_=120, shield=100),
        incoming_vector("incoming_shield_absorbs_all", raw=500, def_=120, shield=1000),
        reflect_vector("reflect_under_cap", raw=400, def_=150, reflect_pct=35, reflect_cap=400),
        reflect_vector("reflect_at_cap", raw=2000, def_=150, reflect_pct=35, reflect_cap=400),
        reflect_vector(
            "reflect_mirror_aegis_synergy", raw=900, def_=90, reflect_pct=50, reflect_cap=600
        ),
        score_vector(
            "score_standard_under_par",
            par_turns=10,
            turns_taken=7,
            no_damage=False,
            difficulty_id="STANDARD",
        ),
        score_vector(
            "score_heroic_no_damage",
            par_turns=10,
            turns_taken=9,
            no_damage=True,
            difficulty_id="HEROIC",
        ),
        score_vector(
            "score_incursion_over_par",
            par_turns=16,
            turns_taken=20,
            no_damage=False,
            difficulty_id="INCURSION",
        ),
        score_vector(
            "score_standard_exactly_par",
            par_turns=10,
            turns_taken=10,
            no_damage=True,
            difficulty_id="STANDARD",
        ),
    ]

    assert len(vectors) == 22, f"expected 22 vectors, built {len(vectors)}"

    return {
        "contract_version": RULES["contract_version"],
        "note": (
            "Golden vectors pinning the Python and TypeScript implementations of the "
            "formulas in contracts/game_rules.v1.json. Integer results must match exactly; "
            "mulberry32 floats are compared with a 1e-12 tolerance."
        ),
        "float_tolerance": 1e-12,
        "vectors": vectors,
    }


def main() -> None:
    out_path = REPO_ROOT / "contracts" / "parity_vectors.json"
    payload = build()
    out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    vectors = payload["vectors"]
    assert isinstance(vectors, list)
    print(f"wrote {out_path} with {len(vectors)} vectors")


if __name__ == "__main__":
    main()
