/**
 * Bifrost Forge Surge tests.
 *
 * The mini-game is pure, so every assertion is about the simulation's rules: grading
 * against the contract's peak band, the surge and instability arithmetic, the stall, and
 * determinism from a seed.
 */

import { describe, expect, it } from 'vitest';

import { rules } from '../../engine/rules';
import { recordingContext, recordingSpriteCanvas } from '../../test/recordingContext';
import { createGlowSprites } from '../vfx/vectorRigs';
import {
  chargeAt,
  createTrial,
  cycleMsFor,
  drawTrial,
  forgeTrialConfig,
  gradeOffset,
  gradeWindows,
  pressTrial,
  stepTrial,
  summariseTrial,
  timeLeftMs,
} from './bifrostForgeSurge';
import type { ForgeTrialState } from './bifrostForgeSurge';

const config = forgeTrialConfig(rules.trials, 'bifrost_forge_surge');
const forge = config.forge;

/** A running state with the charge placed at a chosen offset from the peak. */
function withCharge(state: ForgeTrialState, charge: number): ForgeTrialState {
  return { ...state, rearmMs: 0, phase: 'running', charge };
}

function strikeAt(state: ForgeTrialState, charge: number): ForgeTrialState {
  return pressTrial(withCharge(state, charge));
}

describe('forge trial config', () => {
  it('resolves the tuning the contract ships', () => {
    expect(config.trialId).toBe('bifrost_forge_surge');
    expect(forge.duration_ms).toBe(30_000);
    expect(forge.surge_target_pct).toBe(100);
    expect(config.cutoffs.S).toBe(9500);
  });

  it('fails loudly for a trial that carries no forge block', () => {
    expect(() => forgeTrialConfig(rules.trials, 'vibranium_ricochet')).toThrow(/forge/);
  });
});

describe('grading', () => {
  it('derives the peak band from the contract', () => {
    const windows = gradeWindows(forge);
    expect(windows.goodHalfWidth).toBe(forge.peak_band_pct / 2);
    expect(windows.perfectHalfWidth).toBe((windows.goodHalfWidth * forge.perfect_fraction_pct) / 100);
  });

  it('grades at the peak as perfect, near it as good, far from it as a miss', () => {
    const windows = gradeWindows(forge);
    expect(gradeOffset(0, windows)).toBe('perfect');
    expect(gradeOffset(-windows.goodHalfWidth, windows)).toBe('good');
    expect(gradeOffset(-windows.goodHalfWidth - 1, windows)).toBe('miss');
  });

  it('rises to the peak and falls back once per cycle', () => {
    expect(chargeAt(1000, 0)).toBe(0);
    expect(chargeAt(1000, 500)).toBe(100);
    expect(chargeAt(1000, 1000)).toBeCloseTo(0, 6);
  });
});

describe('simulation', () => {
  it('speeds the cycle up with every strike, down to the contract floor', () => {
    expect(cycleMsFor(forge, 0)).toBe(forge.base_cycle_ms);
    expect(cycleMsFor(forge, 1)).toBe(forge.base_cycle_ms - forge.cycle_gain_ms);
    expect(cycleMsFor(forge, 1000)).toBe(forge.min_cycle_ms);
  });

  it('refuses a strike while re-arming, stalled or finished', () => {
    const ready = withCharge(createTrial(config, 1), 100);
    const struck = pressTrial(ready);
    expect(pressTrial(struck)).toBe(struck);

    const stalled: ForgeTrialState = { ...ready, phase: 'stalled' };
    expect(pressTrial(stalled)).toBe(stalled);

    const finished: ForgeTrialState = { ...ready, phase: 'finished' };
    expect(pressTrial(finished)).toBe(finished);
  });

  it('banks surge on a hit and pays the base plus the streak bonus', () => {
    const state = strikeAt(createTrial(config, 1), 100);
    expect(state.lastLock?.grade).toBe('perfect');
    expect(state.surge).toBe(forge.charge_pct_per_hit);
    expect(state.score).toBe(forge.points_per_perfect);
    expect(state.streak).toBe(1);
  });

  it('releases a Surge at the contract target and pays the bonus once', () => {
    let state = createTrial(config, 2);
    const strikes = forge.surge_target_pct / forge.charge_pct_per_hit;
    for (let index = 0; index < strikes; index += 1) {
      state = strikeAt(state, 100);
    }
    expect(state.surges).toBe(1);
    expect(state.surge).toBe(0);
    expect(state.lastLock?.boosted).toBe(true);
    expect(state.score).toBeGreaterThanOrEqual(forge.surge_bonus_points);
  });

  it('adds instability on a miss, and a hit cools it', () => {
    const missed = strikeAt(createTrial(config, 3), 0);
    expect(missed.lastLock?.grade).toBe('miss');
    expect(missed.instability).toBe(forge.instability_pct_per_miss);
    expect(missed.streak).toBe(0);
    expect(missed.surge).toBe(0);

    const cooled = strikeAt(missed, 100);
    expect(cooled.instability).toBe(forge.instability_pct_per_miss - forge.instability_cool_per_hit_pct);
  });

  it('stalls the forge at maximum instability and freezes the charge', () => {
    let state = createTrial(config, 4);
    const misses = forge.instability_max_pct / forge.instability_pct_per_miss;
    for (let index = 0; index < misses; index += 1) {
      state = strikeAt(state, 0);
    }
    expect(state.phase).toBe('stalled');
    expect(state.stallMs).toBe(forge.stall_ms);

    const frozen = stepTrial(state, 100);
    expect(frozen.charge).toBe(state.charge);

    let recovering = frozen;
    for (let index = 0; index < 20; index += 1) {
      recovering = stepTrial(recovering, 100);
    }
    expect(recovering.phase).toBe('running');
    expect(recovering.instability).toBe(0);
  });

  it('finishes when the clock runs out', () => {
    let state = createTrial(config, 5);
    for (let index = 0; index < 400; index += 1) {
      state = stepTrial(state, 100);
    }
    expect(state.phase).toBe('finished');
    expect(timeLeftMs(state)).toBe(0);
  });

  it('replays identically from the same seed', () => {
    const play = (): ForgeTrialState => {
      let state = createTrial(config, 11);
      for (let index = 0; index < 30; index += 1) {
        state = pressTrial(stepTrial(state, 90));
      }
      return state;
    };
    expect(play()).toEqual(play());
  });

  it('summarises with the rank the contract cutoffs give', () => {
    const state = { ...createTrial(config, 1), score: config.cutoffs.B };
    expect(summariseTrial(state).rank).toBe('B');
    expect(summariseTrial({ ...state, score: 0 }).rank).toBe('C');
  });
});

describe('renderer', () => {
  it('paints a frame without leaking the context state', () => {
    const target = recordingContext();
    const sprites = createGlowSprites((width, height) => recordingSpriteCanvas(width, height).canvas);
    drawTrial(target.ctx, strikeAt(createTrial(config, 1), 100), sprites);

    expect(target.called('fillRect')).toBeGreaterThan(0);
    expect(target.saveCount()).toBe(target.restoreCount());
  });
});
