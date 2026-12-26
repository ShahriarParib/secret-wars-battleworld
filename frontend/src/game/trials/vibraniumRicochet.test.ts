/**
 * Vibranium Ricochet tests.
 *
 * The mini-game is pure, so every assertion is about the simulation's rules rather than
 * its pixels: grading against the contract's band, the Combo arithmetic, the miss penalty,
 * determinism from a seed, and that the renderer draws the band it grades against.
 */

import { describe, expect, it } from 'vitest';

import { rules } from '../../engine/rules';
import { recordingContext, recordingSpriteCanvas } from '../../test/recordingContext';
import { createGlowSprites } from '../vfx/vectorRigs';
import {
  createTrial,
  drawTrial,
  gradeOffset,
  gradeWindows,
  isCombo,
  pressTrial,
  ricochetTrialConfig,
  stepTrial,
  summariseTrial,
  sweepMs,
  timeLeftMs,
} from './vibraniumRicochet';
import type { RicochetTrialState } from './vibraniumRicochet';

const config = ricochetTrialConfig(rules.trials, 'vibranium_ricochet');
const ricochet = config.ricochet;

/**
 * A state with the marker placed at a chosen offset from the band centre.
 *
 * The band is pinned to the middle of the track so any offset in the graded range stays
 * on the track and the arithmetic under test is the grading, not the clamping.
 */
function withOffset(state: RicochetTrialState, offset: number): RicochetTrialState {
  return { ...state, rearmMs: 0, target: 50, position: 50 + offset };
}

function lockAt(state: RicochetTrialState, offset: number): RicochetTrialState {
  return pressTrial(withOffset(state, offset));
}

describe('ricochet trial config', () => {
  it('resolves the tuning the contract ships', () => {
    expect(config.trialId).toBe('vibranium_ricochet');
    expect(config.name).toBe('Vibranium Ricochet');
    expect(ricochet.duration_ms).toBe(30_000);
    expect(config.cutoffs.S).toBe(8500);
  });

  it('fails loudly for a trial that carries no ricochet block', () => {
    expect(() => ricochetTrialConfig(rules.trials, 'arc_calibration')).toThrow(/ricochet/);
    expect(() => ricochetTrialConfig(rules.trials, 'nope')).toThrow(/nope/);
  });
});

describe('grading', () => {
  it('derives the band from the contract', () => {
    const windows = gradeWindows(ricochet);
    expect(windows.goodHalfWidth).toBe(ricochet.sweet_spot_pct / 2);
    expect(windows.perfectHalfWidth).toBe((windows.goodHalfWidth * ricochet.perfect_fraction_pct) / 100);
  });

  it('grades inside the core as perfect, inside the band as good, outside as a miss', () => {
    const windows = gradeWindows(ricochet);
    expect(gradeOffset(0, windows)).toBe('perfect');
    expect(gradeOffset(windows.perfectHalfWidth + 0.5, windows)).toBe('good');
    expect(gradeOffset(-windows.goodHalfWidth, windows)).toBe('good');
    expect(gradeOffset(windows.goodHalfWidth + 0.5, windows)).toBe('miss');
  });
});

describe('simulation', () => {
  it('crosses the track in the contract time and bounces at the ends', () => {
    let state = createTrial(config, 7);
    const steps = Math.ceil(ricochet.base_sweep_ms / 50);
    for (let index = 0; index < steps; index += 1) {
      state = stepTrial(state, 50);
    }
    expect(state.direction).toBe(-1);
    expect(state.position).toBeLessThan(100);
  });

  it('speeds up with every lock, down to the contract floor', () => {
    expect(sweepMs(ricochet, 0)).toBe(ricochet.base_sweep_ms);
    expect(sweepMs(ricochet, 1)).toBe(ricochet.base_sweep_ms - ricochet.sweep_gain_ms);
    expect(sweepMs(ricochet, 1000)).toBe(ricochet.min_sweep_ms);
  });

  it('refuses a press while the arm is re-arming', () => {
    const state = createTrial(config, 1);
    const locked = pressTrial(withOffset(state, 0));
    expect(locked.log).toHaveLength(1);
    expect(pressTrial(locked)).toBe(locked);
  });

  it('pays a perfect lock the contract base plus the streak bonus', () => {
    const state = lockAt(createTrial(config, 1), 0);
    expect(state.lastLock?.grade).toBe('perfect');
    expect(state.score).toBe(ricochet.points_per_perfect);
    expect(state.streak).toBe(1);
  });

  it('enters Combo at the contract streak and pays the multiplier', () => {
    expect(isCombo(ricochet, ricochet.combo_streak - 1)).toBe(false);
    expect(isCombo(ricochet, ricochet.combo_streak)).toBe(true);

    let state = createTrial(config, 3);
    // The streak a press is paid against is the one it extends, so the first Combo press
    // is the one after the contract streak has been reached.
    for (let index = 0; index <= ricochet.combo_streak; index += 1) {
      state = lockAt(state, 0);
    }
    expect(state.lastLock?.boosted).toBe(true);
    const expected =
      Math.floor((ricochet.points_per_perfect * ricochet.combo_mult_pct) / 100) +
      ricochet.streak_bonus_points * ricochet.combo_streak;
    expect(state.lastLock?.points).toBe(expected);
  });

  it('charges the miss penalty and resets the streak', () => {
    const hit = lockAt(createTrial(config, 5), 0);
    const missed = lockAt(hit, gradeWindows(ricochet).goodHalfWidth + 1);
    expect(missed.lastLock?.grade).toBe('miss');
    expect(missed.streak).toBe(0);
    expect(missed.score).toBe(hit.score - ricochet.combo_penalty_points);
  });

  it('never takes the score below zero', () => {
    const missed = lockAt(createTrial(config, 5), 90);
    expect(missed.score).toBe(0);
  });

  it('finishes when the clock runs out and ignores later presses', () => {
    let state = createTrial(config, 2);
    for (let index = 0; index < 400; index += 1) {
      state = stepTrial(state, 100);
    }
    expect(state.phase).toBe('finished');
    expect(timeLeftMs(state)).toBe(0);
    expect(pressTrial(state)).toBe(state);
  });

  it('replays identically from the same seed', () => {
    const play = (): RicochetTrialState => {
      let state = createTrial(config, 99);
      for (let index = 0; index < 40; index += 1) {
        state = pressTrial(stepTrial(state, 120));
      }
      return state;
    };
    expect(play()).toEqual(play());
  });

  it('summarises with the rank the contract cutoffs give', () => {
    const state = { ...lockAt(createTrial(config, 1), 0), score: config.cutoffs.S };
    expect(summariseTrial(state).rank).toBe('S');
    expect(summariseTrial({ ...state, score: config.cutoffs.A }).rank).toBe('A');
    expect(summariseTrial({ ...state, score: 0 }).rank).toBe('C');
  });
});

describe('renderer', () => {
  it('paints a frame without leaking the context state', () => {
    const target = recordingContext();
    const sprites = createGlowSprites((width, height) => recordingSpriteCanvas(width, height).canvas);
    drawTrial(target.ctx, lockAt(createTrial(config, 1), 0), sprites);

    expect(target.called('stroke')).toBeGreaterThan(0);
    expect(target.called('fill')).toBeGreaterThan(0);
    expect(target.saveCount()).toBe(target.restoreCount());
  });
});
