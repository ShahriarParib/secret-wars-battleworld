/**
 * Live combat tests.
 *
 * The module is a presenter over the engine, so these tests pin two things: that the fixed
 * 60 Hz clock advances the fight the same way regardless of how the elapsed time is
 * chunked, and that every decision it records is one the replay can rebuild.
 *
 * No test reaches for a clock, a global or a random source.
 */

import { describe, expect, it } from 'vitest';

import { LIVE_HERO_X, LiveCombat, laneGroundY } from './liveCombat';
import type { LiveSetup } from './liveCombat';
import { rules } from '../engine/rules';
import { scoreFight } from '../engine/combatEngine';
import { decodeReplay, runReplay } from '../engine/replayRecorder';

const SETUP: LiveSetup = {
  villainId: 'ultron_prime',
  difficultyId: 'STANDARD',
  heroIds: ['iron_man_mk85', 'captain_america', 'thor_stormbreaker', 'doctor_strange'],
  heroTier: 3,
  seed: 7,
};

function live(overrides: Partial<LiveSetup> = {}): LiveCombat {
  return new LiveCombat({ rules, setup: { ...SETUP, ...overrides } });
}

/** Advance until the stage opens a phase, or the fight ends. */
function advanceUntil(
  combat: LiveCombat,
  predicate: (combat: LiveCombat) => boolean,
  limit = 6000,
): boolean {
  for (let tick = 0; tick < limit; tick += 1) {
    if (predicate(combat)) {
      return true;
    }
    if (combat.getResult() !== null) {
      return false;
    }
    combat.update(combat.stepMs);
  }
  return false;
}

/** Play a whole fight by always casting whatever is ready. */
function playOut(combat: LiveCombat, limit = 20000): void {
  for (let tick = 0; tick < limit && combat.getResult() === null; tick += 1) {
    const view = combat.view();
    if (view.phase === 'hero_ready') {
      combat.cast('basic');
    }
    combat.update(combat.stepMs);
  }
}

describe('fixed timestep', () => {
  it('advances in whole ticks of the contract rate', () => {
    const combat = live();
    expect(combat.stepMs).toBeCloseTo(1000 / rules.game.tick_rate_hz, 10);

    combat.update(combat.stepMs * 5);
    expect(combat.tick).toBe(5);
  });

  it('carries the remainder instead of dropping it', () => {
    const combat = live();
    // Half a tick, twice: the second half completes one tick.
    combat.update(combat.stepMs / 2);
    expect(combat.tick).toBe(0);
    combat.update(combat.stepMs / 2);
    expect(combat.tick).toBe(1);
  });

  it('produces the same fight however the elapsed time is chunked', () => {
    const coarse = live();
    const fine = live();

    // Both run for the same total time with no player input, one in big frames and one in
    // single ticks. Frame size must not change the fight; only the tick count may.
    for (let frame = 0; frame < 60 && coarse.getResult() === null; frame += 1) {
      coarse.update(coarse.stepMs * 3);
    }
    for (let tick = 0; tick < 180 && fine.getResult() === null; tick += 1) {
      fine.update(fine.stepMs);
    }

    expect(coarse.tick).toBe(fine.tick);
    expect(coarse.fight).toEqual(fine.fight);
  });
});

describe('turns arrive in real time', () => {
  it('opens a hero turn without the player asking', () => {
    const combat = live();
    expect(advanceUntil(combat, (c) => c.view().phase === 'hero_ready')).toBe(true);
  });

  it('fires the basic attack when the player does nothing', () => {
    const combat = live();
    const before = combat.fight.turn;

    advanceUntil(combat, (c) => c.fight.turn > before, 4000);

    expect(combat.fight.turn).toBeGreaterThan(before);
  });

  it('lets the hero act the instant the turn opens', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');

    expect(combat.cast('basic')).toBe(true);
  });

  it('refuses a cast when the turn belongs to the villain', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'telegraph');

    expect(combat.cast('basic')).toBe(false);
  });

  it('keeps the recorded actor the one the queue picked', () => {
    const combat = live();
    playOut(combat);
    const result = combat.getResult();
    expect(result).not.toBeNull();

    // The server rebuilds the fight from the replay alone; if a cast had bypassed the
    // queue this would throw instead of reproducing the result.
    const rerun = runReplay(rules, decodeReplay(result?.replay ?? ''));
    expect(rerun.state).toEqual(combat.fight);
  });
});

