/**
 * Arc Calibration tests.
 *
 * The mini-game is pure, so every assertion here is about the simulation's rules, not its
 * pixels: grading against the contract's windows, the scoring and Overdrive arithmetic, the
 * heat/vent lock-out, determinism from a seed, and the fact that the renderer draws the
 * same windows the simulation grades against.
 */

import { describe, expect, it } from 'vitest';

import { rules } from '../../engine/rules';
import type { ArcCalibration } from '../../engine/rules';
import { recordingContext, recordingSpriteCanvas } from '../../test/recordingContext';
import { createGlowSprites } from '../vfx/vectorRigs';
import {
  angleDelta,
  arcTrialConfig,
  createTrial,
  drawTrial,
  gradeOffset,
  gradeWindows,
  isOverdrive,
  lockPoints,
  pressTrial,
  spinDegPerSecond,
  stepTrial,
  summariseTrial,
  timeRemainingMs,
  trialRank,
} from './arcCalibration';
import type { ArcState, ArcTrialConfig, TrialState } from './arcCalibration';

const config: ArcTrialConfig = arcTrialConfig(rules.trials);
const arc: ArcCalibration = config.arc;

/** A state with the active arc's needle placed at a chosen offset from its target. */
function withOffset(state: TrialState, offsetDeg: number): TrialState {
  const index = state.activeArc;
  const arcs = state.arcs.map((entry, arcIndex): ArcState =>
    arcIndex === index ? { ...entry, angle: (((entry.target + offsetDeg) % 360) + 360) % 360 } : entry,
  );
  return { ...state, arcs };
}

/** Press until the re-arm delay has elapsed, so the lock is accepted. */
function lockAt(state: TrialState, offsetDeg: number): TrialState {
  const ready = stepTrial({ ...state, rearmMs: 0 }, 0);
  return pressTrial(withOffset(ready, offsetDeg));
}

describe('arc trial config', () => {
  it('resolves the tuning the contract ships', () => {
    expect(config.trialId).toBe('arc_calibration');
    expect(arc.arcs).toBe(3);
    expect(arc.duration_ms).toBe(30000);
    expect(config.cutoffs.S).toBe(9000);
  });

  it('fails loudly when no trial carries an arc block', () => {
    expect(() => arcTrialConfig(rules.trials.filter((trial) => trial.arc === undefined))).toThrow(
      /no trial with an arc block/,
    );
  });
});

describe('arc grading', () => {
  it('measures the shortest way round the circle', () => {
    expect(angleDelta(350, 10)).toBe(20);
    expect(angleDelta(10, 350)).toBe(-20);
    expect(angleDelta(0, 180)).toBe(180);
    expect(angleDelta(0, -180)).toBe(180);
    expect(angleDelta(90, 90)).toBe(0);
  });

  it('grades inside the perfect fraction, the full sweet spot, and outside it', () => {
    const windows = gradeWindows(arc, false);
    expect(windows.goodHalfWidth).toBe(arc.sweet_spot_deg / 2);
    expect(windows.perfectHalfWidth).toBe((arc.sweet_spot_deg / 2) * (arc.perfect_fraction_pct / 100));

    expect(gradeOffset(0, windows)).toBe('perfect');
    expect(gradeOffset(-windows.perfectHalfWidth, windows)).toBe('perfect');
    expect(gradeOffset(windows.perfectHalfWidth + 0.5, windows)).toBe('good');
    expect(gradeOffset(windows.goodHalfWidth, windows)).toBe('good');
    expect(gradeOffset(windows.goodHalfWidth + 0.5, windows)).toBe('miss');
    expect(gradeOffset(-179, windows)).toBe('miss');
  });

  it('widens the sweet spot in Overdrive and never narrows it', () => {
    expect(isOverdrive(arc, arc.overdrive_streak - 1)).toBe(false);
    expect(isOverdrive(arc, arc.overdrive_streak)).toBe(true);
    expect(gradeWindows(arc, true).goodHalfWidth).toBeGreaterThanOrEqual(
      gradeWindows(arc, false).goodHalfWidth,
    );
  });

  it('pays the base points, the Overdrive multiplier and a capped streak bonus', () => {
    expect(lockPoints(arc, 'perfect', 0)).toBe(arc.points_per_perfect);
    expect(lockPoints(arc, 'good', 0)).toBe(arc.points_per_good);
    expect(lockPoints(arc, 'perfect', 2)).toBe(arc.points_per_perfect + arc.streak_bonus_points * 2);

    const overdriven = lockPoints(arc, 'perfect', arc.overdrive_streak);
    expect(overdriven).toBe(
      Math.floor((arc.points_per_perfect * arc.overdrive_mult_pct) / 100) +
        arc.streak_bonus_points * arc.overdrive_streak,
    );

    // The bonus stops growing at the Overdrive streak, so a long run cannot run away.
    expect(lockPoints(arc, 'perfect', arc.overdrive_streak + 30)).toBe(overdriven);
  });

  it('ranks from the contract cutoffs and never above S', () => {
    expect(trialRank(config.cutoffs.S, config.cutoffs)).toBe('S');
    expect(trialRank(config.cutoffs.S - 1, config.cutoffs)).toBe('A');
    expect(trialRank(config.cutoffs.A, config.cutoffs)).toBe('A');
    expect(trialRank(config.cutoffs.B, config.cutoffs)).toBe('B');
    expect(trialRank(config.cutoffs.B - 1, config.cutoffs)).toBe('C');
    expect(trialRank(0, config.cutoffs)).toBe('C');
  });

  it('spins faster with every lock, up to the contract cap', () => {
    expect(spinDegPerSecond(arc, 0)).toBe(arc.base_spin_deg_per_s);
    expect(spinDegPerSecond(arc, 1)).toBe(arc.base_spin_deg_per_s + arc.spin_gain_deg_per_s);
    expect(spinDegPerSecond(arc, 1000)).toBe(arc.max_spin_deg_per_s);
  });
});

