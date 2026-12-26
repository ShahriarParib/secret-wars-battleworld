/**
 * Doctor Strange's Sanctum Sigil Trace trial.
 *
 * A mandala of nodes turns under a fixed needle and the player seals the lit node. The lit
 * node advances by one after each seal, so the whole sigil is traced in order. A seal is
 * graded by the angular distance between the lit node and the needle. A wrong seal costs
 * part of the trace and breaks the streak; tracing to `trace_target_pct` completes the
 * sigil for a bonus and starts a new, faster rotation.
 *
 * The simulation is pure and every number comes from `trials[].sigil` in the contract;
 * `drawTrial` only paints what the simulation grades against.
 */

import { createPrng, nextInt } from '../../engine/prng';
import type { PrngState } from '../../engine/prng';
import type { SanctumSigilTrace, Trial, TrialRankCutoffs } from '../../engine/rules';
import { RIG_PALETTE, displayFontStack, hexToRgba } from '../vfx/vectorRigs';
import type { GlowSprites } from '../vfx/vectorRigs';
import { findTrial, hitPoints, summarise, timeRemainingMs } from './trialCommon';
import type { LockGrade, LockResult, TrialSummary } from './trialCommon';

export interface SigilTrialConfig {
  readonly trialId: string;
  readonly name: string;
  readonly sigil: SanctumSigilTrace;
  readonly cutoffs: TrialRankCutoffs;
}

/** Resolve a trial's tuning from the contract, or throw when it carries no sigil block. */
export function sigilTrialConfig(trials: readonly Trial[], trialId: string): SigilTrialConfig {
  const trial = findTrial(trials, trialId);
  const sigil = trial?.sigil;
  if (trial === undefined || sigil === undefined) {
    throw new Error(`contract has no trial ${trialId} with a sigil block`);
  }
  return { trialId: trial.id, name: trial.name, sigil, cutoffs: trial.rank_cutoffs };
}

export type TrialPhase = 'running' | 'finished';