describe('aiming', () => {
  it('offers every contract body part, with none selected to begin with', () => {
    const combat = live();
    const view = combat.view();

    expect(view.parts.map((part) => part.id)).toEqual(
      rules.combat.body_parts.parts.map((part) => part.id),
    );
    expect(view.parts.some((part) => part.selected)).toBe(false);
  });

  it('selects and clears an aim without consuming a turn', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');
    const turn = combat.fight.turn;

    expect(combat.aim('head')).toBe(true);
    expect(combat.view().parts.find((part) => part.id === 'head')?.selected).toBe(true);
    expect(combat.fight.turn).toBe(turn);

    expect(combat.aim(null)).toBe(true);
    expect(combat.view().parts.some((part) => part.selected)).toBe(false);
  });

  it('refuses an aim at a part the contract does not list', () => {
    const combat = live();
    expect(combat.aim('tail')).toBe(false);
    expect(combat.view().parts.some((part) => part.selected)).toBe(false);
  });

  it('records the aim on the ability action, so the server rebuilds the same fight', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');
    combat.aim('head');
    expect(combat.cast('basic')).toBe(true);

    playOut(combat);
    const result = combat.getResult();
    const actions = decodeReplay(result?.replay ?? '').actions;
    expect(actions.some((action) => action.kind === 'ability' && action.part === 'head')).toBe(true);

    const rerun = runReplay(rules, decodeReplay(result?.replay ?? ''));
    expect(rerun.state).toEqual(combat.fight);
  });

  it('deals more damage aimed at the head than unaimed, from the same seed', () => {
    const plain = live();
    advanceUntil(plain, (c) => c.view().phase === 'hero_ready');
    const before = plain.fight.villain.hp;
    plain.cast('basic');
    const plainLoss = before - plain.fight.villain.hp;

    const aimed = live();
    advanceUntil(aimed, (c) => c.view().phase === 'hero_ready');
    aimed.aim('head');
    const aimedBefore = aimed.fight.villain.hp;
    aimed.cast('basic');
    const aimedLoss = aimedBefore - aimed.fight.villain.hp;

    expect(plainLoss).toBeGreaterThan(0);
    expect(aimedLoss).toBeGreaterThan(plainLoss);
  });
});

describe('lanes', () => {
  it('starts every hero unplaced, then places them on first use', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');

    expect(combat.view().heroes[0]?.lane).toBe(1);
    expect(combat.dodge(-1)).toBe(true);
    expect(combat.view().heroes[0]?.lane).toBe(0);
  });

  it('refuses a lane outside the contract', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');

    expect(combat.setLane(-1)).toBe(false);
    expect(combat.setLane(rules.combat.defense.lanes)).toBe(false);
    expect(combat.setLane(1.5)).toBe(false);
  });

  it('records a lane change as a replay action', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');
    combat.setLane(2);

    expect(combat.view().heroes[0]?.lane).toBe(2);
    playOut(combat);
    const result = combat.getResult();
    const actions = decodeReplay(result?.replay ?? '').actions;

    expect(actions.some((action) => action.kind === 'lane' && action.lane === 2)).toBe(true);
  });

  it('telegraphs the lane the engine will strike', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'telegraph');

    const view = combat.view();
    expect(view.telegraph.active).toBe(true);
    expect(view.telegraph.lane).toBeGreaterThanOrEqual(0);
    expect(view.telegraph.lane).toBeLessThan(view.lanes);
  });

  it('dodges a strike by standing in another lane', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'telegraph');
    const lane = combat.view().telegraph.lane;
    for (let index = 0; index < combat.view().heroes.length; index += 1) {
      // Park the whole party in a lane the strike will not touch.
      combat.swap(index);
      combat.setLane((lane + 1) % rules.combat.defense.lanes);
    }

    const before = combat.fight.heroes.reduce((total, hero) => total + hero.hp, 0);
    advanceUntil(combat, (c) => c.view().phase !== 'telegraph');
    const after = combat.fight.heroes.reduce((total, hero) => total + hero.hp, 0);

    expect(after).toBe(before);
  });

  it('spaces the lanes evenly down the stage', () => {
    expect(laneGroundY(0, 3)).toBeLessThan(laneGroundY(1, 3));
    expect(laneGroundY(1, 3)).toBeLessThan(laneGroundY(2, 3));
    expect(LIVE_HERO_X).toBeGreaterThan(0);
  });
});

