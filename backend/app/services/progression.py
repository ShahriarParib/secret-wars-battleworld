"""Persistent progression: coins, per-hero levels, task rounds, tools and upgrades.

This is the server's copy of ``frontend/src/engine/progression.ts``. It is pure — it takes
the contract and a profile and returns the next profile — so the same fight always pays
the same on every device, and the storage layer never has to decide a reward.

A hero's level maps to the contract tier it fights at (level - 1). Coins buy levels, tools
and upgrades; wins and tasks pay coins and points. A task round is a hand of tasks dealt
to one hero, so two players fighting with different heroes are given different tasks: a
task pays once per round it appears in, and clearing the whole round pays a bonus and
deals the next hand.
"""

from __future__ import annotations

from typing import Any, TypeGuard, cast

#: The metrics a task may count, and the summary field each one reads.
METRICS = ("task_games",)


class ProgressionError(ValueError):
    """A progression payload or request the contract does not allow."""


def _progression_rules(rules: dict[str, Any]) -> dict[str, Any]:
    block = rules.get("progression")
    if not isinstance(block, dict):
        raise ProgressionError("contract has no progression block")
    return block


def _store(rules: dict[str, Any]) -> dict[str, Any]:
    return cast(dict[str, Any], _progression_rules(rules)["store"])


def _hero_ids(rules: dict[str, Any]) -> list[str]:
    return [str(hero["id"]) for hero in rules.get("heroes", [])]


def _attack_slots(rules: dict[str, Any], hero_id: str) -> dict[str, dict[str, Any]]:
    """The contract attacks of one hero, keyed by the stable slot they occupy."""
    hero = next((entry for entry in rules.get("heroes", []) if entry["id"] == hero_id), None)
    if hero is None:
        return {}
    kit = hero.get("kit", {})
    return {slot: kit[slot] for slot in ("basic", "skill", "ult") if slot in kit}


def default_attack_levels(rules: dict[str, Any], hero_id: str) -> dict[str, int]:
    """Every contract attack starts at level one."""
    return dict.fromkeys(_attack_slots(rules, hero_id), 1)


def _tasks(rules: dict[str, Any]) -> list[dict[str, Any]]:
    tasks = _progression_rules(rules).get("tasks", [])
    return [task for task in tasks if isinstance(task, dict)]


def _tasks_for_hero(rules: dict[str, Any], hero_id: str) -> list[dict[str, Any]]:
    return [task for task in _tasks(rules) if task["hero_id"] == hero_id]


def _complete_round(
    rules: dict[str, Any],
    hero_id: str,
    current: dict[str, Any],
    progress: dict[str, int],
    claimed: list[str],
    completed: list[dict[str, Any]],
) -> tuple[dict[str, Any], int, int]:
    """Add completed task rewards and return the next round plus its clear bonus."""
    rounds_rules = _progression_rules(rules)["task_rounds"]
    task_ids = [str(task_id) for task_id in current["task_ids"]]
    round_cleared = len(task_ids) > 0 and len(claimed) == len(task_ids)
    next_round = (
        _deal_round(rules, hero_id, int(current["round"]) + 1)
        if round_cleared
        else {**current, "progress": progress, "claimed": claimed}
    )
    coins = sum(int(task["reward_coins"]) for task in completed)
    points = sum(int(task["reward_points"]) for task in completed)
    if round_cleared:
        coins += int(rounds_rules["round_clear_bonus_coins"])
        points += int(rounds_rules["round_clear_bonus_points"])
    return next_round, coins, points


def _find_store_item(rules: dict[str, Any], item_id: str, section: str) -> dict[str, Any] | None:
    for entry in _store(rules)[section]:
        if entry["id"] == item_id:
            return cast(dict[str, Any], entry)
    return None


# --- Profile ---------------------------------------------------------------


def fresh_progression(rules: dict[str, Any]) -> dict[str, Any]:
    """A profile that has never played: every hero at level 1, nothing owned."""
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
                "jumps": 0,
                "crouches": 0,
                "casts": 0,
                "upgrades": [],
                "attack_levels": default_attack_levels(rules, hero_id),
            }
            for hero_id in _hero_ids(rules)
        ],
        "task_rounds": {},
        "inventory": [],
    }


