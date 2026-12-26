"""Regenerate contracts/rt_parity_vectors.json from the Python real-time engine.

Run from the repository root:

    cd backend && uv run python ../scripts/gen_rt_parity.py

Each vector is a scripted real-time duel: the setup, the list of decisions with the tick
each is taken on, and the canonical digest of the state and of the events emitted up to
every checkpoint tick. The TypeScript engine replays the same action list and must
produce the same digests, so a drift in either implementation fails CI instead of
silently changing what the server accepts.

The scripts are written as policies rather than fixed lists, because a Doom fight needs
a phase-complete interrupt on exactly the tick a phase transition is presenting and that
tick depends on the engine. The policy is driven by the Python engine and the resulting
action list is stored in the vector, so the TypeScript test replays a fixed script.
"""

from __future__ import annotations

import importlib
import json
import sys
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "backend"))

rt_engine: ModuleType = importlib.import_module("app.services.rt_engine")

RULES = json.loads((REPO_ROOT / "contracts" / "game_rules.v1.json").read_text(encoding="utf-8"))


def canonical(value: object) -> str:
    """A JSON string with every object's keys sorted, so two languages agree on it."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def state_digest(state: Any) -> dict[str, object]:
    """The parts of a state the two engines must agree on, tick for tick."""
    villain = state.villain
    hero = state.hero
    return {
        "tick": state.tick,
        "status": state.status,
        "prng": state.prng,
        "damage_taken": state.damage_taken,
        "entry_attack_pending": state.entry_attack_pending,
        "pending_phase_transition": state.pending_phase_transition,
        "dodges": state.dodges,
        "jumps": state.jumps,
        "crouches": state.crouches,
        "casts": state.casts,
        "shots": [
            {
                "hero_id": shot.hero_id,
                "slot": shot.slot,
                "part_id": shot.part_id,
                "ticks_left": shot.ticks_left,
                "total_ticks": shot.total_ticks,
            }
            for shot in state.shots
        ],
        "telegraph": (
            None
            if state.telegraph is None
            else {
                "pattern_id": state.telegraph.pattern_id,
                "kind": state.telegraph.kind,
                "power_pct": state.telegraph.power_pct,
                "ticks_left": state.telegraph.ticks_left,
                "total_ticks": state.telegraph.total_ticks,
                "x": state.telegraph.x,
                "y": state.telegraph.y,
                "half_width": state.telegraph.half_width,
                "radius": state.telegraph.radius,
                "travel_ticks": state.telegraph.travel_ticks,
                "launched": state.telegraph.launched,
                "unblockable": state.telegraph.unblockable,
            }
        ),
        "villain": {
            "hp": villain.hp,
            "max_hp": villain.max_hp,
            "shield": villain.shield,
            "armor_pips": villain.armor_pips,
            "break_pips": villain.break_pips,
            "stagger_ticks": villain.stagger_ticks,
            "stun_ticks": villain.stun_ticks,
            "rage": villain.rage,
            "overload_ticks": villain.overload_ticks,
            "phase": villain.phase,
            "move_index": villain.move_index,
            "collapse_countdown": villain.collapse_countdown,
            "invulnerable": villain.invulnerable,
            "attack_timer": villain.attack_timer,
            "pattern_index": villain.pattern_index,
        },
        "hero": {
            "id": hero.id,
            "hero_id": hero.hero_id,
            "hp": hero.hp,
            "max_hp": hero.max_hp,
            "atk": hero.atk,
            "def": hero.def_,
            "crit": hero.crit,
            "energy": hero.energy,
            "shield": hero.shield,
            "cooldowns": dict(hero.cooldowns),
            "side": hero.side,
            "x": hero.x,
            "y": hero.y,
            "jump_ticks": hero.jump_ticks,
            "cast_lock": hero.cast_lock,
            "crouching": hero.crouching,
            "tools": list(hero.tools),
        },
    }


def scripted(
    name: str,
    *,
    villain_id: str,
    hero: dict[str, object],
    difficulty_id: str,
    seed: int,
    ticks: int,
    policy: Callable[[int, Any], list[dict[str, Any]]],
    checkpoints: list[int],
) -> dict[str, object]:
    """Run one scripted duel and capture a digest at each checkpoint tick."""
    state = rt_engine.create_rt_fight(RULES, villain_id, [hero], difficulty_id, seed)

    actions: list[dict[str, object]] = []
    frames: list[dict[str, object]] = [state_digest(state)]
    events_so_far: list[list[dict[str, Any]]] = [[]]

    for tick in range(ticks):
        if state.status != "ongoing":
            break
        tick_actions = policy(tick, state)
        for action in tick_actions:
            actions.append({"tick": tick, "action": action})
        state, tick_events = rt_engine.step_rt(state, tick_actions)
        frames.append(state_digest(state))
        events_so_far.append([*events_so_far[-1], *tick_events])

    # A fight that ends early has fewer ticks than the caller asked for, so a checkpoint
    # beyond the end is dropped rather than reaching past the frame list.
    reached = [tick for tick in checkpoints if tick < len(frames)]

    return {
        "id": name,
        "setup": {
            "villain_id": villain_id,
            "difficulty_id": difficulty_id,
            "seed": seed,
            "heroes": [hero],
        },
        "ticks": len(frames) - 1,
        "actions": actions,
        "checkpoints": reached,
        "checkpoints_note": (
            "state_digests[i] is the canonical digest of the state after checkpoint[i] "
            "ticks; event_digests[i] is the canonical digest of every event emitted in "
            "those ticks."
        ),
        "state_digests": [canonical(frames[tick]) for tick in reached],
        "event_digests": [canonical(events_so_far[tick]) for tick in reached],
        "final_status": state.status,
        "score": rt_engine.score_rt_fight(state) if state.status == "won" else None,
    }


# --- Policies --------------------------------------------------------------


def _phase_interrupt(state: Any) -> list[dict[str, Any]]:
    """Doom holds its next attack until the phase transition is acknowledged."""
    return [{"kind": "phase_complete"}] if state.pending_phase_transition else []


def _avoid(state: Any) -> dict[str, Any] | None:
    """The posture the contract names for whatever the villain is winding up."""
    telegraph = state.telegraph
    if telegraph is None or telegraph.ticks_left > 3:
        return None
    postures = RULES["combat"]["realtime"]["postures"]
    if telegraph.kind in postures["jump_avoids"] and rt_engine.can_jump(state):
        return {"kind": "jump"}
    if telegraph.kind in postures["crouch_avoids"] and rt_engine.can_crouch(state, True):
        return {"kind": "crouch", "active": True}
    return None


def standing_caster(tick: int, state: Any) -> list[dict[str, Any]]:
    """Cast the basic attack on a timer and never take a posture, so the villain lands hits."""
    if state.pending_phase_transition:
        return _phase_interrupt(state)
    if tick % 30 == 0 and rt_engine.can_cast(state, "basic"):
        return [{"kind": "cast", "slot": "basic", "part": "head"}]
    return []


def posture_reader(_tick: int, state: Any) -> list[dict[str, Any]]:
    """Cast, and take the posture each telegraph calls for, so avoidance is exercised."""
    if state.pending_phase_transition:
        return _phase_interrupt(state)
    actions: list[dict[str, Any]] = []
    dodge = _avoid(state)
    if dodge is not None:
        actions.append(dodge)
    # Cast whenever the contract's cast lock has run out, so the vector reaches a win.
    if rt_engine.can_cast(state, "skill"):
        actions.append({"kind": "cast", "slot": "skill"})
    elif rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic"})
    return actions


def left_side_duelist(tick: int, state: Any) -> list[dict[str, Any]]:
    """A left-side entry: the contract's entry strike breaks the villain's arm."""
    if state.pending_phase_transition:
        return _phase_interrupt(state)
    actions: list[dict[str, Any]] = []
    if tick % 55 == 10 and rt_engine.can_cast(state, "skill"):
        actions.append({"kind": "cast", "slot": "skill", "part": "arm"})
    if tick % 90 == 45 and rt_engine.can_crouch(state, True):
        actions.append({"kind": "crouch", "active": True})
    if tick % 90 == 75 and rt_engine.can_crouch(state, False):
        actions.append({"kind": "crouch", "active": False})
    return actions


def right_side_duelist(tick: int, state: Any) -> list[dict[str, Any]]:
    """A right-side entry: the contract's entry strike breaks the villain's leg."""
    if state.pending_phase_transition:
        return _phase_interrupt(state)
    actions: list[dict[str, Any]] = []
    dodge = _avoid(state)
    if dodge is not None:
        actions.append(dodge)
    # One cast per tick at most: every cast starts the contract's cast lock, so a second
    # cast in the same tick is refused by the engine.
    if tick % 220 == 200 and rt_engine.can_cast(state, "ult"):
        actions.append({"kind": "cast", "slot": "ult"})
    elif tick % 35 == 5 and rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic", "part": "leg"})
    return actions


def passive(_tick: int, _state: Any) -> list[dict[str, Any]]:
    """Never act. The villain's clock is the only thing that runs, so this pins a loss."""
    return []


