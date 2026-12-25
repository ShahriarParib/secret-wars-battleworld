/**
 * Thor's Bifrost Forge Surge trial.
 *
 * The forge charges and the player strikes at the peak. The charge rises from 0 to 100 and
 * back once per cycle; a press is graded by its distance from the peak band. A hit banks
 * surge, a miss adds instability, and instability at its maximum stalls the forge. Banking
 * to `surge_target_pct` releases a Surge that pays a one-off bonus.
 *
 * The simulation is pure and every number comes from `trials[].forge` in the contract;
 * `drawTrial` only paints what the simulation grades against.
 */

import { createPrng, nextInt } from '../../engine/prng';
import type { PrngState } from '../../engine/prng';
import type { BifrostForgeSurge, Trial, TrialRankCutoffs } from '../../engine/rules';
import { RIG_PALETTE, displayFontStack, hexToRgba } from '../vfx/vectorRigs';
import type { GlowSprites } from '../vfx/vectorRigs';
import { findTrial, hitPoints, summarise, timeRemainingMs } from './trialCommon';
import type { LockGrade, LockResult, TrialSummary } from './trialCommon';

export interface ForgeTrialConfig {
  readonly trialId: string;
  readonly name: string;
  readonly forge: BifrostForgeSurge;
  readonly cutoffs: TrialRankCutoffs;
}

/** Resolve a trial's tuning from the contract, or throw when it carries no forge block. */
export function forgeTrialConfig(trials: readonly Trial[], trialId: string): ForgeTrialConfig {
  const trial = findTrial(trials, trialId);
  const forge = trial?.forge;
  if (trial === undefined || forge === undefined) {
    throw new Error(`contract has no trial ${trialId} with a forge block`);
  }
  return { trialId: trial.id, name: trial.name, forge, cutoffs: trial.rank_cutoffs };
}

export type TrialPhase = 'running' | 'stalled' | 'finished';

export interface ForgeTrialState {
  readonly config: ForgeTrialConfig;
  readonly seed: number;
  readonly prng: PrngState;
  readonly phase: TrialPhase;
  readonly elapsedMs: number;
  readonly rearmMs: number;
  /** Milliseconds left on a stall. */
  readonly stallMs: number;
  /** Milliseconds into the current charge cycle. */
  readonly cycleMs: number;
  /** Charge level 0..100: up to the peak, then back down. */
  readonly charge: number;
  /** Banked surge as a percentage of `surge_target_pct`. */
  readonly surge: number;
  /** Instability as a percentage of `instability_max_pct`. */
  readonly instability: number;
  /** Surges released so far. */
  readonly surges: number;
  readonly score: number;
  readonly streak: number;
  readonly bestStreak: number;
  readonly perfects: number;
  readonly goods: number;
  readonly misses: number;
  readonly log: readonly LockResult[];
  readonly lastLock: LockResult | null;
}

export interface GradeWindows {
  readonly goodHalfWidth: number;
  readonly perfectHalfWidth: number;
}

export function gradeWindows(forge: BifrostForgeSurge): GradeWindows {
  const goodHalfWidth = forge.peak_band_pct / 2;
  return {
    goodHalfWidth,
    perfectHalfWidth: (goodHalfWidth * forge.perfect_fraction_pct) / 100,
  };
}

export function gradeOffset(offset: number, windows: GradeWindows): LockGrade {
  const distance = Math.abs(offset);
  if (distance <= windows.perfectHalfWidth) {
    return 'perfect';
  }
  return distance <= windows.goodHalfWidth ? 'good' : 'miss';
}

/** Milliseconds one full charge cycle takes after `locks` locks. */
export function cycleMsFor(forge: BifrostForgeSurge, locks: number): number {
  return Math.max(forge.min_cycle_ms, forge.base_cycle_ms - forge.cycle_gain_ms * locks);
}

/** Charge level at `ms` into a cycle: a triangle wave peaking at the middle. */
export function chargeAt(cycle: number, ms: number): number {
  const half = cycle / 2;
  const t = ((ms % cycle) + cycle) % cycle;
  return t <= half ? (100 * t) / half : 200 - (100 * t) / half;
}