def _deal_round(rules: dict[str, Any], hero_id: str, number: int) -> dict[str, Any]:
    """Deal one round of tasks to a hero.

    The hand is derived from the hero and the round number, so a client can show it before
    the server has answered and the server's answer is the same hand.
    """
    pool = _tasks_for_hero(rules, hero_id)
    per_round = int(_progression_rules(rules)["task_rounds"]["tasks_per_round"])
    offset = (len(hero_id) + number) % max(1, len(pool))
    ordered = [*pool[offset:], *pool[:offset]]
    return {
        "hero_id": hero_id,
        "round": number,
        "task_ids": [str(task["id"]) for task in ordered[:per_round]],
        "progress": {},
        "claimed": [],
    }


def task_round_for(
    rules: dict[str, Any], progression: dict[str, Any], hero_id: str
) -> dict[str, Any]:
    """The round currently dealt to a hero, dealing the first one if there is none."""
    rounds = cast(dict[str, Any], progression.get("task_rounds", {}))
    existing = rounds.get(hero_id)
    if isinstance(existing, dict):
        return cast(dict[str, Any], existing)
    return _deal_round(rules, hero_id, 1)


# --- Levels ----------------------------------------------------------------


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


# --- Store -----------------------------------------------------------------


def buy_tool(rules: dict[str, Any], progression: dict[str, Any], tool_id: str) -> dict[str, Any]:
    """Spend coins on one consumable tool. A refused purchase raises."""
    tool = _find_store_item(rules, tool_id, "tools")
    if tool is None:
        raise ProgressionError(f"unknown tool {tool_id}")
    price = int(tool["price"])
    if int(progression["coins"]) < price:
        raise ProgressionError(f"{tool['name']} costs {price} coins")
    return {
        **progression,
        "coins": int(progression["coins"]) - price,
        "inventory": [*progression["inventory"], tool_id],
    }


def buy_upgrade(
    rules: dict[str, Any], progression: dict[str, Any], hero_id: str, upgrade_id: str
) -> dict[str, Any]:
    """Spend coins on one permanent upgrade for one hero. A refused purchase raises."""
    hero = _find_hero(progression, hero_id)
    if hero is None:
        raise ProgressionError(f"unknown hero {hero_id}")
    upgrade = _find_store_item(rules, upgrade_id, "upgrades")
    if upgrade is None:
        raise ProgressionError(f"unknown upgrade {upgrade_id}")
    if upgrade_id in hero["upgrades"]:
        raise ProgressionError(f"{hero_id} already owns {upgrade['name']}")
    price = int(upgrade["price"])
    if int(progression["coins"]) < price:
        raise ProgressionError(f"{upgrade['name']} costs {price} coins")

    return {
        **progression,
        "coins": int(progression["coins"]) - price,
        "heroes": [
            {**entry, "upgrades": [*entry["upgrades"], upgrade_id]}
            if entry["hero_id"] == hero_id
            else entry
            for entry in progression["heroes"]
        ],
    }


def tools_for_fight(rules: dict[str, Any], progression: dict[str, Any]) -> list[str]:
    """The tools a hero carries into a fight: the head of the inventory."""
    limit = int(_store(rules)["tools_per_fight"])
    return list(progression["inventory"])[:limit]


def attack_level_cost(rules: dict[str, Any], hero_id: str, slot: str, level: int) -> int | None:
    """The coin cost of the next attack level, or None at the contract maximum."""
    ability = _attack_slots(rules, hero_id).get(slot)
    if ability is None:
        raise ProgressionError(f"unknown attack slot {slot} for {hero_id}")
    if level >= int(ability["max_level"]):
        return None
    costs = ability["level_costs"]
    index = level - 1
    if index < 0 or index >= len(costs):
        raise ProgressionError(f"level costs for {hero_id} {slot} are incomplete")
    return int(costs[index])


def buy_attack_level(
    rules: dict[str, Any], progression: dict[str, Any], hero_id: str, slot: str
) -> dict[str, Any]:
    """Spend coins on exactly one level of one hero attack. A refused purchase raises."""
    hero = _find_hero(progression, hero_id)
    if hero is None:
        raise ProgressionError(f"unknown hero {hero_id}")
    levels = dict(hero.get("attack_levels", default_attack_levels(rules, hero_id)))
    if slot not in levels:
        raise ProgressionError(f"unknown attack slot {slot} for {hero_id}")
    current = int(levels[slot])
    cost = attack_level_cost(rules, hero_id, slot, current)
    if cost is None:
        raise ProgressionError(f"{hero_id} {slot} is already at the top level")
    if int(progression["coins"]) < cost:
        raise ProgressionError(f"{hero_id} {slot} needs {cost} coins to level up")
    levels[slot] = current + 1
    return {
        **progression,
        "coins": int(progression["coins"]) - cost,
        "heroes": [
            {**entry, "attack_levels": levels} if entry["hero_id"] == hero_id else entry
            for entry in progression["heroes"]
        ],
    }


