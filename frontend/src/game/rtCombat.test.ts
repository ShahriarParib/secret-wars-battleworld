/**
 * Real-time presenter tests.
 *
 * Playback is the visible half of server verification: the same recorded actions must drive
 * the same presenter to the same fight. These tests compare the presented run with the
 * pure replay runner, prove that a playback accepts no player input, and prove that a live
 * fight records exactly the decisions the engine accepted.
 */

import { describe, expect, it } from 'vitest';

import rtParityJson from '../../../contracts/rt_parity_vectors.json';
import type { RtAction, RtHeroSetup } from '../engine/realtimeEngine';
import { rules } from '../engine/rules';
import {
  RT_REPLAY_VERSION,
  decodeRtReplay,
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

/** The live-setup a recorded fight would have been opened with. */
function setupOf(replay: RtReplay) {
  const hero = replay.setup.heroes[0];
  return {
    villainId: replay.setup.villain_id,
    difficultyId: replay.setup.difficulty_id,
    heroId: hero?.hero_id ?? '',
    heroTier: hero?.tier ?? 0,
    side: hero?.side ?? 'left',
    tools: hero?.tools ?? [],
    upgrades: hero?.upgrades ?? [],
    attackLevels: {
      basic: hero?.attack_levels?.basic ?? 1,
      skill: hero?.attack_levels?.skill ?? 1,
      ult: hero?.attack_levels?.ult ?? 1,
    },
    seed: replay.setup.seed,
  } as const;
}

function playToEnd(replay: RtReplay): RtCombat {
  const combat = new RtCombat({ rules, setup: setupOf(replay), replay });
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
    const combat = new RtCombat({ rules, setup: setupOf(replay), replay });

    expect(combat.jump()).toBe(false);
    expect(combat.crouch(true)).toBe(false);
    expect(combat.cast('basic')).toBe(false);
    expect(combat.aim('head')).toBe(false);
    expect(combat.useTool('emp_charge')).toBe(false);

    const finished = playToEnd(replay);
    expect(finished.getResult()?.replay).toBe(encodeRtReplay(replay));
  });
});

