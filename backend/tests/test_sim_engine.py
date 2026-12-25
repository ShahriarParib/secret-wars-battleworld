"""The server engine must match ``contracts/parity_vectors.json`` exactly.

The same 22 golden vectors pin the TypeScript engine in
``frontend/src/engine/tests/engine.test.ts``. Both sides passing the same file is what
makes a client-submitted replay checkable: the server's re-run and the browser's run
cannot disagree about the maths.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from app.services import sim_engine

REPO_ROOT = Path(__file__).resolve().parents[2]
VECTORS: dict[str, Any] = json.loads(
    (REPO_ROOT / "contracts" / "parity_vectors.json").read_text(encoding="utf-8")
)
TOLERANCE: float = VECTORS["float_tolerance"]


def _vector_ids() -> list[str]:
    return [str(vector["id"]) for vector in VECTORS["vectors"]]


def test_twenty_two_unique_vectors_present() -> None:
    ids = _vector_ids()
    assert len(ids) == 22
    assert len(set(ids)) == 22


@pytest.mark.parametrize("vector", VECTORS["vectors"], ids=_vector_ids())
def test_vector(vector: dict[str, Any]) -> None:
    op = vector["op"]
    data = vector["input"]

    if op == "mulberry32":
        pairs = sim_engine.mulberry32_sequence(int(data["seed"]), int(data["count"]))
        assert [value for _state, value in pairs] == vector["expected_uint32"]
        for (_state, value), expected in zip(pairs, vector["expected_floats"], strict=True):
            assert sim_engine.mulberry32_float(value) == pytest.approx(expected, abs=TOLERANCE)

    elif op == "calcDamage":
        assert (
            sim_engine.calc_damage(
                atk=int(data["atk"]),
                power_pct=int(data["power_pct"]),
                def_=int(data["def"]),
                crit=bool(data["crit"]),
                target_broken=bool(data["target_broken"]),
                crit_mult_pct=int(data["crit_mult_pct"]),
                break_mult_pct=int(data["break_mult_pct"]),
                body_part_pct=int(data["body_part_pct"]),
            )
            == vector["expected"]
        )

    elif op == "calcIncomingDamage":
        assert (
            sim_engine.calc_incoming_damage(
                raw=int(data["raw"]), def_=int(data["def"]), shield=int(data["shield"])
            )
            == vector["expected"]
        )

    elif op == "capReflect":
        mitigated = sim_engine.calc_mitigated(raw=int(data["raw"]), def_=int(data["def"]))
        assert mitigated == vector["intermediate"]["mitigated"]
        assert (
            sim_engine.calc_cap_reflect(
                mitigated,
                int(data["reflect_pct"]),
                int(data["reflect_cap"]),
            )
            == vector["expected"]
        )

    elif op == "score":
        score = sim_engine.calc_score(
            base_points=int(data["base_points"]),
            par_turns=int(data["par_turns"]),
            turns_taken=int(data["turns_taken"]),
            no_damage=bool(data["no_damage"]),
            difficulty_pct=int(data["difficulty_pct"]),
            points_per_turn_saved=int(data["points_per_turn_saved"]),
            par_bonus=int(data["par_bonus"]),
            no_damage_bonus=int(data["no_damage_bonus"]),
        )
        assert score == vector["expected"]
        assert score == sim_engine.calc_score(
            base_points=int(data["base_points"]),
            par_turns=int(data["par_turns"]),
            turns_taken=int(data["turns_taken"]),
            no_damage=bool(data["no_damage"]),
            difficulty_pct=int(data["difficulty_pct"]),
            points_per_turn_saved=int(data["points_per_turn_saved"]),
            par_bonus=int(data["par_bonus"]),
            no_damage_bonus=int(data["no_damage_bonus"]),
        )

    else:  # pragma: no cover - guards against an unhandled op slipping in
        pytest.fail(f"unhandled vector op: {op}")


def test_score_vectors_rank_and_assist_match_the_contract() -> None:
    cutoffs = {
        "S+": 20000,
        "S": 15000,
        "A": 11500,
        "B": 8000,
        "C": 0,
    }
    for vector in VECTORS["vectors"]:
        if vector["op"] != "score":
            continue
        score = int(vector["expected"])
        assert sim_engine.rank_for_score(score, cutoffs) == vector["expected_rank"]
        assert sim_engine.calc_assist_score(score, 75) == vector["expected_assist_score"]


def test_turn_bonus_matches_every_score_vector_intermediate() -> None:
    for vector in VECTORS["vectors"]:
        if vector["op"] != "score":
            continue
        data = vector["input"]
        assert (
            sim_engine.calc_turn_bonus(
                int(data["par_turns"]),
                int(data["turns_taken"]),
                int(data["points_per_turn_saved"]),
            )
            == vector["intermediate"]["turn_bonus"]
        )


def test_imul_matches_javascript_signed_semantics() -> None:
    # Math.imul returns a signed int32; the engine reads the same bits as uint32.
    assert sim_engine._imul_signed(0xFFFFFFFF, 0xFFFFFFFF) == 1
    assert sim_engine._imul_signed(0x80000000, 2) == 0
    assert sim_engine._imul_signed(3, 0x7FFFFFFF) == 2147483645
    assert sim_engine._imul_signed(0x7FFFFFFF, 0x7FFFFFFF) == 1
    assert sim_engine._imul32(0xFFFFFFFF, 0xFFFFFFFF) == 1


def test_prng_rejects_invalid_bounds_and_percents() -> None:
    with pytest.raises(sim_engine.EngineError):
        sim_engine.next_int(0, 0)
    with pytest.raises(sim_engine.EngineError):
        sim_engine.next_int(0, -1)
    with pytest.raises(sim_engine.EngineError):
        sim_engine.next_percent(0, 101)
    with pytest.raises(sim_engine.EngineError):
        sim_engine.next_percent(0, -1)


def test_percent_draw_boundaries() -> None:
    state = sim_engine.create_prng(5)
    for _ in range(50):
        state, _value, hit = sim_engine.next_percent(state, 0)
        assert hit is False
        state, _value, hit = sim_engine.next_percent(state, 100)
        assert hit is True
