/**
 * Persistent progression: coins, per-hero levels and points, task rounds, a tool inventory
 * and per-hero upgrades.
 *
 * Every number comes from `rules.progression`; this module only applies it. It is pure —
 * it takes a profile and a finished fight and returns the next profile — so the same
 * fight always pays the same, and the storage layer (local or server) never has to decide
 * a reward.
 *
 * A hero's level maps to the contract tier it fights at: level 1 is tier 0, and the top
 * level is the top tier. Coins buy levels, tools and upgrades; wins and tasks pay coins and
 * points.
 *
 * A task round is a hand of `task_rounds.tasks_per_round` tasks dealt to one hero. The
 * round is identified by the hero it was dealt to and the round number, so two players
 * fighting with different heroes are given different tasks. Progress lives on the round,
 * not on the task, so the same task can be dealt again in a later round and pay again.
 */

import type { Ability, GameRules, ProgressionTask, StoreItem } from './rules';

/** Everything a profile remembers about one hero. */
export interface HeroProgress {
  readonly hero_id: string;
  /** 1-based. `tier` is `level - 1`. */
  readonly level: number;
  readonly points: number;
  readonly wins: number;
  readonly dodges: number;
  readonly jumps: number;
  readonly crouches: number;
  readonly casts: number;
  /** Upgrade ids this hero owns. */
  readonly upgrades: readonly string[];
  /** Level of each contract attack, keyed by slot. Missing values migrate to level one. */
  readonly attack_levels: Readonly<Record<string, number>>;
}

/** The round of tasks currently dealt to one hero. */
export interface TaskRound {
  readonly hero_id: string;
  /** 1-based. The first round dealt to this hero is round 1. */
  readonly round: number;
  readonly task_ids: readonly string[];
  /** How far each task in the round has counted. */
  readonly progress: Readonly<Record<string, number>>;
  /** Task ids in this round that have already paid out. */
  readonly claimed: readonly string[];
}

/** What a profile remembers between sessions. */
export interface Progression {
  readonly coins: number;
  readonly heroes: readonly HeroProgress[];
  /** The current round for each hero, keyed by hero id. Absent until a round is dealt. */
  readonly task_rounds: Readonly<Record<string, TaskRound>>;
  /** Tool ids the player has bought and not yet used. */
  readonly inventory: readonly string[];
}

/** The parts of a finished fight that progression reads. */
export interface FightSummary {
  readonly hero_id: string;
  readonly status: 'won' | 'lost';
  readonly score: number;
  readonly dodges: number;
  readonly jumps: number;
  readonly crouches: number;
  readonly casts: number;
  /** Whether the fight was won without the hero taking any damage. */
  readonly perfect: boolean;
  /** Whether the contract's entry strike landed in this fight. */
  readonly entry_attack: boolean;
}

/** What one fight paid, and what it unlocked. */
export interface FightReward {
  readonly coins: number;
  readonly points: number;
  readonly completed_tasks: readonly ProgressionTask[];
  /** Set when this fight cleared the hero's whole round. */
  readonly round_cleared: boolean;
}

/** A fresh profile: every hero at level 1, no coins, no round, no inventory. */
export function createProgression(rules: GameRules): Progression {
  return {
    coins: rules.progression.starting_coins,
    heroes: rules.heroes.map((hero) => ({
      hero_id: hero.id,
      level: 1,
      points: 0,
      wins: 0,
      dodges: 0,
      jumps: 0,
      crouches: 0,
      casts: 0,
      upgrades: [],
      attack_levels: { basic: 1, skill: 1, ult: 1 },
    })),
    task_rounds: {},
    inventory: [],
  };
}

/** The contract tier a level fights at. */
export function tierForLevel(level: number): number {
  return Math.max(0, level - 1);
}

/** One hero's record, or undefined when the profile does not know the hero. */
export function heroProgress(
  progression: Progression,
  heroId: string,
): HeroProgress | undefined {
  return progression.heroes.find((hero) => hero.hero_id === heroId);
}

