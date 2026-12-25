/**
 * The Mark 85 Arc Calibration trial: a 30-second reactor mini-game.
 *
 * Three reactor arcs spin around the arc reactor, each with a gold sweet spot. A press
 * locks the next arc in sequence and is graded by how close its needle is to the centre
 * of that arc's sweet spot. Hits build a streak; a long enough streak enters Overdrive,
 * which widens the sweet spot and multiplies the points. A miss heats the reactor, and a
 * reactor at maximum heat vents — locking every arc for a moment.
 *
 * The module is split in two:
 *
 * - `createTrial` / `stepTrial` / `pressTrial` are pure. They take the tuning and return
 *   the next state, use the engine's Mulberry32 PRNG for the sweet-spot placement, and
 *   touch no clock, DOM or global. The same seed therefore replays the same trial, which
 *   is what lets the whole mini-game be unit-tested in Node.
 * - `drawTrial` paints a state onto a 2D context. It reads state and writes pixels; it
 *   never changes the simulation.
 *
 * Every number comes from `trials[].arc` in the contract. Nothing here is a balance
 * constant, and no two values are written twice.
 */

import { createPrng, nextInt } from '../../engine/prng';
import type { PrngState } from '../../engine/prng';
import type { ArcCalibration, Trial, TrialRankCutoffs } from '../../engine/rules';
import { RIG_PALETTE, displayFontStack, hexToRgba } from '../vfx/vectorRigs';
import type { GlowSprites } from '../vfx/vectorRigs';

// --- Tuning ----------------------------------------------------------------

/** The trial's tuning and rank cutoffs, resolved from the contract. */
export interface ArcTrialConfig {
  readonly trialId: string;
  readonly name: string;
  readonly arc: ArcCalibration;
  readonly cutoffs: TrialRankCutoffs;
}

/**
 * Resolve the Arc Calibration config from the contract.
 *
 * @throws {Error} when the contract carries no trial with an `arc` block, so a missing
 * mini-game fails at startup instead of rendering an empty screen.
 */
export function arcTrialConfig(trials: readonly Trial[]): ArcTrialConfig {
  const trial = trials.find((entry) => entry.arc !== undefined);
  const arc = trial?.arc;
  if (trial === undefined || arc === undefined) {
    throw new Error('contract has no trial with an arc block');
  }
  return { trialId: trial.id, name: trial.name, arc, cutoffs: trial.rank_cutoffs };
}

// --- State -----------------------------------------------------------------

/** How a lock was graded. */
export type LockGrade = 'perfect' | 'good' | 'miss';

export type TrialPhase = 'running' | 'venting' | 'finished';

/** One spinning arc. */
export interface ArcState {
  /** Needle angle in degrees, normalised to [0, 360). */
  readonly angle: number;
  /** Centre of the gold sweet spot in degrees, normalised to [0, 360). */
  readonly target: number;
  /** +1 spins clockwise, -1 anticlockwise. */
  readonly direction: 1 | -1;
  /** Grade of the last lock on this arc, or null before the first lock. */
  readonly lastGrade: LockGrade | null;
  /** Milliseconds since the last lock, for the lock flash. */
  readonly sinceLockMs: number;
}

export interface TrialState {
  readonly config: ArcTrialConfig;
  readonly seed: number;
  readonly prng: PrngState;
  readonly phase: TrialPhase;
  /** Milliseconds elapsed on the clock. */
  readonly elapsedMs: number;
  /** Milliseconds left before another press is accepted. */
  readonly rearmMs: number;
  /** Milliseconds left on a vent. */
  readonly ventMs: number;
  /** Index of the arc the next press locks. */
  readonly activeArc: number;
  readonly arcs: readonly ArcState[];
  readonly score: number;
  readonly streak: number;
  /** Highest streak reached. */
  readonly bestStreak: number;
  /** Reactor heat as a percentage of `heat_max_pct`. */
  readonly heat: number;
  readonly perfects: number;
  readonly goods: number;
  readonly misses: number;
  /** Every lock, in order. A replay of the trial is this list plus the seed. */
  readonly log: readonly LockResult[];
  /** The most recent lock, for the HUD. */
  readonly lastLock: LockResult | null;
}