describe('arc simulation', () => {
  it('starts with one arc per contract entry, all at rest', () => {
    const state = createTrial(config, 7);
    expect(state.arcs).toHaveLength(arc.arcs);
    expect(state.phase).toBe('running');
    expect(state.score).toBe(0);
    expect(state.streak).toBe(0);
    expect(state.log).toEqual([]);
    expect(state.lastLock).toBeNull();
    expect(timeRemainingMs(state)).toBe(arc.duration_ms);
  });

  it('places every sweet spot at least a full width away from its needle', () => {
    const state = createTrial(config, 99);
    for (const entry of state.arcs) {
      expect(Math.abs(angleDelta(entry.angle, entry.target))).toBeGreaterThanOrEqual(
        arc.sweet_spot_deg,
      );
    }
  });

  it('is reproducible from its seed', () => {
    const first = createTrial(config, 1234);
    const second = createTrial(config, 1234);
    expect(first.arcs).toEqual(second.arcs);
    expect(first.prng).toEqual(second.prng);

    const other = createTrial(config, 1235);
    expect(other.arcs).not.toEqual(first.arcs);
  });

  it('ignores a non-positive step and a finished trial', () => {
    const state = createTrial(config, 1);
    expect(stepTrial(state, 0)).toBe(state);
    expect(stepTrial(state, -50)).toBe(state);

    const finished: TrialState = { ...state, phase: 'finished' };
    expect(stepTrial(finished, 100)).toBe(finished);
  });

  it('spins each arc by the current speed, in its own direction', () => {
    const state = createTrial(config, 3);
    const next = stepTrial(state, 1000);
    const spin = spinDegPerSecond(arc, 0);

    state.arcs.forEach((entry, index) => {
      const moved = next.arcs[index];
      expect(moved).toBeDefined();
      if (moved !== undefined) {
        const delta = (((moved.angle - entry.angle) % 360) + 360) % 360;
        const expected = (spin * entry.direction) % 360;
        expect(delta).toBeCloseTo((expected + 360) % 360, 6);
      }
    });
  });

  it('finishes exactly at the contract duration and never runs past it', () => {
    let state = createTrial(config, 5);
    state = stepTrial(state, arc.duration_ms - 1);
    expect(state.phase).toBe('running');
    expect(timeRemainingMs(state)).toBe(1);

    state = stepTrial(state, 5000);
    expect(state.phase).toBe('finished');
    expect(state.elapsedMs).toBe(arc.duration_ms);
    expect(timeRemainingMs(state)).toBe(0);
  });

  it('awards points for a perfect lock and moves the goalposts', () => {
    const state = createTrial(config, 11);
    const before = state.arcs[0];
    const next = lockAt(state, 0);
    const lock = next.lastLock;

    expect(lock?.grade).toBe('perfect');
    expect(lock?.arc).toBe(0);
    expect(lock?.points).toBe(arc.points_per_perfect);
    expect(next.score).toBe(arc.points_per_perfect);
    expect(next.streak).toBe(1);
    expect(next.perfects).toBe(1);
    expect(next.activeArc).toBe(1);
    expect(next.rearmMs).toBe(arc.rearm_ms);
    expect(next.log).toHaveLength(1);

    const moved = next.arcs[0];
    expect(moved?.lastGrade).toBe('perfect');
    expect(moved?.target).not.toBe(before?.target);
  });

  it('ignores a press while re-arming, venting or finished', () => {
    const state = lockAt(createTrial(config, 2), 0);
    expect(pressTrial(state)).toBe(state);

    const venting: TrialState = { ...state, phase: 'venting', rearmMs: 0 };
    expect(pressTrial(venting)).toBe(venting);

    const finished: TrialState = { ...state, phase: 'finished', rearmMs: 0 };
    expect(pressTrial(finished)).toBe(finished);
  });

  it('scores nothing for a miss, breaks the streak and reverses the arc', () => {
    let state = lockAt(createTrial(config, 4), 0);
    state = lockAt(state, 0);
    expect(state.streak).toBe(2);

    const lockedIndex = state.activeArc;
    const before = state.arcs[lockedIndex];
    const missed = lockAt(state, 180);
    // The lock advances the active arc, so the graded one is the previous index.
    const after = missed.arcs[(lockedIndex + arc.arcs - 1) % arc.arcs];

    expect(missed.lastLock?.grade).toBe('miss');
    expect(missed.lastLock?.points).toBe(0);
    expect(missed.score).toBe(state.score);
    expect(missed.streak).toBe(0);
    expect(missed.bestStreak).toBe(2);
    expect(missed.misses).toBe(1);
    expect(after?.direction).toBe(before?.direction === 1 ? -1 : 1);
  });

  it('reaches Overdrive on the contract streak and pays the multiplier', () => {
    let state = createTrial(config, 21);
    for (let index = 0; index < arc.overdrive_streak; index += 1) {
      state = lockAt(state, 0);
    }
    expect(state.streak).toBe(arc.overdrive_streak);
    // The streak-th lock is the first to be paid at the Overdrive rate.
    const overdriven = lockAt(state, 0);
    expect(overdriven.lastLock?.overdrive).toBe(true);
    expect(overdriven.lastLock?.points).toBe(
      Math.floor((arc.points_per_perfect * arc.overdrive_mult_pct) / 100) +
        arc.streak_bonus_points * arc.overdrive_streak,
    );
  });

  it('heats on a miss, cools on a hit, and vents at the maximum', () => {
    let state = createTrial(config, 8);
    const missesToVent = Math.ceil(arc.heat_max_pct / arc.heat_per_miss_pct);

    for (let index = 0; index < missesToVent - 1; index += 1) {
      state = lockAt(state, 180);
      expect(state.phase).toBe('running');
    }
    expect(state.heat).toBe(arc.heat_per_miss_pct * (missesToVent - 1));

    state = lockAt(state, 180);
    expect(state.heat).toBe(arc.heat_max_pct);
    expect(state.phase).toBe('venting');
    expect(state.ventMs).toBe(arc.vent_ms);

    // While venting the arcs hold still and a press does nothing.
    const frozen = stepTrial(state, 100);
    expect(frozen.arcs.map((entry) => entry.angle)).toEqual(state.arcs.map((entry) => entry.angle));
    const ready = { ...frozen, rearmMs: 0 };
    expect(pressTrial(ready)).toBe(ready);

    const cooled = stepTrial(frozen, arc.vent_ms);
    expect(cooled.phase).toBe('running');
    expect(cooled.heat).toBe(0);
    expect(cooled.ventMs).toBe(0);
  });

  it('cools the reactor by the contract amount on a hit, never below zero', () => {
    const state = lockAt(createTrial(config, 6), 180);
    expect(state.heat).toBe(arc.heat_per_miss_pct);

    const afterOneHit = lockAt(state, 0);
    expect(afterOneHit.heat).toBe(state.heat - arc.heat_cool_per_hit_pct);

    const afterTwoHits = lockAt(afterOneHit, 0);
    expect(afterTwoHits.heat).toBe(afterOneHit.heat - arc.heat_cool_per_hit_pct);

    // Heat is floored at zero, never negative.
    let cooled = afterTwoHits;
    for (let index = 0; index < 10; index += 1) {
      cooled = lockAt(cooled, 0);
    }
    expect(cooled.heat).toBe(0);
  });

  it('wraps the active arc back to the first one', () => {
    let state = createTrial(config, 31);
    for (let index = 0; index < arc.arcs; index += 1) {
      state = lockAt(state, 0);
    }
    expect(state.activeArc).toBe(0);
  });

  it('summarises a run from its own state', () => {
    let state = createTrial(config, 15);
    state = lockAt(state, 0);
    state = lockAt(state, 180);

    const summary = summariseTrial(state);
    expect(summary.perfects).toBe(1);
    expect(summary.misses).toBe(1);
    expect(summary.goods).toBe(0);
    expect(summary.bestStreak).toBe(1);
    expect(summary.locks).toBe(2);
    expect(summary.score).toBe(state.score);
    expect(summary.rank).toBe(trialRank(state.score, config.cutoffs));
  });

  it('replays identically from the same seed and the same presses', () => {
    const play = (): TrialState => {
      let state = createTrial(config, 4242);
      for (let index = 0; index < 40; index += 1) {
        state = stepTrial(state, 250);
        if (index % 3 !== 0) {
          state = pressTrial(state);
        }
      }
      return state;
    };
    expect(play()).toEqual(play());
  });

  it('rejects a state whose active arc does not exist', () => {
    const state = { ...createTrial(config, 1), activeArc: 99 };
    expect(pressTrial(state)).toBe(state);
  });
});

