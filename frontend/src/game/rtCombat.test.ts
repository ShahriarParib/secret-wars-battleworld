/**
 * Real-time presenter playback tests.
 *
 * Playback is the visible half of server verification: the same recorded actions must drive
 * the same presenter to the same fight. These tests compare the presented run with the
 * pure replay runner and prove that a playback accepts no player input.
 */

import { describe, expect, it } from 'vitest';

import rtParityJson from '../../../contracts/rt_parity_vectors.json';
import type { RtAction, RtHeroSetup } from '../engine/realtimeEngine';
import { rules } from '../engine/rules';
import {
  RT_REPLAY_VERSION,
  encodeRtReplay,
  runRtReplay,
  type RtReplay,
} from '../engine/rtReplay';
import { RtCombat } from './rtCombat';

interface Vector {
  readonly id: string;
  readonly setup: {
    readonly villain_id: string;
    readonly difficulty_id: string;
    readonly seed: number;
    readonly heroes: readonly RtHeroSetup[];
  };
  readonly ticks: number;
  readonly actions: readonly { readonly tick: number; readonly action: RtAction }[];
}

const vectors = (rtParityJson as unknown as { readonly vectors: readonly Vector[] }).vectors;

function firstVector(): Vector {
  const source = vectors[0];
  if (source === undefined) {
    throw new Error('the contract ships no real-time parity vector');
  }
  return source;
}

function replayOf(source: Vector): RtReplay {
  return {
    version: RT_REPLAY_VERSION,
    setup: { contract_version: rules.contract_version, ...source.setup },
    ticks: source.ticks,
    actions: source.actions,
  };
}

function playToEnd(replay: RtReplay): RtCombat {
  const combat = new RtCombat({
    rules,
    setup: {
      villainId: replay.setup.villain_id,
      difficultyId: replay.setup.difficulty_id,
      heroId: replay.setup.heroes[0]?.hero_id ?? '',
      heroTier: replay.setup.heroes[0]?.tier ?? 0,
      seed: replay.setup.seed,
    },
    replay,
  });
  const stepMs = combat.stepMs;
  for (let tick = 0; tick < replay.ticks && combat.getResult() === null; tick += 1) {
    combat.update(stepMs);
  }
  return combat;
}

describe('RtCombat replay playback', () => {
  it('re-derives the same fight as the pure replay runner', () => {
    const replay = replayOf(firstVector());
    const combat = playToEnd(replay);

    expect(combat.getResult()).not.toBeNull();
    expect(combat.fight).toEqual(runRtReplay(rules, replay).state);
  });

  it('keeps the recorded replay and rejects every player decision', () => {
    const replay = replayOf(firstVector());
    const combat = new RtCombat({
      rules,
      setup: {
        villainId: replay.setup.villain_id,
        difficultyId: replay.setup.difficulty_id,
        heroId: replay.setup.heroes[0]?.hero_id ?? '',
        heroTier: replay.setup.heroes[0]?.tier ?? 0,
        seed: replay.setup.seed,
      },
      replay,
    });

    expect(combat.setMove(1, 0)).toBe(false);
    expect(combat.dash(1, 0)).toBe(false);
    expect(combat.guard()).toBe(false);
    expect(combat.cast('basic')).toBe(false);
    expect(combat.aim('head')).toBe(false);

    const finished = playToEnd(replay);
    expect(finished.getResult()?.replay).toBe(encodeRtReplay(replay));
  });
});