def tool_user(tick: int, state: Any) -> list[dict[str, Any]]:
    """Carry the store's tools in and spend them, so tool effects are pinned."""
    if state.pending_phase_transition:
        return _phase_interrupt(state)
    actions: list[dict[str, Any]] = []
    for index, tool_id in enumerate(("nano_repair_kit", "emp_charge", "aegis_plating")):
        if tick == 120 + index * 60 and rt_engine.can_use_tool(state, tool_id):
            actions.append({"kind": "tool", "tool_id": tool_id})
    if tick % 45 == 0 and rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic"})
    return actions


def doom_runner(tick: int, state: Any) -> list[dict[str, Any]]:
    """Fight Doom: phases, the collapse countdown and phase-complete interrupts."""
    if state.pending_phase_transition:
        return _phase_interrupt(state)
    actions: list[dict[str, Any]] = []
    dodge = _avoid(state)
    if dodge is not None:
        actions.append(dodge)
    if tick % 300 == 150 and rt_engine.can_cast(state, "ult"):
        actions.append({"kind": "cast", "slot": "ult"})
    elif tick % 25 == 0 and rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic", "part": "leg"})
    return actions


def build() -> dict[str, object]:
    iron = {"hero_id": "iron_man_mk85", "tier": 3, "side": "left"}
    cap = {"hero_id": "captain_america", "tier": 2, "side": "right"}
    thor = {
        "hero_id": "thor_stormbreaker",
        "tier": 3,
        "side": "left",
        "upgrades": ["arc_focus", "reinforced_frame"],
    }
    strange = {
        "hero_id": "doctor_strange",
        "tier": 1,
        "side": "right",
        "tools": ["nano_repair_kit", "emp_charge", "aegis_plating"],
    }

    vectors = [
        scripted(
            "rt_iron_standing_cast",
            villain_id="ultron_prime",
            hero=iron,
            difficulty_id="STANDARD",
            seed=7,
            ticks=2400,
            policy=standing_caster,
            checkpoints=[0, 1, 60, 300, 600, 900, 1800, 2400],
        ),
        scripted(
            "rt_cap_passive_loss",
            villain_id="ultron_prime",
            hero={"hero_id": "captain_america", "tier": 0, "side": "left"},
            difficulty_id="STANDARD",
            seed=4242,
            ticks=2400,
            policy=passive,
            checkpoints=[0, 1, 96, 97, 300, 600, 1200, 2400],
        ),
        scripted(
            "rt_cap_posture_reader",
            villain_id="baron_mordo",
            hero=cap,
            difficulty_id="HEROIC",
            seed=12345,
            ticks=2000,
            policy=posture_reader,
            checkpoints=[0, 1, 120, 450, 900, 1400],
        ),
        scripted(
            "rt_thor_left_entry",
            villain_id="baron_maestro",
            hero=thor,
            difficulty_id="STANDARD",
            seed=99,
            ticks=900,
            policy=left_side_duelist,
            checkpoints=[0, 1, 45, 46, 200, 500, 900],
        ),
        scripted(
            "rt_strange_right_entry_tools",
            villain_id="proxima_midnight",
            hero=strange,
            difficulty_id="INCURSION",
            seed=2024,
            ticks=2000,
            policy=tool_user,
            checkpoints=[0, 1, 120, 121, 180, 181, 240, 241, 900, 1400],
        ),
        scripted(
            "rt_doom_phases",
            villain_id="god_emperor_doom",
            hero=iron,
            difficulty_id="STANDARD",
            seed=31337,
            ticks=4000,
            policy=doom_runner,
            checkpoints=[0, 1, 600, 1200, 1800, 2400, 3000],
        ),
    ]

    return {
        "contract_version": RULES["contract_version"],
        "note": (
            "Golden vectors pinning the TypeScript and Python real-time engines. Each "
            "vector is a scripted duel; the state and event digests must match exactly "
            "at every checkpoint tick."
        ),
        "vectors": vectors,
    }


def main() -> None:
    out_path = REPO_ROOT / "contracts" / "rt_parity_vectors.json"
    payload = build()
    out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    vectors = payload["vectors"]
    assert isinstance(vectors, list)
    print(f"wrote {out_path} with {len(vectors)} vectors")


if __name__ == "__main__":
    main()
