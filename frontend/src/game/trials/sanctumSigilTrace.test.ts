/**
 * Sanctum Sigil Trace tests.
 *
 * The mini-game is pure, so every assertion is about the simulation's rules: grading by the
 * angular distance between the lit node and the needle, the trace advance, the wrong-seal
 * cost, completion, and determinism from a seed.
 */

import { describe, expect, it } from 'vitest';

import { rules } from '../../engine/rules';
import { recordingContext, recordingSpriteCanvas } from '../../test/recordingContext';
import { createGlowSprites } from '../vfx/vectorRigs';
import {
  angleDelta,
  createTrial,
  drawTrial,
  gradeOffset,
  gradeWindows,
  nodeAngle,
  pressTrial,
  sigilTrialConfig,
  spinDegPerSecond,
  stepTrial,
  summariseTrial,
  timeLeftMs,
} from './sanctumSigilTrace';
import type { SigilTrialState } from './sanctumSigilTrace';

const config = sigilTrialConfig(rules.trials, 'sanctum_sigil_trace');
const sigil = config.sigil;

/**
 * A running state with the mandala turned so the lit node sits `offset` degrees from the
 * needle. The needle is fixed at 0, so the rotation is whatever puts that node there.
 */
function withOffset(state: SigilTrialState, offset: number): SigilTrialState {
  const base = (360 / sigil.nodes) * state.litNode;
  return { ...state, rearmMs: 0, rotation: (((offset - base) % 360) + 360) % 360 };
}

function sealAt(state: SigilTrialState, offset: number): SigilTrialState {
  return pressTrial(withOffset(state, offset));
}

describe('sigil trial config', () => {
  it('resolves the tuning the contract ships', () => {
    expect(config.trialId).toBe('sanctum_sigil_trace');
    expect(sigil.nodes).toBe(6);
    expect(sigil.duration_ms).toBe(30_000);
    expect(config.cutoffs.S).toBe(8000);
  });

  it('fails loudly for a trial that carries no sigil block', () => {
    expect(() => sigilTrialConfig(rules.trials, 'arc_calibration')).toThrow(/sigil/);
  });
});

describe('grading', () => {
  it('derives the window from the contract', () => {
    const windows = gradeWindows(sigil);
    expect(windows.goodHalfWidth).toBe(sigil.sweet_spot_deg / 2);
    expect(windows.perfectHalfWidth).toBe((windows.goodHalfWidth * sigil.perfect_fraction_pct) / 100);
  });

  it('grades by angular distance, across the wrap', () => {
    const windows = gradeWindows(sigil);
    expect(gradeOffset(0, windows)).toBe('perfect');
    expect(gradeOffset(windows.goodHalfWidth, windows)).toBe('good');
    expect(gradeOffset(windows.goodHalfWidth + 1, windows)).toBe('miss');
    expect(angleDelta(350, 10)).toBe(20);
    expect(angleDelta(10, 350)).toBe(-20);
  });

  it('places each node an even step round the mandala', () => {
    expect(nodeAngle(sigil, 0, 0)).toBe(0);
    expect(nodeAngle(sigil, 1, 0)).toBe(360 / sigil.nodes);
    expect(nodeAngle(sigil, 0, 350)).toBe(350);
    expect(nodeAngle(sigil, 1, 350)).toBe((350 + 360 / sigil.nodes) % 360);
  });
});

describe('simulation', () => {
  it('spins faster with every seal, up to the contract cap', () => {
    expect(spinDegPerSecond(sigil, 0, 0)).toBe(sigil.base_spin_deg_per_s);
    expect(spinDegPerSecond(sigil, 1, 0)).toBe(sigil.base_spin_deg_per_s + sigil.spin_gain_deg_per_s);
    expect(spinDegPerSecond(sigil, 10_000, 10_000)).toBe(sigil.max_spin_deg_per_s);
  });

  it('refuses a seal while the hand is re-arming', () => {
    const sealed = sealAt(createTrial(config, 1), 0);
    expect(sealed.log).toHaveLength(1);
    expect(pressTrial(sealed)).toBe(sealed);
  });

  it('advances the lit node by one and banks trace on a hit', () => {
    const state = sealAt(createTrial(config, 1), 0);
    expect(state.lastLock?.grade).toBe('perfect');
    expect(state.litNode).toBe(1);
    expect(state.trace).toBeCloseTo(100 / sigil.nodes, 6);
    expect(state.score).toBe(sigil.points_per_perfect);
  });

  it('completes the sigil after every node and pays the bonus once', () => {
    let state = createTrial(config, 2);
    for (let index = 0; index < sigil.nodes; index += 1) {
      state = sealAt(state, 0);
    }
    expect(state.completions).toBe(1);
    expect(state.trace).toBe(0);
    expect(state.lastLock?.boosted).toBe(true);
    expect(state.score).toBeGreaterThanOrEqual(sigil.completion_bonus_points);
  });

  it('costs the wrong-seal share and breaks the streak', () => {
    let state = createTrial(config, 3);
    state = sealAt(state, 0);
    state = sealAt(state, 0);
    const before = state;
    const wrong = sealAt(state, gradeWindows(sigil).goodHalfWidth + 5);
    expect(wrong.lastLock?.grade).toBe('miss');
    expect(wrong.streak).toBe(0);
    expect(wrong.litNode).toBe(before.litNode);
    expect(wrong.trace).toBe(Math.max(0, before.trace - sigil.wrong_seal_pct));
  });

  it('finishes when the clock runs out', () => {
    let state = createTrial(config, 4);
    for (let index = 0; index < 400; index += 1) {
      state = stepTrial(state, 100);
    }
    expect(state.phase).toBe('finished');
    expect(timeLeftMs(state)).toBe(0);
    expect(pressTrial(state)).toBe(state);
  });

  it('replays identically from the same seed', () => {
    const play = (): SigilTrialState => {
      let state = createTrial(config, 21);
      for (let index = 0; index < 30; index += 1) {
        state = pressTrial(stepTrial(state, 80));
      }
      return state;
    };
    expect(play()).toEqual(play());
  });

  it('summarises with the rank the contract cutoffs give', () => {
    const state = { ...createTrial(config, 1), score: config.cutoffs.A };
    expect(summariseTrial(state).rank).toBe('A');
    expect(summariseTrial({ ...state, score: 0 }).rank).toBe('C');
  });
});

describe('renderer', () => {
  it('paints a frame without leaking the context state', () => {
    const target = recordingContext();
    const sprites = createGlowSprites((width, height) => recordingSpriteCanvas(width, height).canvas);
    drawTrial(target.ctx, sealAt(createTrial(config, 1), 0), sprites);

    expect(target.called('stroke')).toBeGreaterThan(0);
    expect(target.saveCount()).toBe(target.restoreCount());
  });
});