/** The round currently dealt to a hero, dealing the first one if there is none. */
export function taskRoundFor(
  rules: GameRules,
  progression: Progression,
  heroId: string,
): TaskRound {
  const existing = progression.task_rounds[heroId];
  if (existing !== undefined) {
    return existing;
  }
  const pool = tasksForHero(rules, heroId);
  const perRound = rules.progression.task_rounds.tasks_per_round;
  // The round number and the hero decide the hand, so the same profile always deals the
  // same tasks: a client can show them before the server has answered.
  const offset = (heroId.length + 1) % Math.max(1, pool.length);
  const ordered = [...pool.slice(offset), ...pool.slice(0, offset)];
  return {
    hero_id: heroId,
    round: 1,
    task_ids: ordered.slice(0, perRound).map((task) => task.id),
    progress: {},
    claimed: [],
  };
}

/** The contract tasks of one round, in the order they were dealt. */
export function roundTasks(rules: GameRules, round: TaskRound): readonly ProgressionTask[] {
  return round.task_ids
    .map((id) => rules.progression.tasks.find((task) => task.id === id))
    .filter((task): task is ProgressionTask => task !== undefined);
}

// --- Levels ----------------------------------------------------------------

/**
 * The coin cost of the next level, or null when the hero is already at the top level.
 */
export function levelUpCost(rules: GameRules, level: number): number | null {
  if (level >= rules.progression.max_level) {
    return null;
  }
  return rules.progression.level_up_cost[level - 1] ?? null;
}

/** Whether the profile can pay to take this hero up a level right now. */
export function canLevelUp(
  rules: GameRules,
  progression: Progression,
  heroId: string,
): boolean {
  const hero = heroProgress(progression, heroId);
  if (hero === undefined) {
    return false;
  }
  const cost = levelUpCost(rules, hero.level);
  return cost !== null && progression.coins >= cost;
}

/** Spend coins to raise a hero one level. A refused purchase returns the profile unchanged. */
export function levelUp(
  rules: GameRules,
  progression: Progression,
  heroId: string,
): Progression {
  if (!canLevelUp(rules, progression, heroId)) {
    return progression;
  }
  const hero = heroProgress(progression, heroId);
  const cost = hero === undefined ? null : levelUpCost(rules, hero.level);
  if (hero === undefined || cost === null) {
    return progression;
  }
  return {
    ...progression,
    coins: progression.coins - cost,
    heroes: progression.heroes.map((entry) =>
      entry.hero_id === heroId ? { ...entry, level: entry.level + 1 } : entry,
    ),
  };
}

// --- Store -----------------------------------------------------------------

/** A store item by id, across tools and upgrades. */
export function storeItem(rules: GameRules, itemId: string): StoreItem | undefined {
  return (
    rules.progression.store.tools.find((tool) => tool.id === itemId) ??
    rules.progression.store.upgrades.find((upgrade) => upgrade.id === itemId)
  );
}

/** Whether the profile can buy this tool right now. */
export function canBuyTool(rules: GameRules, progression: Progression, toolId: string): boolean {
  const tool = rules.progression.store.tools.find((entry) => entry.id === toolId);
  return tool !== undefined && progression.coins >= tool.price;
}

/** Whether the profile can buy this upgrade for this hero right now. */
export function canBuyUpgrade(
  rules: GameRules,
  progression: Progression,
  heroId: string,
  upgradeId: string,
): boolean {
  const upgrade = rules.progression.store.upgrades.find((entry) => entry.id === upgradeId);
  const hero = heroProgress(progression, heroId);
  return (
    upgrade !== undefined &&
    hero !== undefined &&
    progression.coins >= upgrade.price &&
    !hero.upgrades.includes(upgradeId)
  );
}

/** Buy one tool. A refused purchase returns the profile unchanged. */
export function buyTool(rules: GameRules, progression: Progression, toolId: string): Progression {
  if (!canBuyTool(rules, progression, toolId)) {
    return progression;
  }
  const tool = rules.progression.store.tools.find((entry) => entry.id === toolId);
  if (tool === undefined) {
    return progression;
  }
  return {
    ...progression,
    coins: progression.coins - tool.price,
    inventory: [...progression.inventory, tool.id],
  };
}

