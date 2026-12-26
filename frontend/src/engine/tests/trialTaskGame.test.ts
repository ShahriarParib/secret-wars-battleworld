/**
 * The verified trial task-game adapter is the cross-language replay boundary.
 *
 * These checks pin the parts the Python mirror depends on: fixed-tick advancement, press
 * tick recording, wire-format validation and rank-based completion.
 */

import { describe, expect, it } from 'vitest';
import { rules } from '../rules';
import {
  createTrialTaskRun,
  decodeTrialTaskReplay,
  encodeTrialTaskReplay,
  runTrialTaskGame,
  stepTrialTaskRun,
  type TrialTaskReplay,
} from '../trialTaskGame';

const GAME_IDS = [
  'arc_calibration',
  'vibranium_ricochet',
  'bifrost_forge_surge',
  'sanctum_sigil_trace',
] as const;

function replay(gameId: string, presses: readonly number[]): TrialTaskReplay {
  return {
    contract_version: rules.contract_version,
    game_id: gameId,
    task_id: 'first_blood',
    hero_id: 'iron_man_mk85',
    seed: 7,
    ticks: 3600,
    presses,
  };
}

function winningPresses(gameId: string): number[] {
  let run = createTrialTaskRun(rules, gameId, 7);
  const presses: number[] = [];
  for (let tick = 0; tick < 3600 && !run.module.finished(run.state); tick += 1) {
    const stepped = stepTrialTaskRun(rules, run, true);
    if (stepped.module.summary(stepped.state).score > run.module.summary(run.state).score) {
      presses.push(tick);
      run = stepped;
    } else {
      run = stepTrialTaskRun(rules, run, false);
    }
  }
  return presses;
}

describe.each(GAME_IDS)('%s task replay', (gameId) => {
  it('rebuilds the same finished result from its seed and presses', () => {
    const presses = winningPresses(gameId);

    const first = runTrialTaskGame(rules, replay(gameId, presses));
    const second = runTrialTaskGame(rules, replay(gameId, presses));

    expect(first).toEqual(second);
    expect(first.completed).toBe(true);
    expect(['S', 'A', 'B']).toContain(first.summary.rank);
  });

  it('does not complete an idle run', () => {
    const result = runTrialTaskGame(rules, replay(gameId, []));

    expect(result.summary.score).toBe(0);
    expect(result.summary.rank).toBe('C');
    expect(result.completed).toBe(false);
  });

  it('round-trips through its wire format', () => {
    const value = replay(gameId, [3, 8, 21]);

    expect(decodeTrialTaskReplay(encodeTrialTaskReplay(value))).toEqual(value);
  });
});

describe('task replay validation', () => {
  it.each([
    'swb-task-trial/1|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|10|0',
    'swb-task-trial/2|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|10|left',
    'swb-task-trial/2|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|10|3,2',
    'swb-task-trial/2|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|10|3,10',
    'swb-task-trial/2|1.4.0|arc_calibration|first_blood|iron_man_mk85|7|-1|',
  ])('rejects malformed replay %s', (text) => {
    expect(() => decodeTrialTaskReplay(text)).toThrow();
  });

  it('rejects a replay recorded against another contract', () => {
    expect(() =>
      runTrialTaskGame(rules, { ...replay('arc_calibration', []), contract_version: '1.3.0' }),
    ).toThrow('another contract');
  });
});