# --- Fights ----------------------------------------------------------------


def apply_fight(
    rules: dict[str, Any], progression: dict[str, Any], summary: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Fold a finished fight into a profile and report what it paid.

    Only a win pays coins and points. Battles never advance tasks: hero task rounds are
    advanced exclusively by a verified task game through :func:`apply_task_game`.
    """
    hero_id = str(summary["hero_id"])
    hero = _find_hero(progression, hero_id)
    if hero is None:
        raise ProgressionError(f"unknown hero {hero_id}")

    rewards = _progression_rules(rules)["rewards"]
    won = summary["status"] == "won"
    score = int(summary["score"])
    dodges = int(summary["dodges"])

    fight_coins = (
        int(rewards["coins_per_win"]) + int(rewards["coins_per_1000_score"]) * (score // 1000)
        if won
        else 0
    )
    fight_points = (
        int(rewards["points_per_win"]) + int(rewards["points_per_dodge"]) * dodges if won else 0
    )

    # A tool used in the fight is spent. The fight's replay says which ones were carried,
    # so the inventory is rebuilt from what was not used rather than from a client claim.
    carried = summary.get("tools_carried")
    inventory = (
        [tool for tool in progression["inventory"] if tool not in carried]
        if isinstance(carried, list)
        else list(progression["inventory"])
    )

    next_profile = {
        "coins": int(progression["coins"]) + fight_coins,
        "heroes": [
            {
                **entry,
                "points": int(entry["points"]) + fight_points,
                "wins": int(entry["wins"]) + (1 if won else 0),
                "dodges": int(entry["dodges"]) + dodges,
                "jumps": int(entry["jumps"]) + int(summary.get("jumps", 0)),
                "crouches": int(entry["crouches"]) + int(summary.get("crouches", 0)),
                "casts": int(entry["casts"]) + int(summary["casts"]),
            }
            if entry["hero_id"] == hero_id
            else entry
            for entry in progression["heroes"]
        ],
        "task_rounds": progression["task_rounds"],
        "inventory": inventory,
    }

    reward = {
        "coins": fight_coins,
        "points": fight_points,
        "completed_tasks": [],
        "round_cleared": False,
    }
    return next_profile, reward


def apply_task_game(
    rules: dict[str, Any], progression: dict[str, Any], hero_id: str, task_id: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Credit one completed, server-replayed task game to its hero's current round."""
    hero = _find_hero(progression, hero_id)
    task = next(
        (entry for entry in _tasks_for_hero(rules, hero_id) if entry["id"] == task_id), None
    )
    if hero is None:
        raise ProgressionError(f"unknown hero {hero_id}")
    if task is None:
        raise ProgressionError(f"{hero_id} has no task {task_id}")
    current = task_round_for(rules, progression, hero_id)
    if task_id not in current["task_ids"]:
        raise ProgressionError(f"{task_id} is not in this hero's current round")
    if task_id in current["claimed"]:
        raise ProgressionError(f"{task_id} has already been completed this round")

    progress = {**current["progress"], task_id: int(task["goal"])}
    claimed = [*current["claimed"], task_id]
    next_round, coins, points = _complete_round(rules, hero_id, current, progress, claimed, [task])
    next_profile = {
        **progression,
        "coins": int(progression["coins"]) + coins,
        "heroes": [
            {**entry, "points": int(entry["points"]) + points}
            if entry["hero_id"] == hero_id
            else entry
            for entry in progression["heroes"]
        ],
        "task_rounds": {**progression["task_rounds"], hero_id: next_round},
    }
    return next_profile, {
        "coins": coins,
        "points": points,
        "completed_tasks": [task_id],
        "round_cleared": len(next_round["claimed"]) == 0,
    }


# --- Validation ------------------------------------------------------------


def _count(value: Any) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _id_list(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(entry, str) for entry in value)


def parse_progression(rules: dict[str, Any], raw: Any) -> dict[str, Any]:
    """Read a stored profile back, rejecting anything the contract does not allow.

    A stored profile is data, not a promise: a row written by an older build, or edited by
    hand, must not be able to hand out a level the contract has no tier for, a tool the
    store does not sell or a task the contract does not define.
    """
    if not isinstance(raw, dict):
        raise ProgressionError("progression must be an object")

    block = _progression_rules(rules)
    max_level = int(block["max_level"])
    known_heroes = set(_hero_ids(rules))
    known_tasks = {str(task["id"]) for task in _tasks(rules)}
    known_tools = {str(entry["id"]) for entry in _store(rules)["tools"]}
    known_upgrades = {str(entry["id"]) for entry in _store(rules)["upgrades"]}

    coins = raw.get("coins")
    if not _count(coins):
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
        if not _count(level) or not 1 <= int(level) <= max_level:
            raise ProgressionError(f"level for {hero_id} must be 1..{max_level}")

        record: dict[str, Any] = {"hero_id": hero_id, "level": level}
        for field in ("points", "wins", "dodges", "jumps", "crouches", "casts"):
            value = entry.get(field, 0)
            if not _count(value):
                raise ProgressionError(f"{field} for {hero_id} must be a non-negative integer")
            record[field] = value

        upgrades = entry.get("upgrades", [])
        if not _id_list(upgrades):
            raise ProgressionError(f"upgrades for {hero_id} must be a list of ids")
        if any(upgrade not in known_upgrades for upgrade in upgrades):
            raise ProgressionError(f"upgrades for {hero_id} name an unknown upgrade")
        record["upgrades"] = list(dict.fromkeys(upgrades))
        supplied_levels = entry.get("attack_levels", {})
        if not isinstance(supplied_levels, dict):
            raise ProgressionError(f"attack_levels for {hero_id} must be an object")
        attack_levels: dict[str, int] = {}
        for slot, ability in _attack_slots(rules, hero_id).items():
            # Older profiles predate attack levels. Filling level one preserves every coin,
            # task, relic, tool and hero level already stored.
            level = supplied_levels.get(slot, 1)
            if not _count(level) or not 1 <= int(level) <= int(ability["max_level"]):
                raise ProgressionError(
                    f"attack level for {hero_id} {slot} must be 1..{ability['max_level']}"
                )
            attack_levels[slot] = int(level)
        record["attack_levels"] = attack_levels
        heroes.append(record)

    if seen != known_heroes:
        raise ProgressionError("progression must carry exactly one record per contract hero")

    rounds_raw = raw.get("task_rounds", {})
    if not isinstance(rounds_raw, dict):
        raise ProgressionError("task_rounds must be an object")
    task_rounds: dict[str, Any] = {}
    for hero_id, value in rounds_raw.items():
        if hero_id not in known_heroes or not isinstance(value, dict):
            raise ProgressionError(f"task_rounds.{hero_id} is not a round")
        task_ids = value.get("task_ids", [])
        progress = value.get("progress", {})
        claimed = value.get("claimed", [])
        number = value.get("round", 1)
        if not _id_list(task_ids) or not _id_list(claimed) or not _count(number):
            raise ProgressionError(f"task_rounds.{hero_id} is malformed")
        if any(task_id not in known_tasks for task_id in task_ids):
            raise ProgressionError(f"task_rounds.{hero_id} names an unknown task")
        if any(task_id not in known_tasks for task_id in claimed):
            raise ProgressionError(f"task_rounds.{hero_id} claims an unknown task")
        if not isinstance(progress, dict):
            raise ProgressionError(f"task_rounds.{hero_id}.progress must be an object")
        parsed_progress: dict[str, int] = {}
        for task_id, count in progress.items():
            if task_id not in known_tasks or not _count(count):
                raise ProgressionError(f"task_rounds.{hero_id} has bad progress for {task_id}")
            parsed_progress[str(task_id)] = count
        task_rounds[str(hero_id)] = {
            "hero_id": str(hero_id),
            "round": number,
            "task_ids": list(task_ids),
            "progress": parsed_progress,
            "claimed": list(dict.fromkeys(claimed)),
        }

    inventory = raw.get("inventory", [])
    if not _id_list(inventory):
        raise ProgressionError("inventory must be a list of tool ids")
    if any(tool not in known_tools for tool in inventory):
        raise ProgressionError("inventory names an unknown tool")

    return {
        "coins": coins,
        "heroes": heroes,
        "task_rounds": task_rounds,
        "inventory": list(inventory),
    }


def _find_hero(progression: dict[str, Any], hero_id: str) -> dict[str, Any] | None:
    for entry in progression["heroes"]:
        if entry["hero_id"] == hero_id:
            return cast(dict[str, Any], entry)
    return None


__all__ = [
    "METRICS",
    "ProgressionError",
    "apply_fight",
    "apply_task_game",
    "attack_level_cost",
    "buy_attack_level",
    "buy_tool",
    "buy_upgrade",
    "can_level_up",
    "default_attack_levels",
    "fresh_progression",
    "level_up",
    "level_up_cost",
    "parse_progression",
    "task_round_for",
    "tools_for_fight",
]
