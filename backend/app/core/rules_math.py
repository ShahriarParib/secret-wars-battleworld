"""Deterministic game math.

This is the Python half of a cross-language contract: the TypeScript engine in
``frontend/src/engine/`` implements the same integer formulas, and
``contracts/parity_vectors.json`` pins both to identical outputs.

Every function is integer-only with floor division. No floats are involved in
damage or scoring, so results cannot drift between languages.

``mulberry32`` is the one exception: it returns uint32 values plus a float in
[0, 1). The float is derived by a single IEEE-754 division, which both
languages round identically.
"""

from __future__ import annotations

from typing import Final

UINT32_MAX: Final = 0xFFFFFFFF
UINT32_MOD: Final = 0x100000000
FLOAT_DIVISOR: Final = 4294967296.0


def _imul(a: int, b: int) -> int:
    """JavaScript ``Math.imul``: low 32 bits of the product, as a signed int32."""
    return ((a & UINT32_MAX) * (b & UINT32_MAX)) & UINT32_MAX


def mulberry32_next(state: int) -> tuple[int, int]:
    """Advance Mulberry32 by one step.

    Returns ``(new_state, value)`` where both are uint32. The caller owns the
    state; nothing here is global or random.
    """
    state = (state + 0x6D2B79F5) & UINT32_MAX
    t = state
    t = _imul(t ^ (t >> 15), t | 1)
    t = (t ^ ((t + _imul(t ^ (t >> 7), t | 61)) & UINT32_MAX)) & UINT32_MAX
    value = (t ^ (t >> 14)) & UINT32_MAX
    return state, value


def mulberry32_float(value: int) -> float:
    """Convert a uint32 output to the canonical float in [0, 1)."""
    return value / FLOAT_DIVISOR


def mulberry32_sequence(seed: int, count: int) -> list[tuple[int, int]]:
    """Return ``count`` ``(state, value)`` pairs starting from ``seed``."""
    state = seed & UINT32_MAX
    out: list[tuple[int, int]] = []
    for _ in range(count):
        state, value = mulberry32_next(state)
        out.append((state, value))
    return out


def calc_damage(
    *,
    atk: int,
    power_pct: int,
    def_: int,
    crit: bool,
    target_broken: bool,
    crit_mult_pct: int,
    break_mult_pct: int,
    body_part_pct: int = 100,
) -> int:
    """Outgoing damage, minimum 1.

    Steps, each flooring: base, crit multiplier, break multiplier, body part
    multiplier, then defense mitigation. ``body_part_pct`` defaults to 100 so an
    unaimed strike prices exactly as it did before aiming existed.
    """
    raw = atk * power_pct // 100
    if crit:
        raw = raw * crit_mult_pct // 100
    if target_broken:
        raw = raw * break_mult_pct // 100
    raw = raw * body_part_pct // 100
    mitigated = raw * 100 // (100 + def_)
    return max(1, mitigated)


def calc_incoming_damage(*, raw: int, def_: int, shield: int) -> int:
    """Damage that reaches HP after defense mitigation and shield absorption."""
    mitigated = raw * 100 // (100 + def_)
    absorbed = min(shield, mitigated)
    return mitigated - absorbed


def calc_mitigated(*, raw: int, def_: int) -> int:
    """Defense mitigation only, used as the reflect base."""
    return raw * 100 // (100 + def_)


def calc_cap_reflect(*, mitigated: int, reflect_pct: int, reflect_cap: int) -> int:
    """Damage reflected by Mirror Aegis, clamped to the cap."""
    return min(mitigated * reflect_pct // 100, reflect_cap)


def calc_turn_bonus(*, par_turns: int, turns_taken: int, points_per_turn_saved: int) -> int:
    """Points for finishing under par. Never negative."""
    return max(0, par_turns - turns_taken) * points_per_turn_saved


def calc_score(
    *,
    base_points: int,
    par_turns: int,
    turns_taken: int,
    no_damage: bool,
    difficulty_pct: int,
    points_per_turn_saved: int,
    par_bonus: int,
    no_damage_bonus: int,
) -> int:
    """Final score for a cleared run."""
    raw = base_points + calc_turn_bonus(
        par_turns=par_turns,
        turns_taken=turns_taken,
        points_per_turn_saved=points_per_turn_saved,
    )
    if no_damage:
        raw += no_damage_bonus
    if turns_taken <= par_turns:
        raw += par_bonus
    return raw * difficulty_pct // 100


def calc_assist_score(*, score: int, assist_mult_pct: int) -> int:
    """Score credited to a co-op assist, per the 0.75 multiplier."""
    return score * assist_mult_pct // 100


def rank_for_score(score: int, cutoffs: dict[str, int]) -> str:
    """Highest rank whose cutoff the score meets. Falls back to ``C``."""
    for rank in ("S+", "S", "A", "B"):
        if score >= cutoffs[rank]:
            return rank
    return "C"