export function createTrial(config: ForgeTrialConfig, seed: number): ForgeTrialState {
  // The PRNG is drawn once so a run carries a seed, even though the cycle is deterministic.
  const prng = nextInt(createPrng(seed), 100).state;
  return {
    config,
    seed,
    prng,
    phase: 'running',
    elapsedMs: 0,
    rearmMs: 0,
    stallMs: 0,
    cycleMs: 0,
    charge: 0,
    surge: 0,
    instability: 0,
    surges: 0,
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

export function timeLeftMs(state: ForgeTrialState): number {
  return timeRemainingMs(state.config.forge.duration_ms, state.elapsedMs);
}

/** Advance the trial by `dtMs`. The charge freezes while the forge is stalled. */
export function stepTrial(state: ForgeTrialState, dtMs: number): ForgeTrialState {
  if (dtMs <= 0 || state.phase === 'finished') {
    return state;
  }
  const { forge } = state.config;
  const elapsedMs = Math.min(forge.duration_ms, state.elapsedMs + dtMs);
  const stalled = state.phase === 'stalled';
  const stallMs = stalled ? Math.max(0, state.stallMs - dtMs) : state.stallMs;
  const stallFinished = stalled && stallMs === 0;

  const cycleMs = stalled ? state.cycleMs : state.cycleMs + dtMs;
  const cycle = cycleMsFor(forge, state.log.length);

  let phase: TrialPhase = state.phase;
  if (elapsedMs >= forge.duration_ms) {
    phase = 'finished';
  } else if (stallFinished) {
    phase = 'running';
  }

  return {
    ...state,
    phase,
    elapsedMs,
    rearmMs: Math.max(0, state.rearmMs - dtMs),
    stallMs,
    cycleMs,
    charge: stalled ? state.charge : chargeAt(cycle, cycleMs),
    instability: stallFinished ? 0 : state.instability,
  };
}

/** Strike the forge. Ignored while it is re-arming, stalled or finished. */
export function pressTrial(state: ForgeTrialState): ForgeTrialState {
  const { forge } = state.config;
  if (state.phase !== 'running' || state.rearmMs > 0) {
    return state;
  }

  const windows = gradeWindows(forge);
  // The peak is at the middle of the cycle, so distance is measured from 100.
  const offset = state.charge - 100;
  const grade = gradeOffset(offset, windows);
  const hit = grade !== 'miss';
  const points = hit
    ? hitPoints(
        grade === 'perfect' ? forge.points_per_perfect : forge.points_per_good,
        forge.streak_bonus_points,
        state.streak,
      )
    : 0;
  const streak = hit ? state.streak + 1 : 0;

  const surge = hit ? state.surge + forge.charge_pct_per_hit : state.surge;
  const released = surge >= forge.surge_target_pct;
  const instability = hit
    ? Math.max(0, state.instability - forge.instability_cool_per_hit_pct)
    : Math.min(forge.instability_max_pct, state.instability + forge.instability_pct_per_miss);
  const stalled = instability >= forge.instability_max_pct;

  const result: LockResult = { grade, offset, points, boosted: released, atMs: state.elapsedMs };

  return {
    ...state,
    rearmMs: forge.rearm_ms,
    stallMs: stalled ? forge.stall_ms : state.stallMs,
    phase: stalled ? 'stalled' : state.phase,
    surge: released ? 0 : surge,
    surges: state.surges + (released ? 1 : 0),
    instability,
    score: state.score + points + (released ? forge.surge_bonus_points : 0),
    streak,
    bestStreak: Math.max(state.bestStreak, streak),
    perfects: state.perfects + (grade === 'perfect' ? 1 : 0),
    goods: state.goods + (grade === 'good' ? 1 : 0),
    misses: state.misses + (grade === 'miss' ? 1 : 0),
    log: [...state.log, result],
    lastLock: result,
  };
}

export function summariseTrial(state: ForgeTrialState): TrialSummary {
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

export interface TrialLayout {
  readonly centreX: number;
  readonly centreY: number;
  readonly height: number;
}

const DEFAULT_LAYOUT: TrialLayout = { centreX: 640, centreY: 400, height: 380 };

/** Paint one frame. Reads state, writes pixels, never changes the simulation. */
export function drawTrial(
  ctx: CanvasRenderingContext2D,
  state: ForgeTrialState,
  sprites: GlowSprites,
  layout: TrialLayout = DEFAULT_LAYOUT,
): void {
  const { forge } = state.config;
  const windows = gradeWindows(forge);
  const stalled = state.phase === 'stalled';
  const top = layout.centreY - layout.height / 2;
  const at = (charge: number): number => top + layout.height - (layout.height * charge) / 100;
  const width = 90;

  // Column.
  ctx.fillStyle = hexToRgba(RIG_PALETTE.cream, 0.12);
  ctx.fillRect(layout.centreX - width / 2, top, width, layout.height);

  // The peak band and its perfect core.
  ctx.fillStyle = stalled ? hexToRgba(RIG_PALETTE.ultronSteel, 0.5) : RIG_PALETTE.ironGold;
  ctx.fillRect(
    layout.centreX - width / 2,
    at(100 - windows.goodHalfWidth),
    width,
    at(100 + windows.goodHalfWidth) - at(100 - windows.goodHalfWidth),
  );
  ctx.fillStyle = stalled ? RIG_PALETTE.ultronSteel : RIG_PALETTE.white;
  ctx.fillRect(
    layout.centreX - width / 2,
    at(100 - windows.perfectHalfWidth),
    width,
    at(100 + windows.perfectHalfWidth) - at(100 - windows.perfectHalfWidth),
  );

  // The charge marker: Stormbreaker's hammer head riding the column.
  const y = at(state.charge);
  ctx.beginPath();
  ctx.moveTo(layout.centreX - 70, y);
  ctx.lineTo(layout.centreX + 70, y);
  ctx.lineWidth = 12;
  ctx.lineCap = 'round';
  ctx.strokeStyle = RIG_PALETTE.ink;
  ctx.stroke();
  ctx.lineWidth = 6;
  ctx.strokeStyle = RIG_PALETTE.arcCyan;
  ctx.stroke();

  const glow = sprites.get(RIG_PALETTE.arcCyan, 80);
  if (glow !== null) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.6;
    ctx.drawImage(glow, layout.centreX - 80, y - 80, 160, 160);
    ctx.restore();
  }

  // Surge banked, drawn as a bar beside the column.
  const surgeShare = Math.min(1, state.surge / forge.surge_target_pct);
  ctx.fillStyle = hexToRgba(RIG_PALETTE.cream, 0.12);
  ctx.fillRect(layout.centreX + 150, top, 26, layout.height);
  ctx.fillStyle = RIG_PALETTE.perfectGold;
  ctx.fillRect(layout.centreX + 150, top + layout.height * (1 - surgeShare), 26, layout.height * surgeShare);

  ctx.font = `30px ${displayFontStack()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 6;
  ctx.strokeStyle = RIG_PALETTE.ink;
  const label = stalled ? 'STALLED!' : `SURGE ${String(state.surges)}`;
  ctx.strokeText(label, layout.centreX, top - 40);
  ctx.fillStyle = stalled ? RIG_PALETTE.heatOrange : RIG_PALETTE.perfectGold;
  ctx.fillText(label, layout.centreX, top - 40);
}