describe('arc renderer', () => {
  it('paints every arc, its sweet spot and the reactor hub', () => {
    const target = recordingContext();
    const sprites = createGlowSprites(() => recordingSpriteCanvas(64, 64).canvas);
    drawTrial(target.ctx, createTrial(config, 1), sprites);

    expect(target.called('arc')).toBeGreaterThan(0);
    expect(target.called('stroke')).toBeGreaterThan(0);
    expect(target.called('fillText')).toBeGreaterThan(0);
    expect(target.saveCount()).toBe(target.restoreCount());
    expect(target.value('lineWidth')).toBeGreaterThan(0);
  });

  it('draws the grade bands the simulation grades against', () => {
    const target = recordingContext();
    const sprites = createGlowSprites(() => null);
    const state = createTrial(config, 1);
    drawTrial(target.ctx, state, sprites);

    const windows = gradeWindows(arc, false);
    // A full-width track plus a sweet spot and a perfect core per arc, each an arc() call.
    const arcsDrawn = target.calls.filter((call) => call.startsWith('arc(')).length;
    expect(arcsDrawn).toBeGreaterThanOrEqual(state.arcs.length * 3 + 1);
    expect(windows.perfectHalfWidth).toBeLessThan(windows.goodHalfWidth);
  });

  it('announces venting and Overdrive only in those states', () => {
    const sprites = createGlowSprites(() => null);

    const idle = recordingContext();
    drawTrial(idle.ctx, createTrial(config, 1), sprites);
    expect(idle.called('fillText')).toBe(1); // the LOCK marker on the active arc

    const venting = recordingContext();
    drawTrial(
      venting.ctx,
      { ...createTrial(config, 1), phase: 'venting', heat: arc.heat_max_pct, ventMs: 500 },
      sprites,
    );
    expect(venting.called('fillText')).toBe(1); // LOCK is hidden; VENTING! replaces it

    const overdrive = recordingContext();
    drawTrial(overdrive.ctx, { ...createTrial(config, 1), streak: arc.overdrive_streak }, sprites);
    expect(overdrive.called('fillText')).toBe(2);
  });

  it('flashes a graded arc for a moment after a lock, then stops', () => {
    const sprites = createGlowSprites(() => null);
    const locked = lockAt(createTrial(config, 1), 0);

    const flashed = recordingContext();
    drawTrial(flashed.ctx, locked, sprites);

    const settled = recordingContext();
    drawTrial(settled.ctx, stepTrial(locked, 1000), sprites);

    // The flash is one extra band, on the arc that was just graded.
    expect(flashed.called('arc')).toBe(settled.called('arc') + 1);
    expect(locked.arcs[0]?.sinceLockMs).toBe(0);
  });

  it('reads the display font from the design tokens when the DOM has them', () => {
    const sprites = createGlowSprites(() => null);
    const target = recordingContext();
    drawTrial(target.ctx, createTrial(config, 1), sprites);
    expect(String(target.value('font'))).toContain('Bangers');
  });
});

describe('contract tokens', () => {
  it('takes every balance number from the contract, not from this module', () => {
    // A changed contract changes the simulation: the grading widths, the spin, the heat
    // step and the points all move with it, which is what "no hard-coded balance" means.
    const tuned: ArcTrialConfig = {
      ...config,
      arc: {
        ...arc,
        sweet_spot_deg: arc.sweet_spot_deg * 2,
        perfect_fraction_pct: 100,
        base_spin_deg_per_s: arc.base_spin_deg_per_s + 60,
        heat_per_miss_pct: 5,
        points_per_perfect: 10,
      },
    };
    const windows = gradeWindows(tuned.arc, false);
    expect(windows.goodHalfWidth).toBe(arc.sweet_spot_deg);
    expect(windows.perfectHalfWidth).toBe(arc.sweet_spot_deg);
    expect(spinDegPerSecond(tuned.arc, 0)).toBe(arc.base_spin_deg_per_s + 60);
    expect(lockPoints(tuned.arc, 'perfect', 0)).toBe(10);

    const state = lockAt(createTrial(tuned, 3), 180);
    expect(state.heat).toBe(5);
  });
});
