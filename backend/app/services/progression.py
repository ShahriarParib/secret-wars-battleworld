"""Persistent progression: coins, per-hero levels and points, and per-hero tasks.

This is the server's copy of the rules the client applies in
``frontend/src/engine/progression.ts``. It is pure — it takes the contract and a profile
and returns the next profile — so the same fight always pays the same on every device,
and the storage layer never has to decide a reward.

A hero's level maps to the contract tier it fights at (level - 1). Coins buy levels;
wins and tasks pay coins and points. Every number is read from the contract's
``progression`` block; nothing here invents a balance value.
"""

from __future__ import annotations

from typing import Any, cast

#: The metrics a task may count, and the summary field each one reads.
METRICS = ("wins", "dodges", "guards", "casts")


class ProgressionError(ValueError):
    """A progression payload or request the contract does not allow."""


def _progression_rules(rules: dict[str, Any]) -> dict[str, Any]:
    block = rules.get("progression")
    if not isinstance(block, dict):
        raise ProgressionError("contract has no progression block")
    return block


def _hero_ids(rules: dict[str, Any]) -> list[str]:
    return [str(hero["id"]) for hero in rules.get("heroes", [])]


def _tasks(rules: dict[str, Any]) -> list[dict[str, Any]]:
    tasks = _progression_rules(rules).get("tasks", [])
    return [task for task in tasks if isinstance(task, dict)]


def _metric(summary: dict[str, Any], metric: str) -> int:
    if metric == "wins":
        return 1 if summary["status"] == "won" else 0
    return int(summary[metric])


def fresh_progression(rules: dict[str, Any]) -> dict[str, Any]:
    """A profile that has never played: every hero at level 1, no task progress."""
    block = _progression_rules(rules)
    return {
        "coins": int(block["starting_coins"]),
        "heroes": [
            {
                "hero_id": hero_id,
                "level": 1,
                "points": 0,
                "wins": 0,
                "dodges": 0,
                "guards": 0,
                "casts": 0,
            }
            for hero_id in _hero_ids(rules)
        ],
        "task_progress": {},
        "tasks_claimed": [],
    }


def level_up_cost(rules: dict[str, Any], level: int) -> int | None:
    """The coin cost of the next level, or None at the top level."""
    block = _progression_rules(rules)
    if level >= int(block["max_level"]):
        return None
    costs = block["level_up_cost"]
    index = level - 1
    if index < 0 or index >= len(costs):
        return None
    return int(costs[index])


def can_level_up(rules: dict[str, Any], progression: dict[str, Any], hero_id: str) -> bool:
    hero = _find_hero(progression, hero_id)
    if hero is None:
        return False
    cost = level_up_cost(rules, int(hero["level"]))
    return cost is not None and int(progression["coins"]) >= cost


def level_up(rules: dict[str, Any], progression: dict[str, Any], hero_id: str) -> dict[str, Any]:
    """Spend coins to raise a hero one level.

    A refused purchase raises, so a caller can never mistake an unchanged profile for a
    successful purchase.
    """
    hero = _find_hero(progression, hero_id)
    if hero is None:
        raise ProgressionError(f"unknown hero {hero_id}")
    cost = level_up_cost(rules, int(hero["level"]))
    if cost is None:
        raise ProgressionError(f"{hero_id} is already at the top level")
    if int(progression["coins"]) < cost:
        raise ProgressionError(f"{hero_id} needs {cost} coins to level up")

    return {
        **progression,
        "coins": int(progression["coins"]) - cost,
        "heroes": [
            {**entry, "level": int(entry["level"]) + 1} if entry["hero_id"] == hero_id else entry
            for entry in progression["heroes"]
        ],
    }