/** One graded lock. */
export interface LockResult {
  readonly arc: number;
  readonly grade: LockGrade;
  /** Signed distance from the sweet-spot centre in degrees, in (-180, 180]. */
  readonly offsetDeg: number;
  readonly points: number;
  readonly overdrive: boolean;
  readonly atMs: number;
}

/** The grade bands, in degrees, for the current sweet-spot width. */
export interface GradeWindows {
  readonly goodHalfWidth: number;
  readonly perfectHalfWidth: number;
}

/**
 * The angular half-widths a lock is graded against.
 *
 * `sweet_spot_deg` is the full width of the gold band, so a lock is GOOD anywhere inside
 * half of it, and PERFECT inside `perfect_fraction_pct` of that half. Overdrive widens
 * the band once the streak reaches `overdrive_streak`.
 */
export function gradeWindows(arc: ArcCalibration, overdrive: boolean): GradeWindows {
  const goodHalfWidth = (overdrive ? arc.overdrive_sweet_spot_deg : arc.sweet_spot_deg) / 2;
  return {
    goodHalfWidth,
    perfectHalfWidth: (goodHalfWidth * arc.perfect_fraction_pct) / 100,
  };
}

/** Whether the streak has reached Overdrive. */
export function isOverdrive(arc: ArcCalibration, streak: number): boolean {
  return streak >= arc.overdrive_streak;
}

/** Signed smallest difference between two angles, in (-180, 180]. */
export function angleDelta(from: number, to: number): number {
  const raw = (((to - from) % 360) + 540) % 360 - 180;
  return raw === -180 ? 180 : raw;
}

function normalise(angle: number): number {
  return ((angle % 360) + 360) % 360;
}

/** Points for one hit: the base value, Overdrive's multiplier, and the streak bonus. */
export function lockPoints(
  arc: ArcCalibration,
  grade: Exclude<LockGrade, 'miss'>,
  streak: number,
): number {
  const base = grade === 'perfect' ? arc.points_per_perfect : arc.points_per_good;
  const overdrive = isOverdrive(arc, streak);
  const multiplied = overdrive ? Math.floor((base * arc.overdrive_mult_pct) / 100) : base;
  const bonus = arc.streak_bonus_points * Math.min(streak, arc.overdrive_streak);
  return multiplied + bonus;
}

/** Grade a lock from its signed offset and the current windows. */
export function gradeOffset(offsetDeg: number, windows: GradeWindows): LockGrade {
  const distance = Math.abs(offsetDeg);
  if (distance <= windows.perfectHalfWidth) {
    return 'perfect';
  }
  return distance <= windows.goodHalfWidth ? 'good' : 'miss';
}

