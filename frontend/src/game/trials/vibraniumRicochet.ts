/**
 * Captain America's Vibranium Ricochet trial.
 *
 * The shield crosses a track and the player throws it back. The marker sweeps the track
 * from end to end; a press is graded by how far the marker is from the centre of the gold
 * band. Every lock shortens the crossing, a streak of `combo_streak` enters Combo, and a
 * miss costs points and resets the streak.
 *
 * The simulation is pure — it takes the tuning and returns the next state, and touches no
 * clock, DOM or global — so the same seed replays the same trial. `drawTrial` only paints.
 * Every number comes from `trials[].ricochet` in the contract.
 */

import { createPrng, nextInt } from '../../engine/prng';
import type { PrngState } from '../../engine/prng';
import type { Trial, TrialRankCutoffs, VibraniumRicochet } from '../../engine/rules';
import { RIG_PALETTE, displayFontStack, hexToRgba } from '../vfx/vectorRigs';
import type { GlowSprites } from '../vfx/vectorRigs';
import { findTrial, hitPoints, summarise, timeRemainingMs } from './trialCommon';
import type { LockGrade, LockResult, TrialSummary } from './trialCommon';

export interface RicochetTrialConfig {
  readonly trialId: string;
  readonly name: string;
  readonly ricochet: VibraniumRicochet;
  readonly cutoffs: TrialRankCutoffs;
}

/** Resolve a trial's tuning from the contract, or throw when it carries no ricochet block. */
export function ricochetTrialConfig(trials: readonly Trial[], trialId: string): RicochetTrialConfig {
  const trial = findTrial(trials, trialId);
  const ricochet = trial?.ricochet;
  if (trial === undefined || ricochet === undefined) {
    throw new Error(`contract has no trial ${trialId} with a ricochet block`);
  }
  return { trialId: trial.id, name: trial.name, ricochet, cutoffs: trial.rank_cutoffs };
}

export type TrialPhase = 'running' | 'finished';

export interface RicochetTrialState {
  readonly config: RicochetTrialConfig;
  readonly seed: number;
  readonly prng: PrngState;
  readonly phase: TrialPhase;
  readonly elapsedMs: number;
  readonly rearmMs: number;
  /** Marker position along the track, 0..100. */
  readonly position: number;
  /** +1 travels toward 100, -1 toward 0. */
  readonly direction: 1 | -1;
  /** Centre of the gold band, 0..100. */
  readonly target: number;
  readonly score: number;
  readonly streak: number;
  readonly bestStreak: number;
  readonly perfects: number;
  readonly goods: number;
  readonly misses: number;
  readonly log: readonly LockResult[];
  readonly lastLock: LockResult | null;
}

/** The grade bands for the current state, in percentage points of the track. */
export interface GradeWindows {
  readonly goodHalfWidth: number;
  readonly perfectHalfWidth: number;
}

export function gradeWindows(ricochet: VibraniumRicochet): GradeWindows {
  const goodHalfWidth = ricochet.sweet_spot_pct / 2;
  return {
    goodHalfWidth,
    perfectHalfWidth: (goodHalfWidth * ricochet.perfect_fraction_pct) / 100,
  };
}

export function gradeOffset(offset: number, windows: GradeWindows): LockGrade {
  const distance = Math.abs(offset);
  if (distance <= windows.perfectHalfWidth) {
    return 'perfect';
  }
  return distance <= windows.goodHalfWidth ? 'good' : 'miss';
}

export function isCombo(ricochet: VibraniumRicochet, streak: number): boolean {
  return streak >= ricochet.combo_streak;
}

/** Milliseconds one crossing takes after `locks` locks. */
export function sweepMs(ricochet: VibraniumRicochet, locks: number): number {
  return Math.max(ricochet.min_sweep_ms, ricochet.base_sweep_ms - ricochet.sweep_gain_ms * locks);
}

/**
 * The next band centre, drawn so it is at least a full band away from the marker.
 *
 * The band may be wrapped to the other end of the track rather than clamped, so a press
 * can never be graded against a band that the marker has just been pinned to.
 */
