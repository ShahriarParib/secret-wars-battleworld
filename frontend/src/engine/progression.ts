/**
 * Persistent progression: coins, per-hero levels and points, and per-hero tasks.
 *
 * Every number comes from `rules.progression`; this module only applies it. It is pure —
 * it takes a profile and a finished fight and returns the next profile — so the same
 * fight always pays the same, and the storage layer (local or server) never has to decide
 * a reward.
 *
 * A hero's level maps to the contract tier it fights at: level 1 is tier 0, and the top
 * level is the top tier. Coins buy levels; tasks and wins pay coins and points.
 */

import type { GameRules, ProgressionTask } from './rules';

/** Everything a profile remembers about one hero. */
export interface HeroProgress {
  readonly hero_id: string;
  /** 1-based. `tier` is `level - 1`. */
  readonly level: number;
  readonly points: number;
  readonly wins: number;
  readonly dodges: number;
  readonly guards: number;
  readonly casts: number;
}

/** What a profile remembers between sessions. */
export interface Progression {
  readonly coins: number;
  readonly heroes: readonly HeroProgress[];
  /** How far each task has counted, keyed by task id. */
  readonly task_progress: Readonly<Record<string, number>>;
  /** Task ids that have already paid out. */
  readonly tasks_claimed: readonly string[];
}

/** The parts of a finished fight that progression reads. */
export interface FightSummary {
  readonly hero_id: string;
  readonly status: 'won' | 'lost';
  readonly score: number;
  readonly dodges: number;
  readonly guards: number;
  readonly casts: number;
}

/** What one fight paid, and what it unlocked. */
export interface FightReward {
  readonly coins: number;
  readonly points: number;
  readonly completed_tasks: readonly ProgressionTask[];
}

/** A fresh profile: every hero at level 1, no coins, no task progress. */
export function createProgression(rules: GameRules): Progression {
  return {
    coins: rules.progression.starting_coins,
    heroes: rules.heroes.map((hero) => ({
      hero_id: hero.id,
      level: 1,
      points: 0,
      wins: 0,
      dodges: 0,
      guards: 0,
      casts: 0,
    })),
    task_progress: {},
    tasks_claimed: [],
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

/** The tasks that belong to one hero. */
export function tasksForHero(rules: GameRules, heroId: string): readonly ProgressionTask[] {
  return rules.progression.tasks.filter((task) => task.hero_id === heroId);
}

function metricOf(summary: FightSummary, metric: ProgressionTask['metric']): number {
  switch (metric) {
    case 'wins':
      return summary.status === 'won' ? 1 : 0;
    case 'dodges':
      return summary.dodges;
    case 'guards':
      return summary.guards;
    case 'casts':
      return summary.casts;
  }
}

/**
 * Fold a finished fight into a profile.
 *
 * Only a win pays coins and points; a loss still advances the hero's task counts, because
 * a dodge or a guard happened whether or not the fight was won. A task pays once, on the
 * fight that first takes it to its goal.
 */
export function applyFight(
  rules: GameRules,
  progression: Progression,
  summary: FightSummary,
): { readonly progression: Progression; readonly reward: FightReward } {
  const hero = heroProgress(progression, summary.hero_id);
  if (hero === undefined) {
    return { progression, reward: { coins: 0, points: 0, completed_tasks: [] } };
  }

  const won = summary.status === 'won';
  const rewards = rules.progression.rewards;
  const taskProgress: Record<string, number> = { ...progression.task_progress };
  const claimed: string[] = [...progression.tasks_claimed];
  const completed: ProgressionTask[] = [];

  for (const task of tasksForHero(rules, summary.hero_id)) {
    if (claimed.includes(task.id)) {
      continue;
    }
    const count = (taskProgress[task.id] ?? 0) + metricOf(summary, task.metric);
    taskProgress[task.id] = count;
    if (count >= task.goal) {
      claimed.push(task.id);
      completed.push(task);
    }
  }

  const fightCoins = won
    ? rewards.coins_per_win + rewards.coins_per_1000_score * Math.floor(summary.score / 1000)
    : 0;
  const fightPoints = won
    ? rewards.points_per_win +
      rewards.points_per_dodge * summary.dodges +
      rewards.points_per_guard * summary.guards
    : 0;
  const taskCoins = completed.reduce((total, task) => total + task.reward_coins, 0);
  const taskPoints = completed.reduce((total, task) => total + task.reward_points, 0);

  const next: Progression = {
    coins: progression.coins + fightCoins + taskCoins,
    heroes: progression.heroes.map((entry) =>
      entry.hero_id === summary.hero_id
        ? {
            ...entry,
            points: entry.points + fightPoints + taskPoints,
            wins: entry.wins + (won ? 1 : 0),
            dodges: entry.dodges + summary.dodges,
            guards: entry.guards + summary.guards,
            casts: entry.casts + summary.casts,
          }
        : entry,
    ),
    task_progress: taskProgress,
    tasks_claimed: claimed,
  };

  return {
    progression: next,
    reward: {
      coins: fightCoins + taskCoins,
      points: fightPoints + taskPoints,
      completed_tasks: completed,
    },
  };
}

/** How far a task has counted, capped at its goal. */
export function taskCount(progression: Progression, task: ProgressionTask): number {
  return Math.min(task.goal, progression.task_progress[task.id] ?? 0);
}

/** Whether a task has already paid out. */
export function taskClaimed(progression: Progression, task: ProgressionTask): boolean {
  return progression.tasks_claimed.includes(task.id);
}

/**
 * Validate a stored profile, falling back to a fresh one when it cannot be trusted.
 *
 * A profile read back from storage (or from a server) is data, not a promise: a level the
 * contract does not allow or a hero the roster does not have would corrupt every screen
 * that reads it, so anything unrecognised is dropped rather than repaired.
 */
export function parseProgression(rules: GameRules, raw: unknown): Progression {
  const fresh = createProgression(rules);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fresh;
  }
  const source = raw as Record<string, unknown>;
  const coins = source['coins'];
  const heroes = source['heroes'];
  const taskProgress = source['task_progress'];
  const claimed = source['tasks_claimed'];
  if (typeof coins !== 'number' || !Number.isInteger(coins) || coins < 0) {
    return fresh;
  }
  if (!Array.isArray(heroes) || typeof taskProgress !== 'object' || taskProgress === null) {
    return fresh;
  }

  const known = new Set(rules.heroes.map((hero) => hero.id));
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
    const counter = (value: unknown): number =>
      typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
    parsedHeroes.push({
      hero_id: id,
      level,
      points: counter(hero['points']),
      wins: counter(hero['wins']),
      dodges: counter(hero['dodges']),
      guards: counter(hero['guards']),
      casts: counter(hero['casts']),
    });
  }
  if (parsedHeroes.length !== rules.heroes.length) {
    return fresh;
  }

  const taskIds = new Set(rules.progression.tasks.map((task) => task.id));
  const parsedProgress: Record<string, number> = {};
  for (const [id, count] of Object.entries(taskProgress as Record<string, unknown>)) {
    if (taskIds.has(id) && typeof count === 'number' && Number.isInteger(count) && count >= 0) {
      parsedProgress[id] = count;
    }
  }
  const parsedClaimed = Array.isArray(claimed)
    ? claimed.filter((id): id is string => typeof id === 'string' && taskIds.has(id))
    : [];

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
          guards: 0,
          casts: 0,
        },
    ),
    task_progress: parsedProgress,
    tasks_claimed: parsedClaimed,
  };
}
