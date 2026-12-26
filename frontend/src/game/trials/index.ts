/**
 * The four hero trials behind one interface.
 *
 * Each mini-game is its own pure module, but the screen that hosts them only needs six
 * operations: make a run, advance it, press, paint, summarise, and read the clock. This
 * registry is the seam — adding a fifth trial means adding one entry here, not another
 * branch in the screen.
 */

import type { Trial } from '../../engine/rules';
import type { GlowSprites } from '../vfx/vectorRigs';
import * as arc from './arcCalibration';
import * as forge from './bifrostForgeSurge';
import * as ricochet from './vibraniumRicochet';
import * as sigil from './sanctumSigilTrace';
import type { LockGrade, TrialSummary } from './trialCommon';

/** A gauge the HUD shows beside the score, e.g. reactor heat or banked surge. */
export interface TrialGauge {
  readonly label: string;
  readonly value: number;
  readonly max: number;
}

/** What a trial needs to describe itself to the screen that hosts it. */
export interface TrialModule<TConfig, TState> {
  /** The trial id this module implements. */
  readonly id: string;
  /** The heading the screen shows. */
  readonly heading: string;
  /** One sentence on how to play. */
  readonly howToPlay: string;
  /** The label on the press control. */
  readonly actionLabel: string;
  /** What the HUD calls the gauge. */
  readonly gaugeLabel: string;
  /** Resolve the contract tuning, throwing when the contract does not carry it. */
  readonly config: (trials: readonly Trial[], trialId: string) => TConfig;
  readonly create: (config: TConfig, seed: number) => TState;
  readonly step: (state: TState, dtMs: number) => TState;
  readonly press: (state: TState) => TState;
  readonly draw: (ctx: CanvasRenderingContext2D, state: TState, sprites: GlowSprites) => void;
  readonly summary: (state: TState) => TrialSummary;
  readonly timeLeftMs: (state: TState) => number;
  readonly finished: (state: TState) => boolean;
  /** True while a press would be accepted. */
  readonly accepting: (state: TState) => boolean;
  readonly lastGrade: (state: TState) => LockGrade | null;
  readonly lastBoosted: (state: TState) => boolean;
  readonly streak: (state: TState) => number;
  readonly gauge: (state: TState) => TrialGauge;
}

/** An erased module, so the registry can hold all four behind one type. */
export type AnyTrialModule = TrialModule<never, unknown>;

/** Wrap a module so its config and state types disappear at the registry boundary. */
function register<TConfig, TState>(module: TrialModule<TConfig, TState>): AnyTrialModule {
  return module as unknown as AnyTrialModule;
}

const arcModule: TrialModule<arc.ArcTrialConfig, arc.TrialState> = {
  id: 'arc_calibration',
  heading: 'Calibrate the arc reactor',
  howToPlay: 'Press Space or click when the needle crosses the gold band. Four hits in a row ignite Overdrive.',
  actionLabel: 'LOCK',
  gaugeLabel: 'Heat',
  config: (trials) => arc.arcTrialConfig(trials),
  create: arc.createTrial,
  step: arc.stepTrial,
  press: arc.pressTrial,
  draw: (ctx, state, sprites) => {
    arc.drawTrial(ctx, state, sprites);
  },
  summary: (state) => arc.summariseTrial(state),
  timeLeftMs: arc.timeRemainingMs,
  finished: (state) => state.phase === 'finished',
  accepting: (state) => state.phase === 'running' && state.rearmMs === 0,
  lastGrade: (state) => state.lastLock?.grade ?? null,
  lastBoosted: (state) => state.lastLock?.overdrive ?? false,
  streak: (state) => state.streak,
  gauge: (state) => ({
    label: 'Heat',
    value: state.heat,
    max: state.config.arc.heat_max_pct,
  }),
};