function nextTarget(
  prng: PrngState,
  ricochet: VibraniumRicochet,
  position: number,
): { prng: PrngState; target: number } {
  const span = Math.max(1, 100 - ricochet.sweet_spot_pct * 2);
  const draw = nextInt(prng, span);
  const target = position + ricochet.sweet_spot_pct + draw.index;
  return {
    prng: draw.state,
    target: target > 100 ? target - 100 : target,
  };
}

export function createTrial(config: RicochetTrialConfig, seed: number): RicochetTrialState {
  const drawn = nextTarget(createPrng(seed), config.ricochet, 0);
  return {
    config,
    seed,
    prng: drawn.prng,
    phase: 'running',
    elapsedMs: 0,
    rearmMs: 0,
    position: 0,
    direction: 1,
    target: drawn.target,
    score: 0,
    streak: 0,
    bestStreak: 0,
    perfects: 0,
    goods: 0,
    misses: 0,
    log: [],
    lastLock: null,
  };
}

export function timeLeftMs(state: RicochetTrialState): number {
  return timeRemainingMs(state.config.ricochet.duration_ms, state.elapsedMs);
}

/** Advance the trial by `dtMs`. The marker bounces at both ends of the track. */
export function stepTrial(state: RicochetTrialState, dtMs: number): RicochetTrialState {
  if (dtMs <= 0 || state.phase === 'finished') {
    return state;
  }
  const { ricochet } = state.config;
  const elapsedMs = Math.min(ricochet.duration_ms, state.elapsedMs + dtMs);
  const travel = (100 * dtMs) / sweepMs(ricochet, state.log.length);

  let position = state.position + travel * state.direction;
  let direction = state.direction;
  if (position >= 100) {
    position = 200 - position;
    direction = -1;
  } else if (position <= 0) {
    position = -position;
    direction = 1;
  }

  return {
    ...state,
    phase: elapsedMs >= ricochet.duration_ms ? 'finished' : state.phase,
    elapsedMs,
    rearmMs: Math.max(0, state.rearmMs - dtMs),
    position,
    direction,
  };
}

/** Throw the shield back. Ignored while the arm is re-arming or the trial has ended. */
export function pressTrial(state: RicochetTrialState): RicochetTrialState {
  const { ricochet } = state.config;
  if (state.phase !== 'running' || state.rearmMs > 0) {
    return state;
  }

  const windows = gradeWindows(ricochet);
  const offset = state.position - state.target;
  const grade = gradeOffset(offset, windows);
  const hit = grade !== 'miss';
  const boosted = hit && isCombo(ricochet, state.streak);
  const base = grade === 'perfect' ? ricochet.points_per_perfect : ricochet.points_per_good;
  // Combo pays `combo_mult_pct` of the base points; the streak bonus is added on top.
  const points = hit
    ? hitPoints(
        boosted ? Math.floor((base * ricochet.combo_mult_pct) / 100) : base,
        ricochet.streak_bonus_points,
        state.streak,
        ricochet.combo_streak,
      )
    : 0;
  const streak = hit ? state.streak + 1 : 0;

  const result: LockResult = { grade, offset, points, boosted, atMs: state.elapsedMs };
  const drawn = nextTarget(state.prng, ricochet, state.position);

  return {
    ...state,
    prng: drawn.prng,
    target: drawn.target,
    rearmMs: ricochet.rearm_ms,
    score: Math.max(0, state.score + points - (hit ? 0 : ricochet.combo_penalty_points)),
    streak,
    bestStreak: Math.max(state.bestStreak, streak),
    perfects: state.perfects + (grade === 'perfect' ? 1 : 0),
    goods: state.goods + (grade === 'good' ? 1 : 0),
    misses: state.misses + (grade === 'miss' ? 1 : 0),
    log: [...state.log, result],
    lastLock: result,
  };
}