/** Highest rank whose cutoff the score meets. Trials never award S+. */
export function trialRank(score: number, cutoffs: TrialRankCutoffs): 'S' | 'A' | 'B' | 'C' {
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

// --- Simulation ------------------------------------------------------------

/**
 * Draw the next sweet-spot centre for an arc.
 *
 * The new spot is placed at least a full sweet-spot width away from the needle, so a
 * player cannot farm a stationary target: every lock moves the goalposts. The offset comes
 * from the engine PRNG, so the whole trial is reproducible from its seed.
 */
function nextTarget(prng: PrngState, arc: ArcCalibration, needle: number): { prng: PrngState; target: number } {
  const span = 360 - arc.sweet_spot_deg * 2;
  const draw = nextInt(prng, Math.max(1, Math.floor(span)));
  return {
    prng: draw.state,
    target: normalise(needle + arc.sweet_spot_deg + draw.index),
  };
}

/** Create a trial at rest, ready to run. */
export function createTrial(config: ArcTrialConfig, seed: number): TrialState {
  const { arc } = config;
  let prng = createPrng(seed);
  const arcs: ArcState[] = [];
  for (let index = 0; index < arc.arcs; index += 1) {
    const angle = normalise((360 / arc.arcs) * index);
    const drawn = nextTarget(prng, arc, angle);
    prng = drawn.prng;
    arcs.push({
      angle,
      target: drawn.target,
      direction: index % 2 === 0 ? 1 : -1,
      lastGrade: null,
      sinceLockMs: Number.MAX_SAFE_INTEGER,
    });
  }

  return {
    config,
    seed,
    prng,
    phase: 'running',
    elapsedMs: 0,
    rearmMs: 0,
    ventMs: 0,
    activeArc: 0,
    arcs,
    score: 0,
    streak: 0,
    bestStreak: 0,
    heat: 0,
    perfects: 0,
    goods: 0,
    misses: 0,
    log: [],
    lastLock: null,
  };
}

/** Current spin speed in degrees per second: the base plus the gain per lock, capped. */
export function spinDegPerSecond(arc: ArcCalibration, locks: number): number {
  return Math.min(arc.max_spin_deg_per_s, arc.base_spin_deg_per_s + arc.spin_gain_deg_per_s * locks);
}

/** Milliseconds left on the clock, floored at zero. */
export function timeRemainingMs(state: TrialState): number {
  return Math.max(0, state.config.arc.duration_ms - state.elapsedMs);
}

/**
 * Advance the trial by `dtMs`.
 *
 * Arcs spin while the reactor is running and stop while it vents. A vent ends when its
 * timer runs out, and heat is cleared with it. The trial finishes when the clock does;
 * a press after that is ignored.
 */
export function stepTrial(state: TrialState, dtMs: number): TrialState {
  if (dtMs <= 0 || state.phase === 'finished') {
    return state;
  }

  const { arc } = state.config;
  const elapsedMs = Math.min(arc.duration_ms, state.elapsedMs + dtMs);
  const venting = state.phase === 'venting';
  const spin = venting ? 0 : (spinDegPerSecond(arc, state.log.length) * dtMs) / 1000;

  const arcs = state.arcs.map((entry) => ({
    ...entry,
    angle: normalise(entry.angle + spin * entry.direction),
    sinceLockMs: Math.min(Number.MAX_SAFE_INTEGER, entry.sinceLockMs + dtMs),
  }));

  const ventMs = venting ? Math.max(0, state.ventMs - dtMs) : state.ventMs;
  const ventFinished = venting && ventMs === 0;
  const phase: TrialPhase = elapsedMs >= arc.duration_ms ? 'finished' : ventFinished ? 'running' : state.phase;

  return {
    ...state,
    phase,
    elapsedMs,
    rearmMs: Math.max(0, state.rearmMs - dtMs),
    ventMs,
    heat: ventFinished ? 0 : state.heat,
    arcs,
  };
}

/**
 * Lock the active arc.
 *
 * A press is ignored while the reactor is re-arming or venting, so mashing cannot beat
 * timing. Returns the next state; `lastLock` describes what happened.
 */
export function pressTrial(state: TrialState): TrialState {
  const { arc } = state.config;
  if (state.phase !== 'running' || state.rearmMs > 0) {
    return state;
  }

  const index = state.activeArc;
  const current = state.arcs[index];
  if (current === undefined) {
    return state;
  }

  const overdrive = isOverdrive(arc, state.streak);
  const windows = gradeWindows(arc, overdrive);
  const offsetDeg = angleDelta(current.target, current.angle);
  const grade = gradeOffset(offsetDeg, windows);
  const hit = grade !== 'miss';
  const streak = hit ? state.streak + 1 : 0;
  const points = hit ? lockPoints(arc, grade === 'perfect' ? 'perfect' : 'good', state.streak) : 0;

  const result: LockResult = {
    arc: index,
    grade,
    offsetDeg,
    points,
    overdrive: hit && overdrive,
    atMs: state.elapsedMs,
  };

  const drawn = nextTarget(state.prng, arc, current.angle);
  // A miss reverses the arc, so the player has to re-read it rather than retry the same
  // timing.
  const reversed: 1 | -1 = current.direction === 1 ? -1 : 1;
  const arcs = state.arcs.map((entry, arcIndex) =>
    arcIndex === index
      ? {
          ...entry,
          target: drawn.target,
          lastGrade: grade,
          sinceLockMs: 0,
          direction: hit ? entry.direction : reversed,
        }
      : entry,
  );

  const heat = hit
    ? Math.max(0, state.heat - arc.heat_cool_per_hit_pct)
    : Math.min(arc.heat_max_pct, state.heat + arc.heat_per_miss_pct);
  const overheated = heat >= arc.heat_max_pct;

  return {
    ...state,
    prng: drawn.prng,
    arcs,
    activeArc: (index + 1) % state.arcs.length,
    rearmMs: arc.rearm_ms,
    ventMs: overheated ? arc.vent_ms : state.ventMs,
    phase: overheated ? 'venting' : state.phase,
    score: state.score + points,
    streak,
    bestStreak: Math.max(state.bestStreak, streak),
    heat,
    perfects: state.perfects + (grade === 'perfect' ? 1 : 0),
    goods: state.goods + (grade === 'good' ? 1 : 0),
    misses: state.misses + (grade === 'miss' ? 1 : 0),
    log: [...state.log, result],
    lastLock: result,
  };
}

/** The finished trial's headline numbers. */
export interface TrialSummary {
  readonly score: number;
  readonly rank: 'S' | 'A' | 'B' | 'C';
  readonly perfects: number;
  readonly goods: number;
  readonly misses: number;
  readonly bestStreak: number;
  readonly locks: number;
}

/** Summarise a trial. Safe to call mid-run; the rank simply reflects the score so far. */
export function summariseTrial(state: TrialState): TrialSummary {
  return {
    score: state.score,
    rank: trialRank(state.score, state.config.cutoffs),
    perfects: state.perfects,
    goods: state.goods,
    misses: state.misses,
    bestStreak: state.bestStreak,
    locks: state.log.length,
  };
}

// --- Presentation ----------------------------------------------------------

/** Where the reactor sits in a logical frame, in the same space `drawRig` uses. */
export interface TrialLayout {
  readonly centreX: number;
  readonly centreY: number;
  /** Radius of the outermost arc. */
  readonly radius: number;
}

const DEFAULT_LAYOUT: TrialLayout = { centreX: 640, centreY: 400, radius: 190 };

function arcRadius(layout: TrialLayout, index: number, count: number): number {
  return layout.radius - (index * layout.radius * 0.55) / Math.max(1, count);
}

function polarPoint(layout: TrialLayout, radius: number, degrees: number): { x: number; y: number } {
  const radians = ((degrees - 90) * Math.PI) / 180;
  return {
    x: layout.centreX + Math.cos(radians) * radius,
    y: layout.centreY + Math.sin(radians) * radius,
  };
}

function drawArcBand(
  ctx: CanvasRenderingContext2D,
  layout: TrialLayout,
  radius: number,
  centreDeg: number,
  halfWidthDeg: number,
  fill: string,
  lineWidth: number,
): void {
  // Canvas angles are clockwise from +x; the rig convention is clockwise from 12 o'clock.
  const start = ((centreDeg - halfWidthDeg - 90) * Math.PI) / 180;
  const end = ((centreDeg + halfWidthDeg - 90) * Math.PI) / 180;
  ctx.beginPath();
  ctx.arc(layout.centreX, layout.centreY, radius, start, end);
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'butt';
  ctx.strokeStyle = fill;
  ctx.stroke();
}

/**
 * Paint one frame of the trial.
 *
 * Reads the state, writes pixels. The grade bands are drawn from `gradeWindows`, so what
 * the player sees is exactly what the simulation grades against.
 */
export function drawTrial(
  ctx: CanvasRenderingContext2D,
  state: TrialState,
  sprites: GlowSprites,
  layout: TrialLayout = DEFAULT_LAYOUT,
): void {
  const { arc } = state.config;
  const overdrive = isOverdrive(arc, state.streak);
  const windows = gradeWindows(arc, overdrive);
  const count = state.arcs.length;
  const venting = state.phase === 'venting';
  const pulse = 0.75 + 0.25 * Math.sin(state.elapsedMs / 120);

  // Reactor core glow, hot in proportion to heat.
  const heatShare = Math.min(1, state.heat / arc.heat_max_pct);
  const coreColour = heatShare > 0.6 ? RIG_PALETTE.heatOrange : RIG_PALETTE.arcCyan;
  const core = polarPoint(layout, 0, 0);
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 0.35 + 0.45 * heatShare;
  const sprite = sprites.get(coreColour, 150);
  if (sprite !== null) {
    ctx.drawImage(sprite, core.x - 150, core.y - 150, 300, 300);
  }
  ctx.restore();

  state.arcs.forEach((entry, index) => {
    const radius = arcRadius(layout, index, count);
    const active = index === state.activeArc && state.phase === 'running';
    const band = active ? 22 : 16;

    // Track.
    drawArcBand(ctx, layout, radius, 0, 180, hexToRgba(RIG_PALETTE.cream, 0.12), band);

    // Sweet spot: the full GOOD band in gold, the PERFECT core in white.
    const spotFill = venting ? hexToRgba(RIG_PALETTE.ultronSteel, 0.5) : RIG_PALETTE.ironGold;
    drawArcBand(ctx, layout, radius, entry.target, windows.goodHalfWidth, spotFill, band);
    drawArcBand(
      ctx,
      layout,
      radius,
      entry.target,
      windows.perfectHalfWidth,
      venting ? RIG_PALETTE.ultronSteel : RIG_PALETTE.white,
      band,
    );

    // Lock flash.
    if (entry.sinceLockMs < 260 && entry.lastGrade !== null) {
      const flash = 1 - entry.sinceLockMs / 260;
      const colour = entry.lastGrade === 'perfect'
        ? RIG_PALETTE.perfectGold
        : entry.lastGrade === 'good'
          ? RIG_PALETTE.goodGreen
          : RIG_PALETTE.missRed;
      ctx.save();
      ctx.globalAlpha = flash * 0.8;
      drawArcBand(ctx, layout, radius, 0, 180, colour, band + 10);
      ctx.restore();
    }

    // Needle.
    const needle = polarPoint(layout, radius, entry.angle);
    const inner = polarPoint(layout, radius - band, entry.angle);
    const outer = polarPoint(layout, radius + band, entry.angle);
    ctx.beginPath();
    ctx.moveTo(inner.x, inner.y);
    ctx.lineTo(outer.x, outer.y);
    ctx.lineWidth = active ? 7 : 5;
    ctx.lineCap = 'round';
    ctx.strokeStyle = RIG_PALETTE.ink;
    ctx.stroke();
    ctx.lineWidth = active ? 4 : 2.5;
    ctx.strokeStyle = active ? RIG_PALETTE.cream : hexToRgba(RIG_PALETTE.cream, 0.7);
    ctx.stroke();

    // Needle tip glow.
    const tip = sprites.get(active ? RIG_PALETTE.arcCyan : RIG_PALETTE.cream, 22);
    if (tip !== null) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = active ? pulse : 0.35;
      ctx.drawImage(tip, needle.x - 22, needle.y - 22, 44, 44);
      ctx.restore();
    }

    // Active-arc marker.
    if (active) {
      const label = polarPoint(layout, radius + band + 16, entry.target);
      ctx.font = `22px ${displayFontStack()}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 5;
      ctx.strokeStyle = RIG_PALETTE.ink;
      ctx.strokeText('LOCK', label.x, label.y);
      ctx.fillStyle = RIG_PALETTE.perfectGold;
      ctx.fillText('LOCK', label.x, label.y);
    }
  });

  // Reactor hub.
  ctx.beginPath();
  ctx.arc(layout.centreX, layout.centreY, 44, 0, Math.PI * 2);
  ctx.lineWidth = 6;
  ctx.strokeStyle = RIG_PALETTE.ink;
  ctx.stroke();
  ctx.fillStyle = RIG_PALETTE.panelBg;
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(layout.centreX - 22, layout.centreY - 18);
  ctx.lineTo(layout.centreX + 22, layout.centreY - 18);
  ctx.lineTo(layout.centreX, layout.centreY + 24);
  ctx.closePath();
  ctx.fillStyle = coreColour;
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.stroke();

  if (venting) {
    ctx.font = `54px ${displayFontStack()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 10;
    ctx.strokeStyle = RIG_PALETTE.ink;
    ctx.strokeText('VENTING!', layout.centreX, layout.centreY + layout.radius + 70);
    ctx.fillStyle = RIG_PALETTE.heatOrange;
    ctx.fillText('VENTING!', layout.centreX, layout.centreY + layout.radius + 70);
  }

  if (overdrive && !venting) {
    ctx.font = `30px ${displayFontStack()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 6;
    ctx.strokeStyle = RIG_PALETTE.ink;
    ctx.strokeText('OVERDRIVE x' + String(arc.overdrive_mult_pct / 100), layout.centreX, layout.centreY - layout.radius - 44);
    ctx.fillStyle = RIG_PALETTE.perfectGold;
    ctx.fillText('OVERDRIVE x' + String(arc.overdrive_mult_pct / 100), layout.centreX, layout.centreY - layout.radius - 44);
  }
}
