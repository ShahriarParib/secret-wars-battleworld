"""Shared helpers for the match-verification tests.

A test needs a replay that actually wins a fight, produced by the same engine that will
verify it. ``play_winning_run`` plays a deterministic greedy policy -- take the first
usable ability slot, otherwise let the villain act -- which wins every Baron and Doom on
STANDARD with the canonical party. The point is not that the policy is clever, only
that the action list is genuinely produced by the engine rather than hand-written, so a
test can never "verify" a replay the engine would reject.
"""

from __future__ import annotations

from typing import Any

from app.services import sim_engine
from app.services.replay_codec import Replay, ReplaySetup, encode_replay
from app.services.replay_runner import apply_action
from app.services.rules_loader import load_rules

REPO_ROOT_RULES = "contracts/game_rules.v1.json"

#: The canonical party, used across the API tests.
PARTY: tuple[tuple[str, int], ...] = (
    ("iron_man_mk85", 3),
    ("captain_america", 2),
    ("thor_stormbreaker", 1),
    ("doctor_strange", 0),
)

#: Every Baron, so a Doom test can satisfy the gate with verified clears.
BARON_IDS: tuple[str, ...] = (
    "ultron_prime",
    "baron_mordo",
    "baron_maestro",
    "proxima_midnight",
)


def rules() -> dict[str, Any]:
    """The parsed contract."""
    loaded, _digest = load_rules(REPO_ROOT_RULES)
    return loaded


def play_run(
    villain_id: str,
    difficulty_id: str = "STANDARD",
    seed: int = 2024,
    party: tuple[tuple[str, int], ...] = PARTY,
) -> tuple[Replay, sim_engine.FightState]:
    """Play a full fight with a deterministic greedy policy.

    Returns the replay and the final state, so a test can assert on either the encoded
    form or the outcome.
    """
    contract = rules()
    state = sim_engine.create_fight(
        contract,
        villain_id,
        [{"hero_id": hero_id, "tier": tier} for hero_id, tier in party],
        difficulty_id,
        seed,
    )

    actions: list[dict[str, Any]] = []
    for _guard in range(2000):
        if state.status != "ongoing":
            break
        if state.pending_phase_transition:
            action: dict[str, Any] = {"kind": "phase_complete"}
        else:
            advanced, actor_id = sim_engine.advance_to_next_actor(state)
            if actor_id == advanced.villain.id:
                action = {"kind": "villain"}
            else:
                hero = next(h for h in advanced.heroes if h.id == actor_id)
                slot = next(
                    (
                        candidate
                        for candidate in ("basic", "skill", "ult")
                        if sim_engine.can_use_ability(hero, candidate, contract)
                    ),
                    None,
                )
                if slot is None:
                    raise AssertionError(f"no usable slot for {hero.id}")
                action = {
                    "kind": "ability",
                    "hero": advanced.heroes.index(hero),
                    "slot": slot,
                }
        state, _events = apply_action(state, action)
        actions.append(action)

    replay = Replay(
        version=1,
        setup=ReplaySetup(
            contract_version=str(contract["contract_version"]),
            villain_id=villain_id,
            difficulty_id=difficulty_id,
            seed=seed,
            heroes=party,
        ),
        actions=tuple(actions),
    )
    return replay, state


def encoded_run(
    villain_id: str,
    difficulty_id: str = "STANDARD",
    seed: int = 2024,
    party: tuple[tuple[str, int], ...] = PARTY,
) -> tuple[str, Replay, sim_engine.FightState]:
    """Play a fight and return ``(encoded, replay, final_state)``."""
    replay, state = play_run(villain_id, difficulty_id, seed, party)
    return encode_replay(replay), replay, state