def apply_fight(
    rules: dict[str, Any], progression: dict[str, Any], summary: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Fold a finished fight into a profile and report what it paid.

    Only a win pays coins and points; a loss still advances task counts, because a dodge
    or a guard happened whether or not the fight was won. A task pays once, on the fight
    that first takes it to its goal.
    """
    hero_id = str(summary["hero_id"])
    hero = _find_hero(progression, hero_id)
    if hero is None:
        raise ProgressionError(f"unknown hero {hero_id}")

    rewards = _progression_rules(rules)["rewards"]
    won = summary["status"] == "won"
    score = int(summary["score"])
    dodges = int(summary["dodges"])
    guards = int(summary["guards"])

    task_progress = dict(progression["task_progress"])
    claimed = list(progression["tasks_claimed"])
    completed: list[dict[str, Any]] = []

    for task in _tasks(rules):
        if task["hero_id"] != hero_id or task["id"] in claimed:
            continue
        count = int(task_progress.get(task["id"], 0)) + _metric(summary, str(task["metric"]))
        task_progress[task["id"]] = count
        if count >= int(task["goal"]):
            claimed.append(task["id"])
            completed.append(task)

    fight_coins = (
        int(rewards["coins_per_win"]) + int(rewards["coins_per_1000_score"]) * (score // 1000)
        if won
        else 0
    )
    fight_points = (
        int(rewards["points_per_win"])
        + int(rewards["points_per_dodge"]) * dodges
        + int(rewards["points_per_guard"]) * guards
        if won
        else 0
    )
    task_coins = sum(int(task["reward_coins"]) for task in completed)
    task_points = sum(int(task["reward_points"]) for task in completed)

    next_profile = {
        "coins": int(progression["coins"]) + fight_coins + task_coins,
        "heroes": [
            {
                **entry,
                "points": int(entry["points"]) + fight_points + task_points,
                "wins": int(entry["wins"]) + (1 if won else 0),
                "dodges": int(entry["dodges"]) + dodges,
                "guards": int(entry["guards"]) + guards,
                "casts": int(entry["casts"]) + int(summary["casts"]),
            }
            if entry["hero_id"] == hero_id
            else entry
            for entry in progression["heroes"]
        ],
        "task_progress": task_progress,
        "tasks_claimed": claimed,
    }

    reward = {
        "coins": fight_coins + task_coins,
        "points": fight_points + task_points,
        "completed_tasks": [str(task["id"]) for task in completed],
    }
    return next_profile, reward


def parse_progression(rules: dict[str, Any], raw: Any) -> dict[str, Any]:
    """Read a stored profile back, rejecting anything the contract does not allow.

    A stored profile is data, not a promise: a row written by an older build, or edited
    by hand, must not be able to hand out a level the contract has no tier for or a task
    the contract does not define.
    """
    if not isinstance(raw, dict):
        raise ProgressionError("progression must be an object")

    block = _progression_rules(rules)
    max_level = int(block["max_level"])
    known_heroes = set(_hero_ids(rules))
    known_tasks = {str(task["id"]) for task in _tasks(rules)}

    coins = raw.get("coins")
    if not isinstance(coins, int) or isinstance(coins, bool) or coins < 0:
        raise ProgressionError("coins must be a non-negative integer")

    heroes_raw = raw.get("heroes")
    if not isinstance(heroes_raw, list):
        raise ProgressionError("heroes must be a list")

    heroes: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in heroes_raw:
        if not isinstance(entry, dict):
            raise ProgressionError("a hero record must be an object")
        hero_id = entry.get("hero_id")
        if not isinstance(hero_id, str) or hero_id not in known_heroes:
            raise ProgressionError("a hero record names an unknown hero")
        if hero_id in seen:
            raise ProgressionError(f"duplicate hero record for {hero_id}")
        seen.add(hero_id)

        level = entry.get("level")
        if not isinstance(level, int) or isinstance(level, bool) or not 1 <= level <= max_level:
            raise ProgressionError(f"level for {hero_id} must be 1..{max_level}")

        record: dict[str, Any] = {"hero_id": hero_id, "level": level}
        for field in ("points", "wins", "dodges", "guards", "casts"):
            value = entry.get(field, 0)
            if not isinstance(value, int) or isinstance(value, bool) or value < 0:
                raise ProgressionError(f"{field} for {hero_id} must be a non-negative integer")
            record[field] = value
        heroes.append(record)

    if seen != known_heroes:
        raise ProgressionError("progression must carry exactly one record per contract hero")

    progress_raw = raw.get("task_progress", {})
    if not isinstance(progress_raw, dict):
        raise ProgressionError("task_progress must be an object")
    task_progress: dict[str, int] = {}
    for task_id, count in progress_raw.items():
        if task_id not in known_tasks:
            raise ProgressionError(f"unknown task {task_id}")
        if not isinstance(count, int) or isinstance(count, bool) or count < 0:
            raise ProgressionError(f"progress for {task_id} must be a non-negative integer")
        task_progress[str(task_id)] = count

    claimed_raw = raw.get("tasks_claimed", [])
    if not isinstance(claimed_raw, list):
        raise ProgressionError("tasks_claimed must be a list")
    claimed: list[str] = []
    for task_id in claimed_raw:
        if not isinstance(task_id, str) or task_id not in known_tasks:
            raise ProgressionError("tasks_claimed names an unknown task")
        if task_id not in claimed:
            claimed.append(task_id)

    return {
        "coins": coins,
        "heroes": heroes,
        "task_progress": task_progress,
        "tasks_claimed": claimed,
    }


def _find_hero(progression: dict[str, Any], hero_id: str) -> dict[str, Any] | None:
    for entry in progression["heroes"]:
        if entry["hero_id"] == hero_id:
            return cast(dict[str, Any], entry)
    return None