const ricochetModule: TrialModule<ricochet.RicochetTrialConfig, ricochet.RicochetTrialState> = {
  id: 'vibranium_ricochet',
  heading: 'Throw the shield back',
  howToPlay: 'Press Space or click while the shield crosses the gold band. Three hits in a row enter Combo.',
  actionLabel: 'THROW',
  gaugeLabel: 'Combo',
  config: ricochet.ricochetTrialConfig,
  create: ricochet.createTrial,
  step: ricochet.stepTrial,
  press: ricochet.pressTrial,
  draw: (ctx, state, sprites) => {
    ricochet.drawTrial(ctx, state, sprites);
  },
  summary: ricochet.summariseTrial,
  timeLeftMs: ricochet.timeLeftMs,
  finished: (state) => state.phase === 'finished',
  accepting: (state) => state.phase === 'running' && state.rearmMs === 0,
  lastGrade: (state) => state.lastLock?.grade ?? null,
  lastBoosted: (state) => state.lastLock?.boosted ?? false,
  streak: (state) => state.streak,
  gauge: (state) => ({
    label: 'Combo',
    value: state.streak,
    max: state.config.ricochet.combo_streak,
  }),
};

const forgeModule: TrialModule<forge.ForgeTrialConfig, forge.ForgeTrialState> = {
  id: 'bifrost_forge_surge',
  heading: 'Strike the forge at its peak',
  howToPlay: 'Press Space or click while the charge sits in the gold peak. Four strikes release a Surge.',
  actionLabel: 'STRIKE',
  gaugeLabel: 'Instability',
  config: forge.forgeTrialConfig,
  create: forge.createTrial,
  step: forge.stepTrial,
  press: forge.pressTrial,
  draw: (ctx, state, sprites) => {
    forge.drawTrial(ctx, state, sprites);
  },
  summary: forge.summariseTrial,
  timeLeftMs: forge.timeLeftMs,
  finished: (state) => state.phase === 'finished',
  accepting: (state) => state.phase === 'running' && state.rearmMs === 0,
  lastGrade: (state) => state.lastLock?.grade ?? null,
  lastBoosted: (state) => state.lastLock?.boosted ?? false,
  streak: (state) => state.streak,
  gauge: (state) => ({
    label: 'Instability',
    value: state.instability,
    max: state.config.forge.instability_max_pct,
  }),
};

const sigilModule: TrialModule<sigil.SigilTrialConfig, sigil.SigilTrialState> = {
  id: 'sanctum_sigil_trace',
  heading: 'Trace the sigil',
  howToPlay: 'Press Space or click when the lit node passes under the needle. Every seal lights the next node.',
  actionLabel: 'SEAL',
  gaugeLabel: 'Trace',
  config: sigil.sigilTrialConfig,
  create: sigil.createTrial,
  step: sigil.stepTrial,
  press: sigil.pressTrial,
  draw: (ctx, state, sprites) => {
    sigil.drawTrial(ctx, state, sprites);
  },
  summary: sigil.summariseTrial,
  timeLeftMs: sigil.timeLeftMs,
  finished: (state) => state.phase === 'finished',
  accepting: (state) => state.phase === 'running' && state.rearmMs === 0,
  lastGrade: (state) => state.lastLock?.grade ?? null,
  lastBoosted: (state) => state.lastLock?.boosted ?? false,
  streak: (state) => state.streak,
  gauge: (state) => ({
    label: 'Trace',
    value: state.trace,
    max: state.config.sigil.trace_target_pct,
  }),
};

/** Every trial module, by trial id. */
export const TRIAL_MODULES: Readonly<Record<string, AnyTrialModule>> = {
  arc_calibration: register(arcModule),
  vibranium_ricochet: register(ricochetModule),
  bifrost_forge_surge: register(forgeModule),
  sanctum_sigil_trace: register(sigilModule),
};

/** The module for a trial id, or undefined when no mini-game implements it. */
export function trialModule(trialId: string): AnyTrialModule | undefined {
  return TRIAL_MODULES[trialId];
}

/** The trial ids that have a playable mini-game, in contract order. */
export function playableTrialIds(trials: readonly Trial[]): string[] {
  return trials.filter((trial) => TRIAL_MODULES[trial.id] !== undefined).map((trial) => trial.id);
}
