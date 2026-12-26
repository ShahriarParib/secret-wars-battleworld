/**
 * What the four hero trials share.
 *
 * Each mini-game is its own module with its own rules, but they agree on three things:
 * how a score becomes a rank, what a finished run reports, and how a trial id resolves to
 * the contract entry that carries its tuning. Keeping those here means a fourth trial
 * cannot quietly grade itself differently from the other three.
 */

import type { Trial, TrialRankCutoffs } from '../../engine/rules';

export type TrialRank = 'S' | 'A' | 'B' | 'C';

/** The headline numbers a finished trial reports. Trials never award S+. */
export interface TrialSummary {
  readonly score: number;
  readonly rank: TrialRank;
  readonly perfects: number;
  readonly goods: number;
  readonly misses: number;
  readonly bestStreak: number;
  readonly locks: number;
}

/** Highest rank whose cutoff the score meets. */
export function trialRank(score: number, cutoffs: TrialRankCutoffs): TrialRank {
  if (score >= cutoffs.S) {
    return 'S';
  }
  if (score >= cutoffs.A) {
    return 'A';
  }
  if (score >= cutoffs.B) {
    return 'B';
  }
  return 'C';
}

/** How a press was graded. */
export type LockGrade = 'perfect' | 'good' | 'miss';

/** One graded press. */
export interface LockResult {
  readonly grade: LockGrade;
  /** Signed distance from the sweet-spot centre, in the trial's own unit. */
  readonly offset: number;
  readonly points: number;
  /** True when the press was paid at the trial's combo rate. */
  readonly boosted: boolean;
  readonly atMs: number;
}

/** The counters every trial keeps, and the summary they produce. */
export interface TrialTally {
  readonly score: number;
  readonly streak: number;
  readonly bestStreak: number;
  readonly perfects: number;
  readonly goods: number;
  readonly misses: number;
  readonly locks: number;
}

export function summarise(tally: TrialTally, cutoffs: TrialRankCutoffs): TrialSummary {
  return {
    score: tally.score,
    rank: trialRank(tally.score, cutoffs),
    perfects: tally.perfects,
    goods: tally.goods,
    misses: tally.misses,
    bestStreak: tally.bestStreak,
    locks: tally.locks,
  };
}

/** The contract entry for a trial id, or undefined when the contract has no such trial. */
export function findTrial(trials: readonly Trial[], trialId: string): Trial | undefined {
  return trials.find((trial) => trial.id === trialId);
}

/** Milliseconds left on the clock, floored at zero. */
export function timeRemainingMs(durationMs: number, elapsedMs: number): number {
  return Math.max(0, durationMs - elapsedMs);
}

/**
 * Points for one hit: the base value plus the streak bonus.
 *
 * A trial that caps its streak bonus passes the cap; one that does not lets the streak
 * run, so the bonus grows for as long as the player keeps hitting.
 */
export function hitPoints(
  base: number,
  streakBonus: number,
  streak: number,
  streakCap = streak,
): number {
  return base + streakBonus * Math.min(streak, streakCap);
}