/** One contract attack by its stable slot. */
function attackAbility(rules: GameRules, heroId: string, slot: string): Ability | undefined {
  const hero = rules.heroes.find((entry) => entry.id === heroId);
  return slot === 'basic' || slot === 'skill' || slot === 'ult' ? hero?.kit[slot] : undefined;
}

/** The current level of one hero attack. Unknown attacks read as level one. */
export function attackLevel(progression: Progression, heroId: string, slot: string): number {
  return heroProgress(progression, heroId)?.attack_levels[slot] ?? 1;
}

/** The coin cost of the next attack level, or null when it is at the contract maximum. */
export function attackLevelCost(
  rules: GameRules,
  progression: Progression,
  heroId: string,
  slot: string,
): number | null {
  const ability = attackAbility(rules, heroId, slot);
  if (ability === undefined) {
    return null;
  }
  const level = attackLevel(progression, heroId, slot);
  return level >= ability.max_level ? null : (ability.level_costs[level - 1] ?? null);
}

/** Whether the profile can pay to raise this attack one level right now. */
export function canBuyAttackLevel(
  rules: GameRules,
  progression: Progression,
  heroId: string,
  slot: string,
): boolean {
  const cost = attackLevelCost(rules, progression, heroId, slot);
  return cost !== null && progression.coins >= cost;
}

/** Spend coins to raise one attack by exactly one level. A refusal returns the same profile. */
export function buyAttackLevel(
  rules: GameRules,
  progression: Progression,
  heroId: string,
  slot: string,
): Progression {
  if (!canBuyAttackLevel(rules, progression, heroId, slot)) {
    return progression;
  }
  const cost = attackLevelCost(rules, progression, heroId, slot);
  if (cost === null) {
    return progression;
  }
  return {
    ...progression,
    coins: progression.coins - cost,
    heroes: progression.heroes.map((entry) =>
      entry.hero_id === heroId
        ? {
            ...entry,
            attack_levels: {
              ...entry.attack_levels,
              [slot]: (entry.attack_levels[slot] ?? 1) + 1,
            },
          }
        : entry,
    ),
  };
}

/** Buy one permanent upgrade for one hero. A refused purchase returns the profile unchanged. */
export function buyUpgrade(
  rules: GameRules,
  progression: Progression,
  heroId: string,
  upgradeId: string,
): Progression {
  if (!canBuyUpgrade(rules, progression, heroId, upgradeId)) {
    return progression;
  }
  const upgrade = rules.progression.store.upgrades.find((entry) => entry.id === upgradeId);
  if (upgrade === undefined) {
    return progression;
  }
  return {
    ...progression,
    coins: progression.coins - upgrade.price,
    heroes: progression.heroes.map((entry) =>
      entry.hero_id === heroId
        ? { ...entry, upgrades: [...entry.upgrades, upgrade.id] }
        : entry,
    ),
  };
}

/**
 * The tools a hero carries into a fight: the first `tools_per_fight` of the inventory.
 *
 * A tool is spent inside the fight, so the inventory the profile keeps is the one the
 * fight did not use. Taking the head of the list keeps that deterministic.
 */
export function toolsForFight(rules: GameRules, progression: Progression): readonly string[] {
  return progression.inventory.slice(0, rules.progression.store.tools_per_fight);
}

// --- Fights ----------------------------------------------------------------

/** The tasks that belong to one hero. */
export function tasksForHero(rules: GameRules, heroId: string): readonly ProgressionTask[] {
  return rules.progression.tasks.filter((task) => task.hero_id === heroId);
}

/**
 * Fold a finished fight into a profile.
 *
 * Only a win pays coins and points. Battles never advance tasks; a verified task game does.
 */
