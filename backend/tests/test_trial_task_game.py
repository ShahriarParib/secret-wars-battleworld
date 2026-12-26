"""The four hero task games rebuild from fixed-tick presses and derive their own result."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from app.services import trial_task_game as game
from app.services.rules_loader import load_rules

RULES, _DIGEST = load_rules(
    str(Path(__file__).resolve().parents[2] / "contracts/game_rules.v1.json")
)
GAME_IDS = (
    "arc_calibration",
    "vibranium_ricochet",
    "bifrost_forge_surge",
    "sanctum_sigil_trace",
)


def replay(game_id: str, presses: tuple[int, ...], seed: int = 7) -> game.TrialTaskReplay:
    return game.TrialTaskReplay(
        contract_version=str(RULES["contract_version"]),
        game_id=game_id,
        task_id="first_blood",
        hero_id="iron_man_mk85",
        seed=seed,
        ticks=3600,
        presses=presses,
    )


def winning_presses(game_id: str, seed: int = 7) -> tuple[int, ...]:
    """Press only when the rebuilt run would grade that press as a hit."""
    state = game._create(RULES, game_id, seed)
    tick_ms = 1000 / int(RULES["game"]["tick_rate_hz"])
    presses: list[int] = []
    for tick in range(3600):
        if state["phase"] == "finished":
            break
        stepped = game._step(state, tick_ms)
        pressed = game._press(stepped)
        if int(pressed["score"]) > int(stepped["score"]):
            presses.append(tick)
            state = pressed
        else:
            state = stepped
    return tuple(presses)


@pytest.mark.parametrize("game_id", GAME_IDS)
def test_same_seed_and_presses_rebuild_the_same_game(game_id: str) -> None:
    presses = winning_presses(game_id)

    first = game.run_trial_task_game(RULES, replay(game_id, presses))
    second = game.run_trial_task_game(RULES, replay(game_id, presses))

    assert first == second
    assert first.completed is True
    assert first.rank in ("S", "A", "B")


@pytest.mark.parametrize("game_id", GAME_IDS)
def test_an_idle_run_does_not_complete(game_id: str) -> None:
    result = game.run_trial_task_game(RULES, replay(game_id, ()))

    assert result.completed is False
    assert result.score == 0
    assert result.rank == "C"


@pytest.mark.parametrize("game_id", GAME_IDS)
def test_a_replay_round_trips_through_its_wire_format(game_id: str) -> None:
    encoded = game.encode_trial_task_replay(replay(game_id, (3, 8, 21)))

    assert game.decode_trial_task_replay(encoded) == replay(game_id, (3, 8, 21))


@pytest.mark.parametrize(
    "text",
    [
        "swb-task-trial/1|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|10|0",
        "swb-task-trial/2|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|10|left",
        "swb-task-trial/2|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|10|3,2",
        "swb-task-trial/2|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|10|3,10",
        "swb-task-trial/2|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|-1|",
    ],
)
def test_unknown_or_malformed_replays_are_rejected(text: str) -> None:
    with pytest.raises(game.TrialTaskGameError):
        game.decode_trial_task_replay(text)


def test_a_replay_from_another_contract_is_rejected() -> None:
    with pytest.raises(game.TrialTaskGameError):
        game.run_trial_task_game(
            RULES,
            game.TrialTaskReplay(
                "1.3.0", "arc_calibration", "first_blood", "iron_man_mk85", 7, 1, ()
            ),
        )


def test_every_contract_task_names_a_known_game() -> None:
    known = {trial["id"] for trial in RULES["trials"]}
    tasks: list[dict[str, Any]] = RULES["progression"]["tasks"]

    assert {task["game_id"] for task in tasks} == known
    assert json.loads(json.dumps(RULES["progression"]["task_games"])) == {
        "completion_rank": "B",
        "note": RULES["progression"]["task_games"]["note"],
    }