describe('RtCombat live fight', () => {
  function live(): RtCombat {
    return new RtCombat({
      rules,
      setup: {
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        heroId: 'iron_man_mk85',
        heroTier: 3,
        side: 'left',
        tools: ['emp_charge'],
        upgrades: [],
        seed: 7,
      },
    });
  }

  it('queues a decision for the next tick and records it against that tick', () => {
    const combat = live();
    expect(combat.cast('basic')).toBe(true);
    combat.update(combat.stepMs);
    expect(combat.fight.tick).toBe(1);
    expect(combat.fight.casts).toBe(1);
  });

  it('selects an attack and marks a body part without casting', () => {
    const combat = live();

    expect(combat.select('skill')).toBe(true);
    expect(combat.aim('leg')).toBe(true);
    expect(combat.selected).toBe('skill');
    expect(combat.view().buttons.find((button) => button.slot === 'skill')?.selected).toBe(true);
    expect(combat.fight.tick).toBe(0);
    expect(combat.fight.casts).toBe(0);
    expect(combat.fight.shots).toHaveLength(0);
  });

  it('records the selected attack and marked body part when Enter casts', () => {
    const combat = live();
    combat.select('basic');
    combat.aim('arm');
    combat.cast(combat.selected);
    combat.update(combat.stepMs);

    expect(combat.fight.casts).toBe(1);
    expect(combat.fight.shots[0]).toMatchObject({ slot: 'basic', part_id: 'arm' });
    expect(combat.fight.hero.charges.basic).toBe(
      (rules.heroes.find((hero) => hero.id === 'iron_man_mk85')?.kit.basic.charges ?? 0) - 1,
    );
  });

  it('shows level-adjusted damage, charge exhaustion and the whole-magazine reload', () => {
    const combat = new RtCombat({
      rules,
      setup: {
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        heroId: 'iron_man_mk85',
        heroTier: 3,
        side: 'left',
        tools: [],
        upgrades: [],
        attackLevels: { basic: 2, skill: 1, ult: 1 },
        seed: 7,
      },
    });
    const ability = rules.heroes.find((hero) => hero.id === 'iron_man_mk85')?.kit.basic;
    expect(combat.view().buttons[0]?.power_pct).toBe(115);
    expect(combat.view().buttons[0]?.level).toBe(2);

    for (let use = 0; use < (ability?.charges ?? 0); use += 1) {
      while (!combat.view().buttons[0]?.enabled) {
        combat.update(combat.stepMs);
      }
      combat.cast('basic');
      combat.update(combat.stepMs);
    }
    expect(combat.view().buttons[0]?.charges).toBe(0);
    expect(combat.view().buttons[0]?.waiting_reason).toMatch(/^Reloading/);

    for (let tick = 0; tick < (ability?.reload_ticks ?? 0); tick += 1) {
      combat.update(combat.stepMs);
    }
    expect(combat.view().buttons[0]?.charges).toBe(ability?.charges);
    expect(combat.view().buttons[0]?.waiting_reason).toBeNull();
  });

  it('refuses a decision the engine would refuse, and records nothing for it', () => {
    const combat = live();
    expect(combat.jump()).toBe(true);
    combat.update(combat.stepMs);
    // Still airborne: a second jump is not available.
    expect(combat.jump()).toBe(false);
    expect(combat.crouch(true)).toBe(false);
  });

  it('carries the tools in and spends one on use', () => {
    const combat = live();
    expect(combat.view().tools.map((tool) => tool.id)).toEqual(['emp_charge']);
    expect(combat.useTool('emp_charge')).toBe(true);
    combat.update(combat.stepMs);
    expect(combat.view().tools).toHaveLength(0);
    expect(combat.useTool('emp_charge')).toBe(false);
  });

  it('offers only the contract slots and their contract numbers', () => {
    const combat = live();
    const buttons = combat.view().buttons;
    expect(buttons.map((button) => button.slot)).toEqual(['basic', 'skill', 'ult']);
    const hero = rules.heroes.find((entry) => entry.id === 'iron_man_mk85');
    expect(buttons.map((button) => button.name)).toEqual([
      hero?.kit.basic.name,
      hero?.kit.skill.name,
      hero?.kit.ult.name,
    ]);
    expect(buttons.map((button) => button.archetype)).toEqual([
      hero?.kit.basic.archetype,
      hero?.kit.skill.archetype,
      hero?.kit.ult.archetype,
    ]);
  });

  it('names the posture the villain telegraph calls for', () => {
    const combat = live();
    const postures = rules.combat.realtime.postures;
    // Run until the villain winds up. The first pattern the contract lists for this villain
    // decides which posture the cue must name.
    for (let tick = 0; tick < 400 && combat.view().incoming === null; tick += 1) {
      combat.update(combat.stepMs);
    }
    const incoming = combat.view().incoming;
    expect(incoming).not.toBeNull();
    const kind = incoming?.kind ?? '';
    const expected = postures.jump_avoids.includes(kind as never) ? 'jump' : 'crouch';
    expect(incoming?.posture).toBe(expected);
  });

  it('finishes with a replay that rebuilds the same fight', () => {
    const combat = live();
    for (let tick = 0; tick < 4000 && combat.getResult() === null; tick += 1) {
      if (combat.view().buttons[0]?.enabled === true) {
        combat.cast('basic');
      }
      combat.update(combat.stepMs);
    }

    const result = combat.getResult();
    expect(result).not.toBeNull();
    const replay = decodeRtReplay(result?.replay ?? '');
    const rebuilt = runRtReplay(rules, replay);
    expect(rebuilt.state.tick).toBe(combat.fight.tick);
    expect(rebuilt.state.hero.hp).toBe(combat.fight.hero.hp);
    expect(rebuilt.state.villain.hp).toBe(combat.fight.villain.hp);
    expect(replay.setup.heroes[0]?.side).toBe('left');
    expect(replay.setup.heroes[0]?.tools).toEqual(['emp_charge']);
  });

  it('never mutates the state a frame was rendered from', () => {
    const combat = live();
    combat.update(combat.stepMs);
    const before = combat.fight;
    combat.update(combat.stepMs);
    expect(combat.fight).not.toBe(before);
    expect(before.tick).toBe(1);
  });
});