export function applyFight(
  rules: GameRules,
  progression: Progression,
  summary: FightSummary,
): { readonly progression: Progression; readonly reward: FightReward } {
  const hero = heroProgress(progression, summary.hero_id);
  if (hero === undefined) {
    return {
      progression,
      reward: { coins: 0, points: 0, completed_tasks: [], round_cleared: false },
    };
  }

  const won = summary.status === 'won';
  const rewards = rules.progression.rewards;
  const fightCoins = won
    ? rewards.coins_per_win + rewards.coins_per_1000_score * Math.floor(summary.score / 1000)
    : 0;
  const fightPoints = won
    ? rewards.points_per_win + rewards.points_per_dodge * summary.dodges
    : 0;

  const next: Progression = {
    coins: progression.coins + fightCoins,
    heroes: progression.heroes.map((entry) =>
      entry.hero_id === summary.hero_id
        ? {
            ...entry,
            points: entry.points + fightPoints,
            wins: entry.wins + (won ? 1 : 0),
            dodges: entry.dodges + summary.dodges,
            jumps: entry.jumps + summary.jumps,
            crouches: entry.crouches + summary.crouches,
            casts: entry.casts + summary.casts,
          }
        : entry,
    ),
    task_rounds: progression.task_rounds,
    inventory: progression.inventory,
  };

  return {
    progression: next,
    reward: {
      coins: fightCoins,
      points: fightPoints,
      completed_tasks: [],
      round_cleared: false,
    },
  };
}

/** Credit one completed task game to the hero's current round. */
export function applyTaskGame(
  rules: GameRules,
  progression: Progression,
  heroId: string,
  taskId: string,
): { readonly progression: Progression; readonly reward: FightReward } {
  const hero = heroProgress(progression, heroId);
  const round = taskRoundFor(rules, progression, heroId);
  const task = roundTasks(rules, round).find((entry) => entry.id === taskId);
  if (hero === undefined || task === undefined || round.claimed.includes(taskId)) {
    return {
      progression,
      reward: { coins: 0, points: 0, completed_tasks: [], round_cleared: false },
    };
  }
  const claimed = [...round.claimed, taskId];
  const roundCleared = claimed.length === round.task_ids.length;
  const nextRound = roundCleared
    ? dealRound(rules, heroId, round.round + 1)
    : { ...round, progress: { ...round.progress, [taskId]: task.goal }, claimed };
  const coins =
    task.reward_coins + (roundCleared ? rules.progression.task_rounds.round_clear_bonus_coins : 0);
  const points =
    task.reward_points + (roundCleared ? rules.progression.task_rounds.round_clear_bonus_points : 0);
  return {
    progression: {
      ...progression,
      coins: progression.coins + coins,
      heroes: progression.heroes.map((entry) =>
        entry.hero_id === heroId ? { ...entry, points: entry.points + points } : entry,
      ),
      task_rounds: { ...progression.task_rounds, [heroId]: nextRound },
    },
    reward: { coins, points, completed_tasks: [task], round_cleared: roundCleared },
  };
}

/** Deal one round of tasks to a hero, by hero and round number. */
function dealRound(rules: GameRules, heroId: string, round: number): TaskRound {
  const pool = tasksForHero(rules, heroId);
  const perRound = rules.progression.task_rounds.tasks_per_round;
  const offset = (heroId.length + round) % Math.max(1, pool.length);
  const ordered = [...pool.slice(offset), ...pool.slice(0, offset)];
  return {
    hero_id: heroId,
    round,
    task_ids: ordered.slice(0, perRound).map((task) => task.id),
    progress: {},
    claimed: [],
  };
}

/** How far a task in a round has counted, capped at its goal. */
export function taskCount(round: TaskRound, task: ProgressionTask): number {
  return Math.min(task.goal, round.progress[task.id] ?? 0);
}

/** Whether a task in a round has already paid out. */
export function taskClaimed(round: TaskRound, task: ProgressionTask): boolean {
  return round.claimed.includes(task.id);
}

// --- Validation ------------------------------------------------------------

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * Validate a stored profile, falling back to a fresh one when it cannot be trusted.
 *
 * A profile read back from storage (or from a server) is data, not a promise: a level the
 * contract does not allow, a hero the roster does not have or an upgrade the store does
 * not sell would corrupt every screen that reads it, so anything unrecognised is dropped
 * rather than repaired.
 */
