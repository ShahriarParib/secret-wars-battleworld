"""Regenerate contracts/rt_parity_vectors.json from the Python real-time engine.

Run from the repository root:

    cd backend && uv run python ../scripts/gen_rt_parity.py

Each vector is a scripted real-time fight: the setup, the list of decisions with the tick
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
from pathlib import Path
from types import ModuleType
from typing import Any, Callable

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
    return {
        "tick": state.tick,
        "status": state.status,
        "field_index": state.field_index,
        "synergy_gauge": state.synergy_gauge,
        "damage_taken": state.damage_taken,
        "dodges": state.dodges,
        "guards": state.guards,
        "swap_cooldown": state.swap_cooldown,
        "shots": [
            {
                "hero_id": shot.hero_id,
                "slot": shot.slot,
                "part_id": shot.part_id,
                "ticks_left": shot.ticks_left,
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
                "x": state.telegraph.x,
                "y": state.telegraph.y,
                "half_width": state.telegraph.half_width,
                "radius": state.telegraph.radius,
                "travel_ticks": state.telegraph.travel_ticks,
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
            "rage": villain.rage,
            "overload_ticks": villain.overload_ticks,
            "phase": villain.phase,
            "move_index": villain.move_index,
            "collapse_countdown": villain.collapse_countdown,
            "invulnerable": villain.invulnerable,
            "attack_timer": villain.attack_timer,
            "pattern_index": villain.pattern_index,
        },
        "heroes": [
            {
                "id": hero.id,
                "hp": hero.hp,
                "energy": hero.energy,
                "shield": hero.shield,
                "cooldowns": dict(hero.cooldowns),
                "x": hero.x,
                "y": hero.y,
                "dash_ticks": hero.dash_ticks,
                "iframe_ticks": hero.iframe_ticks,
                "guard_ticks": hero.guard_ticks,
                "guard_cooldown": hero.guard_cooldown,
                "reflect_pct": hero.reflect_pct,
            }
            for hero in state.heroes
        ],
    }


def scripted(
    name: str,
    *,
    villain_id: str,
    heroes: list[dict[str, object]],
    difficulty_id: str,
    seed: int,
    ticks: int,
    policy: Callable[[int, Any], list[dict[str, Any]]],
    checkpoints: list[int],
) -> dict[str, object]:
    """Run one scripted fight and capture a digest at each checkpoint tick."""
    state = rt_engine.create_rt_fight(RULES, villain_id, heroes, difficulty_id, seed)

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
            "heroes": heroes,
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


def standing_caster(tick: int, state: Any) -> list[dict[str, Any]]:
    """Cast the basic attack every 30 ticks, never moving."""
    if state.pending_phase_transition:
        return [{"kind": "phase_complete"}]
    if tick % 30 == 0 and rt_engine.can_cast(state, "basic"):
        return [{"kind": "cast", "slot": "basic", "part": "head"}]
    return []


def mobile_caster(tick: int, state: Any) -> list[dict[str, Any]]:
    """Walk, dash and cast, so movement, iframes and projectiles are all exercised."""
    if state.pending_phase_transition:
        return [{"kind": "phase_complete"}]
    actions: list[dict[str, Any]] = []
    if tick % 12 == 0:
        actions.append({"kind": "move", "dx": 1 if tick % 24 == 0 else -1, "dy": 0})
    if tick % 45 == 0 and rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic"})
    if tick % 60 == 5 and rt_engine.can_dash(state):
        actions.append({"kind": "dash", "dx": 0, "dy": 1})
    return actions


def defender(tick: int, state: Any) -> list[dict[str, Any]]:
    """Cast, guard and fire a Team-Up on a full party."""
    if state.pending_phase_transition:
        return [{"kind": "phase_complete"}]
    actions: list[dict[str, Any]] = []
    if tick % 40 == 0 and rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic", "part": "arm"})
    if tick % 70 == 20 and rt_engine.can_guard(state):
        actions.append({"kind": "guard"})
    if tick % 200 == 30 and rt_engine.can_rt_team_up(state, "charged_repulsor"):
        actions.append({"kind": "team_up", "synergy_id": "charged_repulsor"})
    return actions


def swapper(tick: int, state: Any) -> list[dict[str, Any]]:
    """Cast on a timer and swap between two heroes mid-fight."""
    if state.pending_phase_transition:
        return [{"kind": "phase_complete"}]
    actions: list[dict[str, Any]] = []
    if tick % 35 == 0 and rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic"})
    if tick in (300, 600) and rt_engine.can_rt_swap(state, 1 if tick == 300 else 0):
        actions.append({"kind": "swap", "hero": 1 if tick == 300 else 0})
    return actions


def doom_runner(tick: int, state: Any) -> list[dict[str, Any]]:
    """Fight Doom: phases, the collapse countdown and phase-complete interrupts."""
    if state.pending_phase_transition:
        return [{"kind": "phase_complete"}]
    actions: list[dict[str, Any]] = []
    if tick % 25 == 0 and rt_engine.can_cast(state, "basic"):
        actions.append({"kind": "cast", "slot": "basic", "part": "leg"})
    if tick % 200 == 10 and rt_engine.can_guard(state):
        actions.append({"kind": "guard"})
    return actions


def build() -> dict[str, object]:
    iron = [{"hero_id": "iron_man_mk85", "tier": 3}]
    full = [
        {"hero_id": "iron_man_mk85", "tier": 3},
        {"hero_id": "captain_america", "tier": 3},
        {"hero_id": "thor_stormbreaker", "tier": 3},
        {"hero_id": "doctor_strange", "tier": 3},
    ]

    vectors = [
        scripted(
            "rt_iron_standing_cast",
            villain_id="ultron_prime",
            heroes=iron,
            difficulty_id="STANDARD",
            seed=7,
            ticks=900,
            policy=standing_caster,
            checkpoints=[0, 1, 60, 300, 600, 900],
        ),
        scripted(
            "rt_iron_mobile",
            villain_id="baron_mordo",
            heroes=iron,
            difficulty_id="HEROIC",
            seed=12345,
            ticks=900,
            policy=mobile_caster,
            checkpoints=[0, 1, 120, 450, 900],
        ),
        scripted(
            "rt_full_party_defence",
            villain_id="baron_maestro",
            heroes=full,
            difficulty_id="STANDARD",
            seed=99,
            ticks=900,
            policy=defender,
            checkpoints=[0, 1, 200, 500, 900],
        ),
        scripted(
            "rt_full_party_swaps",
            villain_id="proxima_midnight",
            heroes=full,
            difficulty_id="INCURSION",
            seed=2024,
            ticks=900,
            policy=swapper,
            checkpoints=[0, 1, 300, 301, 600, 601, 900],
        ),
        scripted(
            "rt_doom_phases",
            villain_id="god_emperor_doom",
            heroes=full,
            difficulty_id="STANDARD",
            seed=31337,
            ticks=2400,
            policy=doom_runner,
            checkpoints=[0, 1, 600, 1200, 1800, 2400],
        ),
    ]

    return {
        "contract_version": RULES["contract_version"],
        "note": (
            "Golden vectors pinning the TypeScript and Python real-time engines. Each "
            "vector is a scripted fight; the state and event digests must match exactly "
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
