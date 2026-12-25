/**
 * Trial registry tests.
 *
 * The registry is what the screen and the map read, so these tests assert the contract
 * it offers: that every contract trial is playable, that each module resolves its own
 * tuning, and that a module answers the whole interface for a real run.
 */

import { describe, expect, it } from 'vitest';

import { rules } from '../../engine/rules';
import { recordingContext, recordingSpriteCanvas } from '../../test/recordingContext';
import { createGlowSprites } from '../vfx/vectorRigs';
import { TRIAL_MODULES, playableTrialIds, trialModule } from './index';

const sprites = createGlowSprites((width, height) => recordingSpriteCanvas(width, height).canvas);

describe('trial registry', () => {
  it('plays every trial the contract ships', () => {
    expect(playableTrialIds(rules.trials)).toEqual(rules.trials.map((trial) => trial.id));
    expect(Object.keys(TRIAL_MODULES).sort()).toEqual(rules.trials.map((trial) => trial.id).sort());
  });

  it('has no module for a trial the contract does not name', () => {
    expect(trialModule('not_a_trial')).toBeUndefined();
  });

  it('answers the whole interface for each trial', () => {
    for (const trial of rules.trials) {
      const module = trialModule(trial.id);
      expect(module, trial.id).toBeDefined();
      if (module === undefined) {
        continue;
      }

      expect(module.id).toBe(trial.id);
      expect(module.heading.length).toBeGreaterThan(0);
      expect(module.howToPlay.length).toBeGreaterThan(0);
      expect(module.actionLabel.length).toBeGreaterThan(0);

      const config = module.config(rules.trials, trial.id);
      const state = module.create(config, 4242);
      expect(module.timeLeftMs(state)).toBe(trial.ricochet?.duration_ms ?? 30_000);
      expect(module.finished(state)).toBe(false);
      expect(module.accepting(state)).toBe(true);
      expect(module.lastGrade(state)).toBeNull();
      expect(module.streak(state)).toBe(0);
      expect(module.gauge(state).max).toBeGreaterThan(0);

      const pressed = module.press(state);
      expect(module.lastGrade(pressed)).not.toBeNull();

      const target = recordingContext();
      module.draw(target.ctx, pressed, sprites);
      expect(target.called('stroke') + target.called('fill') + target.called('fillRect')).toBeGreaterThan(0);

      let running = state;
      for (let index = 0; index < 500; index += 1) {
        running = module.step(running, 100);
      }
      expect(module.finished(running)).toBe(true);
      expect(module.timeLeftMs(running)).toBe(0);

      const summary = module.summary(running);
      expect(['S', 'A', 'B', 'C']).toContain(summary.rank);
      expect(summary.score).toBeGreaterThanOrEqual(0);
    }
  });
});
