/**
 * Fixed-tick replay protocol for the four hero task games.
 *
 * The task games reuse the pure trial modules, but a server can only rebuild a run when
 * every press is attached to a fixed tick. This adapter owns that boundary: it advances a
 * trial by one contract tick, applies the presses recorded for that tick, and encodes only
 * the inputs. Scores, ranks and completion are always derived from the rebuilt run.
 */

import { TRIAL_RANKS } from './rules';
import type { GameRules } from './rules';
import { trialModule } from '../game/trials';
import type { AnyTrialModule } from '../game/trials';
import type { TrialSummary } from '../game/trials/trialCommon';

export const TRIAL_TASK_REPLAY_VERSION = 2;
export const TRIAL_TASK_REPLAY_PREFIX = 'swb-task-trial';

export interface TrialTaskReplay {
  readonly contract_version: string;
  readonly game_id: string;
  readonly task_id: string;
  readonly hero_id: string;
  readonly seed: number;
  readonly ticks: number;
  readonly presses: readonly number[];
}

export interface TrialTaskResult {
  readonly state: unknown;
  readonly summary: TrialSummary;
  readonly completed: boolean;
  readonly events: readonly ('pressed' | 'finished')[];
}

export interface TrialTaskRun {
  readonly module: AnyTrialModule;
  readonly config: unknown;
  readonly state: unknown;
  readonly tick: number;
  readonly presses: readonly number[];
}

export function createTrialTaskRun(rules: GameRules, gameId: string, seed: number): TrialTaskRun {
  const module = trialModule(gameId);
  if (module === undefined) {
    throw new Error(`no task game for ${gameId}`);
  }
  const config = module.config(rules.trials, gameId);
  return { module, config, state: module.create(config, seed), tick: 0, presses: [] };
}

/** Advance one fixed tick, then apply every press recorded at that tick in order. */
export function stepTrialTaskRun(
  rules: GameRules,
  run: TrialTaskRun,
  press: boolean,
): TrialTaskRun & { readonly result: TrialTaskResult } {
  const tickMs = 1000 / rules.game.tick_rate_hz;
  let state = run.module.step(run.state, tickMs);
  const events: ('pressed' | 'finished')[] = [];
  if (press) {
    state = run.module.press(state);
    events.push('pressed');
  }
  if (run.module.finished(state)) {
    events.push('finished');
  }
  const next = {
    module: run.module,
    config: run.config,
    state,
    tick: run.tick + 1,
    presses: press ? [...run.presses, run.tick] : run.presses,
  };
  return { ...next, result: summariseTrialTaskRun(rules, next) };
}

export function summariseTrialTaskRun(rules: GameRules, run: TrialTaskRun): TrialTaskResult {
  const summary = run.module.summary(run.state);
  const required = run.module.finished(run.state)
    ? TRIAL_RANKS.indexOf(summary.rank) <=
      TRIAL_RANKS.indexOf(rules.progression.task_games.completion_rank)
    : false;
  return {
    state: run.state,
    summary,
    completed: required,
    events: [],
  };
}

export function runTrialTaskGame(rules: GameRules, replay: TrialTaskReplay): TrialTaskResult {
  if (replay.contract_version !== rules.contract_version) {
    throw new Error('task replay was recorded against another contract');
  }
  const presses = new Set(replay.presses);
  let run = createTrialTaskRun(rules, replay.game_id, replay.seed);
  for (let tick = 0; tick < replay.ticks && !run.module.finished(run.state); tick += 1) {
    run = stepTrialTaskRun(rules, run, presses.has(tick));
  }
  return summariseTrialTaskRun(rules, run);
}

export function encodeTrialTaskReplay(replay: TrialTaskReplay): string {
  return [
    `${TRIAL_TASK_REPLAY_PREFIX}/${String(TRIAL_TASK_REPLAY_VERSION)}`,
    replay.contract_version,
    replay.game_id,
    replay.task_id,
    replay.hero_id,
    String(replay.seed),
    String(replay.ticks),
    replay.presses.join(','),
  ].join('|');
}

export function decodeTrialTaskReplay(text: string): TrialTaskReplay {
  const parts = text.split('|');
  const header = `${TRIAL_TASK_REPLAY_PREFIX}/${String(TRIAL_TASK_REPLAY_VERSION)}`;
  if (parts.length !== 8 || parts[0] !== header) {
    throw new Error('bad task replay header');
  }
  const [, contractVersion, gameId, taskId, heroId, seedText, ticksText, pressesText] = parts;
  const seed = Number(seedText);
  const ticks = Number(ticksText);
  if (
    contractVersion === undefined ||
    gameId === undefined ||
    taskId === undefined ||
    heroId === undefined ||
    pressesText === undefined ||
    !Number.isInteger(seed) ||
    !Number.isInteger(ticks) ||
    ticks < 0
  ) {
    throw new Error('bad task replay clock');
  }
  let previous = -1;
  const presses = pressesText.length === 0
    ? []
    : pressesText.split(',').map((entry) => {
        if (!/^\d+$/.test(entry)) {
          throw new Error(`bad task press ${entry}`);
        }
        const press = Number(entry);
        if (press <= previous || press >= ticks) {
          throw new Error(`bad task press ${entry}`);
        }
        previous = press;
        return press;
      });
  return {
    contract_version: contractVersion,
    game_id: gameId,
    task_id: taskId,
    hero_id: heroId,
    seed,
    ticks,
    presses,
  };
}