export function parseProgression(rules: GameRules, raw: unknown): Progression {
  const fresh = createProgression(rules);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fresh;
  }
  const source = raw as Record<string, unknown>;
  const coins = source['coins'];
  const heroes = source['heroes'];
  const rounds = source['task_rounds'];
  const inventory = source['inventory'];
  if (!isCount(coins) || !Array.isArray(heroes)) {
    return fresh;
  }

  const known = new Set(rules.heroes.map((hero) => hero.id));
  const knownUpgrades = new Set(rules.progression.store.upgrades.map((entry) => entry.id));
  const knownTasks = new Set(rules.progression.tasks.map((task) => task.id));
  const knownTools = new Set(rules.progression.store.tools.map((entry) => entry.id));

  const parsedHeroes: HeroProgress[] = [];
  for (const entry of heroes) {
    if (typeof entry !== 'object' || entry === null) {
      return fresh;
    }
    const hero = entry as Record<string, unknown>;
    const id = hero['hero_id'];
    const level = hero['level'];
    if (typeof id !== 'string' || !known.has(id) || typeof level !== 'number') {
      return fresh;
    }
    if (!Number.isInteger(level) || level < 1 || level > rules.progression.max_level) {
      return fresh;
    }
    const counter = (value: unknown): number => (isCount(value) ? value : 0);
    const upgrades = hero['upgrades'];
    const storedLevels = hero['attack_levels'];
    const attackLevels: Record<string, number> = {};
    for (const slot of ['basic', 'skill', 'ult'] as const) {
      const ability = rules.heroes.find((candidate) => candidate.id === id)?.kit[slot];
      const stored = typeof storedLevels === 'object' && storedLevels !== null
        ? (storedLevels as Record<string, unknown>)[slot]
        : undefined;
      // Older profiles predate attack levels. Level one is the migration default and keeps
      // every coin, task, relic, tool and hero level already stored.
      attackLevels[slot] =
        ability !== undefined && isCount(stored) && stored <= ability.max_level ? stored : 1;
    }
    parsedHeroes.push({
      hero_id: id,
      level,
      points: counter(hero['points']),
      wins: counter(hero['wins']),
      dodges: counter(hero['dodges']),
      jumps: counter(hero['jumps']),
      crouches: counter(hero['crouches']),
      casts: counter(hero['casts']),
      upgrades: isIdList(upgrades) ? upgrades.filter((name) => knownUpgrades.has(name)) : [],
      attack_levels: attackLevels,
    });
  }
  if (parsedHeroes.length !== rules.heroes.length) {
    return fresh;
  }

  const parsedRounds: Record<string, TaskRound> = {};
  if (typeof rounds === 'object' && rounds !== null && !Array.isArray(rounds)) {
    for (const [heroId, value] of Object.entries(rounds as Record<string, unknown>)) {
      if (!known.has(heroId) || typeof value !== 'object' || value === null) {
        continue;
      }
      const round = value as Record<string, unknown>;
      const taskIds = round['task_ids'];
      const progress = round['progress'];
      const claimed = round['claimed'];
      const number = round['round'];
      if (
        !isIdList(taskIds) ||
        typeof progress !== 'object' ||
        progress === null ||
        !isCount(number)
      ) {
        continue;
      }
      const parsedProgress: Record<string, number> = {};
      for (const [taskId, count] of Object.entries(progress as Record<string, unknown>)) {
        if (knownTasks.has(taskId) && isCount(count)) {
          parsedProgress[taskId] = count;
        }
      }
      parsedRounds[heroId] = {
        hero_id: heroId,
        round: number,
        task_ids: taskIds.filter((taskId) => knownTasks.has(taskId)),
        progress: parsedProgress,
        claimed: isIdList(claimed) ? claimed.filter((taskId) => knownTasks.has(taskId)) : [],
      };
    }
  }

  return {
    coins,
    heroes: rules.heroes.map(
      (hero) =>
        parsedHeroes.find((entry) => entry.hero_id === hero.id) ?? {
          hero_id: hero.id,
          level: 1,
          points: 0,
          wins: 0,
          dodges: 0,
          jumps: 0,
          crouches: 0,
          casts: 0,
          upgrades: [],
          attack_levels: { basic: 1, skill: 1, ult: 1 },
        },
    ),
    task_rounds: parsedRounds,
    inventory: isIdList(inventory) ? inventory.filter((tool) => knownTools.has(tool)) : [],
  };
}