export function summariseTrial(state: RicochetTrialState): TrialSummary {
  return summarise(
    {
      score: state.score,
      streak: state.streak,
      bestStreak: state.bestStreak,
      perfects: state.perfects,
      goods: state.goods,
      misses: state.misses,
      locks: state.log.length,
    },
    state.config.cutoffs,
  );
}

// --- Presentation ----------------------------------------------------------

/** Where the track sits in the logical 1280x720 space. */
export interface TrialLayout {
  readonly centreX: number;
  readonly centreY: number;
  readonly width: number;
}

const DEFAULT_LAYOUT: TrialLayout = { centreX: 640, centreY: 400, width: 860 };

/** Paint one frame. Reads state, writes pixels, never changes the simulation. */
export function drawTrial(
  ctx: CanvasRenderingContext2D,
  state: RicochetTrialState,
  sprites: GlowSprites,
  layout: TrialLayout = DEFAULT_LAYOUT,
): void {
  const { ricochet } = state.config;
  const windows = gradeWindows(ricochet);
  const left = layout.centreX - layout.width / 2;
  const at = (percent: number): number => left + (layout.width * percent) / 100;
  const band = 34;

  // Track.
  ctx.beginPath();
  ctx.moveTo(left, layout.centreY);
  ctx.lineTo(left + layout.width, layout.centreY);
  ctx.lineWidth = band;
  ctx.lineCap = 'butt';
  ctx.strokeStyle = hexToRgba(RIG_PALETTE.cream, 0.12);
  ctx.stroke();

  // The gold band, then its perfect core: exactly what the simulation grades against.
  ctx.lineWidth = band;
  ctx.strokeStyle = RIG_PALETTE.ironGold;
  ctx.beginPath();
  ctx.moveTo(at(state.target - windows.goodHalfWidth), layout.centreY);
  ctx.lineTo(at(state.target + windows.goodHalfWidth), layout.centreY);
  ctx.stroke();
  ctx.strokeStyle = RIG_PALETTE.white;
  ctx.beginPath();
  ctx.moveTo(at(state.target - windows.perfectHalfWidth), layout.centreY);
  ctx.lineTo(at(state.target + windows.perfectHalfWidth), layout.centreY);
  ctx.stroke();

  // The shield marker.
  const x = at(state.position);
  const rings: readonly (readonly [number, string])[] = [
    [46, RIG_PALETTE.shieldSilver],
    [36, RIG_PALETTE.ironRed],
    [24, RIG_PALETTE.white],
    [13, RIG_PALETTE.capBlue],
  ];
  for (const [radius, fill] of rings) {
    ctx.beginPath();
    ctx.arc(x, layout.centreY, radius, 0, Math.PI * 2);
    ctx.lineWidth = 5;
    ctx.strokeStyle = RIG_PALETTE.ink;
    ctx.stroke();
    ctx.fillStyle = fill;
    ctx.fill();
  }
  const glow = sprites.get(RIG_PALETTE.arcCyan, 70);
  if (glow !== null) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.55;
    ctx.drawImage(glow, x - 70, layout.centreY - 70, 140, 140);
    ctx.restore();
  }

  if (isCombo(ricochet, state.streak)) {
    ctx.font = `30px ${displayFontStack()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 6;
    ctx.strokeStyle = RIG_PALETTE.ink;
    const label = `COMBO x${String(ricochet.combo_mult_pct / 100)}`;
    ctx.strokeText(label, layout.centreX, layout.centreY - 110);
    ctx.fillStyle = RIG_PALETTE.perfectGold;
    ctx.fillText(label, layout.centreX, layout.centreY - 110);
  }

  if (state.lastLock !== null && state.elapsedMs - state.lastLock.atMs < 260) {
    const colour =
      state.lastLock.grade === 'perfect'
        ? RIG_PALETTE.perfectGold
        : state.lastLock.grade === 'good'
          ? RIG_PALETTE.goodGreen
          : RIG_PALETTE.missRed;
    ctx.beginPath();
    ctx.arc(x, layout.centreY, 62, 0, Math.PI * 2);
    ctx.lineWidth = 6;
    ctx.strokeStyle = colour;
    ctx.stroke();
  }
}