describe('guard and reflect', () => {
  it('records a guard and clears it with the villain turn', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'telegraph');
    const lane = combat.view().telegraph.lane;
    for (let index = 0; index < combat.view().heroes.length; index += 1) {
      combat.swap(index);
      combat.setLane(lane);
      combat.guard();
    }

    expect(combat.view().heroes.some((hero) => hero.guarding)).toBe(true);
    // The guard comes down when the villain turn it covered ends, which is the strike
    // phase that follows the warning.
    advanceUntil(combat, (c) => c.view().phase === 'strike');
    expect(combat.view().heroes.some((hero) => hero.guarding)).toBe(false);
  });

  it('refuses a guard once the fight has ended', () => {
    const combat = live();
    playOut(combat);

    expect(combat.guard()).toBe(false);
  });
});

describe('hot-swap and team-up', () => {
  it('swaps without consuming a turn', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');
    const turn = combat.fight.turn;

    expect(combat.swap(2)).toBe(true);
    expect(combat.fight.turn).toBe(turn);
    expect(combat.view().activeHeroIndex).toBe(2);
  });

  it('refuses a swap while the previous one is on cooldown', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');
    combat.swap(1);

    expect(combat.swap(2)).toBe(false);
  });

  it('cycles to the next living hero', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');

    expect(combat.swapNext()).toBe(true);
    expect(combat.view().activeHeroIndex).toBe(1);
  });

  it('refuses a team-up while the gauge is empty', () => {
    const combat = live();
    advanceUntil(combat, (c) => c.view().phase === 'hero_ready');

    expect(combat.view().teamUpReady).toBe(false);
    expect(combat.teamUp()).toBe(false);
  });
});

describe('the recorded run', () => {
  it('reports a result whose replay rebuilds the same fight', () => {
    const combat = live();
    playOut(combat);

    const result = combat.getResult();
    expect(result).not.toBeNull();
    expect(result?.durationMs).toBeGreaterThan(0);

    const rerun = runReplay(rules, decodeReplay(result?.replay ?? ''));
    expect(rerun.state).toEqual(combat.fight);
    expect(rerun.state.turn).toBe(result?.turns);
  });

  it('stops ticking once the fight is over', () => {
    const combat = live();
    playOut(combat);
    const result = combat.getResult();

    combat.update(combat.stepMs * 100);

    expect(combat.getResult()).toEqual(result);
  });
});

describe("Doom's phase transitions", () => {
  const DOOM: Partial<LiveSetup> = {
    villainId: 'god_emperor_doom',
  };

  /** Cast the strongest slot the active hero can currently pay for. */
  function playOutWithBestSlot(combat: LiveCombat, limit = 40000): void {
    for (let tick = 0; tick < limit && combat.getResult() === null; tick += 1) {
      const view = combat.view();
      if (view.phase === 'hero_ready') {
        const slot = [...view.buttons].reverse().find((button) => button.enabled)?.slot;
        if (slot !== undefined) {
          combat.cast(slot);
        }
      }
      combat.update(combat.stepMs);
    }
  }

  it('records a phase_complete for every transition, so the replay can win the raid', () => {
    const combat = live(DOOM);
    playOutWithBestSlot(combat);
    const result = combat.getResult();

    expect(result?.status).toBe('won');
    const phases = rules.villains.find((villain) => !villain.baron)?.phases.length ?? 1;
    const transitions = decodeReplay(result?.replay ?? '').actions.filter(
      (action) => action.kind === 'phase_complete',
    );
    expect(transitions).toHaveLength(phases - 1);
  });

  it('holds each transition for the contract duration and consumes no turn', () => {
    const combat = live(DOOM);
    const transitionMs = rules.gates.doom_phase_transition.transition_ms;

    expect(advanceUntil(combat, (c) => c.view().phase === 'phase_transition', 40_000)).toBe(true);
    const turnsBefore = combat.fight.turn;

    combat.update(transitionMs - combat.stepMs);
    expect(combat.view().phase).toBe('phase_transition');
    combat.update(combat.stepMs * 2);
    expect(combat.view().phase).not.toBe('phase_transition');
    expect(combat.fight.turn).toBe(turnsBefore);
  });

  it('rebuilds the same raid from its own replay', () => {
    const combat = live(DOOM);
    playOutWithBestSlot(combat);
    const result = combat.getResult();

    const rerun = runReplay(rules, decodeReplay(result?.replay ?? ''));
    expect(rerun.state.status).toBe('won');
    expect(rerun.state.turn).toBe(result?.turns);
    expect(scoreFight(rerun.state).score).toBe(result?.score);
  });
});