export interface SigilTrialState {
  readonly config: SigilTrialConfig;
  readonly seed: number;
  readonly prng: PrngState;
  readonly phase: TrialPhase;
  readonly elapsedMs: number;
  readonly rearmMs: number;
  /** Mandala rotation in degrees, normalised to [0, 360). */
  readonly rotation: number;
  /** Index of the node the next seal must hit. */
  readonly litNode: number;
  /** Trace progress as a percentage of `trace_target_pct`. */
  readonly trace: number;
  /** Sigils completed so far. */
  readonly completions: number;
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

export function gradeWindows(sigil: SanctumSigilTrace): GradeWindows {
  const goodHalfWidth = sigil.sweet_spot_deg / 2;
  return {
    goodHalfWidth,
    perfectHalfWidth: (goodHalfWidth * sigil.perfect_fraction_pct) / 100,
  };
}

export function gradeOffset(offset: number, windows: GradeWindows): LockGrade {
  const distance = Math.abs(offset);
  if (distance <= windows.perfectHalfWidth) {
    return 'perfect';
  }
  return distance <= windows.goodHalfWidth ? 'good' : 'miss';
}

/** Signed smallest difference between two angles, in (-180, 180]. */
export function angleDelta(from: number, to: number): number {
  const raw = (((to - from) % 360) + 540) % 360 - 180;
  return raw === -180 ? 180 : raw;
}

function normalise(angle: number): number {
  return ((angle % 360) + 360) % 360;
}

/** Degrees per second after `locks` seals and `completions` completed sigils. */
export function spinDegPerSecond(sigil: SanctumSigilTrace, locks: number, completions: number): number {
  const base = Math.min(
    sigil.max_spin_deg_per_s,
    sigil.base_spin_deg_per_s + sigil.spin_gain_deg_per_s * (locks + completions * sigil.nodes),
  );
  return base;
}

/** Where node `index` sits on the turning mandala, in degrees. */
export function nodeAngle(sigil: SanctumSigilTrace, index: number, rotation: number): number {
  return normalise((360 / sigil.nodes) * index + rotation);
}

/** Trace gained per correct seal, as a percentage of the whole sigil. */
function tracePerSeal(sigil: SanctumSigilTrace): number {
  return 100 / sigil.nodes;
}

export function createTrial(config: SigilTrialConfig, seed: number): SigilTrialState {
  const prng = nextInt(createPrng(seed), 360).state;
  return {
    config,
    seed,
    prng,
    phase: 'running',
    elapsedMs: 0,
    rearmMs: 0,
    rotation: 0,
    litNode: 0,
    trace: 0,
    completions: 0,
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

export function timeLeftMs(state: SigilTrialState): number {
  return timeRemainingMs(state.config.sigil.duration_ms, state.elapsedMs);
}

export function stepTrial(state: SigilTrialState, dtMs: number): SigilTrialState {
  if (dtMs <= 0 || state.phase === 'finished') {
    return state;
  }
  const { sigil } = state.config;
  const elapsedMs = Math.min(sigil.duration_ms, state.elapsedMs + dtMs);
  const spin = (spinDegPerSecond(sigil, state.log.length, state.completions) * dtMs) / 1000;
  return {
    ...state,
    phase: elapsedMs >= sigil.duration_ms ? 'finished' : state.phase,
    elapsedMs,
    rearmMs: Math.max(0, state.rearmMs - dtMs),
    rotation: normalise(state.rotation + spin),
  };
}

/** Seal the lit node. Ignored while the hand is re-arming or the trial has ended. */
export function pressTrial(state: SigilTrialState): SigilTrialState {
  const { sigil } = state.config;
  if (state.phase !== 'running' || state.rearmMs > 0) {
    return state;
  }

  const windows = gradeWindows(sigil);
  const lit = nodeAngle(sigil, state.litNode, state.rotation);
  // The needle is fixed at 12 o'clock, which the rig convention calls 0 degrees.
  const offset = angleDelta(0, lit);
  const grade = gradeOffset(offset, windows);
  const hit = grade !== 'miss';
  const points = hit
    ? hitPoints(
        grade === 'perfect' ? sigil.points_per_perfect : sigil.points_per_good,
        sigil.streak_bonus_points,
        state.streak,
      )
    : 0;
  const streak = hit ? state.streak + 1 : 0;

  const trace = hit
    ? state.trace + tracePerSeal(sigil)
    : Math.max(0, state.trace - sigil.wrong_seal_pct);
  // The trace is a sum of `100 / nodes` shares, so a whole sigil can land a hair under
  // the target through float rounding alone. The tolerance only absorbs that rounding.
  const completed = hit && trace >= sigil.trace_target_pct - 1e-9;
  const result: LockResult = { grade, offset, points, boosted: completed, atMs: state.elapsedMs };

  return {
    ...state,
    rearmMs: sigil.rearm_ms,
    litNode: hit ? (state.litNode + 1) % sigil.nodes : state.litNode,
    trace: completed ? 0 : trace,
    completions: state.completions + (completed ? 1 : 0),
    score: state.score + points + (completed ? sigil.completion_bonus_points : 0),
    streak,
    bestStreak: Math.max(state.bestStreak, streak),
    perfects: state.perfects + (grade === 'perfect' ? 1 : 0),
    goods: state.goods + (grade === 'good' ? 1 : 0),
    misses: state.misses + (grade === 'miss' ? 1 : 0),
    log: [...state.log, result],
    lastLock: result,
  };
}

export function summariseTrial(state: SigilTrialState): TrialSummary {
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
  readonly radius: number;
}

const DEFAULT_LAYOUT: TrialLayout = { centreX: 640, centreY: 400, radius: 190 };

function polar(layout: TrialLayout, radius: number, degrees: number): { x: number; y: number } {
  const radians = ((degrees - 90) * Math.PI) / 180;
  return {
    x: layout.centreX + Math.cos(radians) * radius,
    y: layout.centreY + Math.sin(radians) * radius,
  };
}

/** Paint one frame. Reads state, writes pixels, never changes the simulation. */
export function drawTrial(
  ctx: CanvasRenderingContext2D,
  state: SigilTrialState,
  sprites: GlowSprites,
  layout: TrialLayout = DEFAULT_LAYOUT,
): void {
  const { sigil } = state.config;
  const windows = gradeWindows(sigil);
  const pulse = 0.75 + 0.25 * Math.sin(state.elapsedMs / 120);

  // The two rings of the mandala.
  for (const scale of [1, 0.62]) {
    ctx.beginPath();
    ctx.arc(layout.centreX, layout.centreY, layout.radius * scale, 0, Math.PI * 2);
    ctx.lineWidth = 4;
    ctx.strokeStyle = hexToRgba(RIG_PALETTE.eldritchGold, 0.7);
    ctx.stroke();
  }

  // The fixed needle at 12 o'clock, with the grade band drawn around it.
  const band = 26;
  const start = ((-windows.goodHalfWidth - 90) * Math.PI) / 180;
  const end = ((windows.goodHalfWidth - 90) * Math.PI) / 180;
  ctx.beginPath();
  ctx.arc(layout.centreX, layout.centreY, layout.radius, start, end);
  ctx.lineWidth = band;
  ctx.lineCap = 'butt';
  ctx.strokeStyle = hexToRgba(RIG_PALETTE.ironGold, 0.55);
  ctx.stroke();
  const coreStart = ((-windows.perfectHalfWidth - 90) * Math.PI) / 180;
  const coreEnd = ((windows.perfectHalfWidth - 90) * Math.PI) / 180;
  ctx.beginPath();
  ctx.arc(layout.centreX, layout.centreY, layout.radius, coreStart, coreEnd);
  ctx.strokeStyle = hexToRgba(RIG_PALETTE.white, 0.7);
  ctx.stroke();

  const tip = polar(layout, layout.radius + band + 6, 0);
  const base = polar(layout, layout.radius - band - 6, 0);
  ctx.beginPath();
  ctx.moveTo(base.x, base.y);
  ctx.lineTo(tip.x, tip.y);
  ctx.lineWidth = 7;
  ctx.lineCap = 'round';
  ctx.strokeStyle = RIG_PALETTE.ink;
  ctx.stroke();
  ctx.lineWidth = 4;
  ctx.strokeStyle = RIG_PALETTE.cream;
  ctx.stroke();

  for (let index = 0; index < sigil.nodes; index += 1) {
    const degrees = nodeAngle(sigil, index, state.rotation);
    const point = polar(layout, layout.radius, degrees);
    const lit = index === state.litNode;
    ctx.beginPath();
    ctx.arc(point.x, point.y, lit ? 20 : 13, 0, Math.PI * 2);
    ctx.lineWidth = 4;
    ctx.strokeStyle = RIG_PALETTE.ink;
    ctx.stroke();
    ctx.fillStyle = lit ? RIG_PALETTE.eldritchGold : RIG_PALETTE.panelBg;
    ctx.fill();

    if (lit) {
      const glow = sprites.get(RIG_PALETTE.eldritchGold, 60);
      if (glow !== null) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = pulse;
        ctx.drawImage(glow, point.x - 60, point.y - 60, 120, 120);
        ctx.restore();
      }
    }
  }

  ctx.font = `30px ${displayFontStack()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 6;
  ctx.strokeStyle = RIG_PALETTE.ink;
  const label = `SIGIL ${String(state.completions)} — ${String(Math.round(state.trace))}%`;
  ctx.strokeText(label, layout.centreX, layout.centreY + layout.radius + 70);
  ctx.fillStyle = RIG_PALETTE.eldritchGold;
  ctx.fillText(label, layout.centreX, layout.centreY + layout.radius + 70);
}
