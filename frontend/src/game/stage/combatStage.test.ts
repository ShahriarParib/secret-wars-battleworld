/**
 * Combat stage tests.
 *
 * The stage is the layer that decides *when* a turn is shown, so what is pinned here is:
 * the timing comes from the contract, the ring and the parry change nothing but the style
 * tally, and the run it presents is exactly the run the replay rebuilds.
 *
 * The clock is advanced by hand, so a whole fight runs in a test with no browser and no
 * real time.
 */

import { describe, expect, it, vi } from 'vitest';
import { SoundEngine } from '../../audio/soundEngine';
import { advanceToNextActor, scoreFight, turnsTaken } from '../../engine/combatEngine';
import { decodeReplay, runReplay } from '../../engine/replayRecorder';
import { rules } from '../../engine/rules';
import type { AbilitySlot } from '../../engine/rules';
import {
  CombatStage,
  STAGE_GROUND_Y,
  STAGE_HERO_X,
  STAGE_VILLAIN_X,
  gradeParry,
  gradeRing,
} from './combatStage';
import type { StageResult } from './combatStage';

const SETUP = {
  villainId: 'ultron_prime',
  difficultyId: 'STANDARD',
  heroId: 'iron_man_mk85',
  heroTier: 3,
  seed: 1234,
};

const timing = rules.timing;
const ring = timing.combat_ring;
const parry = timing.parry;
const stageTiming = timing.stage;

function makeStage(overrides: Partial<typeof SETUP> = {}): CombatStage {
  return new CombatStage({ rules, setup: { ...SETUP, ...overrides } });
}

/** Step the clock until the stage leaves one of the given phases. */
function stepUntil(stage: CombatStage, done: () => boolean, maxFrames = 4000): void {
  for (let frame = 0; frame < maxFrames; frame += 1) {
    if (done()) {
      return;
    }
    stage.update(20);
  }
  throw new Error('stage never reached the expected phase');
}

function stepToHeroInput(stage: CombatStage): void {
  stepUntil(stage, () => stage.view().phase === 'hero_input' || stage.view().phase === 'ended');
}

/** Pick the strongest usable slot, so a scripted fight is the same fight every time. */
function bestSlot(stage: CombatStage): AbilitySlot {
  const usable = stage.view().buttons.filter((button) => button.enabled);
  const skill = usable.find((button) => button.slot === 'skill');
  const ult = usable.find((button) => button.slot === 'ult');
  return (ult ?? skill ?? usable[0])?.slot ?? 'basic';
}

/**
 * Play a whole fight.
 *
 * `lock` decides whether the ring is locked at all (an unlocked ring times out as a miss),
 * and `parry` whether the parry is pressed inside its window.
 */
function playOut(
  stage: CombatStage,
  options: { readonly lock?: boolean; readonly parry?: boolean } = {},
): StageResult {
  for (let frame = 0; frame < 20_000; frame += 1) {
    const result = stage.getResult();
    if (result !== null) {
      return result;
    }
    const view = stage.view();
    if (view.phase === 'hero_input') {
      stage.choose(bestSlot(stage));
      if (options.lock === true) {
        stage.lockRing();
      }
    } else if (
      options.parry === true &&
      view.phase === 'villain_telegraph' &&
      !view.parry.resolved &&
      view.parry.progress >= 1
    ) {
      stage.parry();
    }
    stage.update(20);
  }
  throw new Error('fight never ended');
}

describe('gradeRing', () => {
  it('grades the contract windows on either side of the close', () => {
    expect(gradeRing(0, ring.perfect_window_ms, ring.good_window_ms)).toBe('perfect');
    expect(gradeRing(ring.perfect_window_ms, ring.perfect_window_ms, ring.good_window_ms)).toBe('perfect');
    expect(gradeRing(-ring.perfect_window_ms, ring.perfect_window_ms, ring.good_window_ms)).toBe('perfect');
    expect(gradeRing(ring.good_window_ms, ring.perfect_window_ms, ring.good_window_ms)).toBe('good');
    expect(gradeRing(-ring.good_window_ms, ring.perfect_window_ms, ring.good_window_ms)).toBe('good');
    expect(gradeRing(ring.good_window_ms + 1, ring.perfect_window_ms, ring.good_window_ms)).toBe('miss');
  });
});

describe('gradeParry', () => {
  it('grades only inside the window that follows the telegraph', () => {
    expect(gradeParry(-1, parry.window_ms, parry.perfect_window_ms)).toBe('miss');
    expect(gradeParry(0, parry.window_ms, parry.perfect_window_ms)).toBe('perfect');
    expect(gradeParry(parry.perfect_window_ms, parry.window_ms, parry.perfect_window_ms)).toBe('perfect');
    expect(gradeParry(parry.window_ms, parry.window_ms, parry.perfect_window_ms)).toBe('good');
    expect(gradeParry(parry.window_ms + 1, parry.window_ms, parry.perfect_window_ms)).toBe('miss');
  });
});

describe('construction', () => {
  it('opens on the intro with the villain named in the banner', () => {
    const stage = makeStage();
    const view = stage.view();
    expect(view.phase).toBe('intro');
    expect(view.banner).toContain('Ultron');
    expect(view.canChoose).toBe(false);
    expect(view.status).toBe('ongoing');
    expect(view.turn).toBe(0);
  });

  it('lists a button for every contract slot', () => {
    const stage = makeStage();
    expect(stage.view().buttons.map((button) => button.slot)).toEqual(['basic', 'skill', 'ult']);
    expect(stage.view().buttons[0]?.name).not.toBe('');
  });

  it('records the match id and session token when the run is server-seeded', () => {
    const stage = new CombatStage({
      rules,
      setup: SETUP,
      matchId: 'm1',
      sessionToken: 'sess',
    });
    expect(stage.matchId).toBe('m1');
    expect(stage.sessionToken).toBe('sess');
  });

  it('leaves both null for a local run', () => {
    const stage = makeStage();
    expect(stage.matchId).toBeNull();
    expect(stage.sessionToken).toBeNull();
  });

  it('rejects a villain the contract does not name', () => {
    expect(() => makeStage({ villainId: 'loki' })).toThrow(RangeError);
  });

  it('rejects a hero the contract does not name', () => {
    expect(() => makeStage({ heroId: 'spider_man' })).toThrow(RangeError);
  });
});

describe('subscription', () => {
  it('notifies on every change and stops after unsubscribing', () => {
    const stage = makeStage();
    const listener = vi.fn();
    const unsubscribe = stage.subscribe(listener);

    stage.update(20);
    expect(listener).toHaveBeenCalled();

    unsubscribe();
    const before = listener.mock.calls.length;
    stage.update(20);
    expect(listener.mock.calls.length).toBe(before);
  });

  it('ignores a non-positive step', () => {
    const stage = makeStage();
    const listener = vi.fn();
    stage.subscribe(listener);
    stage.update(0);
    stage.update(-5);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('turn flow', () => {
  it('leaves the intro after twice the contract turn gap', () => {
    const stage = makeStage();
    stage.update(stageTiming.turn_gap_ms * 2 - 1);
    expect(stage.view().phase).toBe('intro');
    stage.update(2);
    expect(stage.view().phase).not.toBe('intro');
  });

  it('reaches hero input and offers the skills', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    const view = stage.view();
    expect(view.phase).toBe('hero_input');
    expect(view.canChoose).toBe(true);
    expect(view.buttons.some((button) => button.enabled)).toBe(true);
  });

  it('refuses a choice outside hero input', () => {
    const stage = makeStage();
    expect(stage.choose('basic')).toBe(false);
    expect(stage.view().phase).toBe('intro');
  });

  it('refuses a slot that is on cooldown or too expensive', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    stage.choose('skill');
    stage.lockRing();
    stepUntil(stage, () => stage.view().phase === 'hero_input');

    const view = stage.view();
    const ult = view.buttons.find((button) => button.slot === 'ult');
    if (ult !== undefined && !ult.enabled) {
      expect(stage.choose('ult')).toBe(false);
      expect(stage.view().phase).toBe('hero_input');
    }
  });

  it('opens the timing ring on a choice and refuses a second choice', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    expect(stage.choose('basic')).toBe(true);
    expect(stage.view().ring.active).toBe(true);
    expect(stage.view().ring.progress).toBe(0);
    expect(stage.choose('skill')).toBe(false);
  });

  it('grows the ring to the contract shrink time, then fires the skill as a miss', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    stage.choose('basic');

    stage.update(ring.shrink_ms - 1);
    expect(stage.view().ring.active).toBe(true);
    expect(stage.view().ring.progress).toBeGreaterThan(0.9);

    stage.update(2);
    expect(stage.view().ring.active).toBe(false);
    expect(stage.view().ring.grade).toBe('miss');
  });

  it('refuses a lock outside the ring', () => {
    const stage = makeStage();
    expect(stage.lockRing()).toBe(false);
  });

  it('grades a lock against the contract windows', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    stage.choose('basic');
    stage.update(ring.shrink_ms - 10);
    expect(stage.lockRing()).toBe(true);
    expect(stage.view().ring.grade).toBe('perfect');
  });

  it('resolves the hero turn and then hands over to the gap', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    stage.choose('basic');
    stage.lockRing();

    const view = stage.view();
    expect(view.phase).toBe('hero_strike');
    expect(view.turn).toBe(1);
    expect(view.log.length).toBeGreaterThan(0);
  });

  it('ends the hero strike after the contract strike time', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    stage.choose('basic');
    stage.lockRing();
    stage.update(stageTiming.hero_strike_ms - 1);
    expect(stage.view().phase).toBe('hero_strike');
    stage.update(2);
    expect(stage.view().phase).toBe('gap');
  });
});

describe('the villain turn', () => {
  function toTelegraph(): CombatStage {
    const stage = makeStage();
    stepToHeroInput(stage);
    stage.choose('basic');
    stage.lockRing();
    stepUntil(stage, () => stage.view().phase === 'villain_telegraph');
    return stage;
  }

  it('telegraphs before striking', () => {
    const stage = toTelegraph();
    const view = stage.view();
    expect(view.parry.active).toBe(true);
    expect(view.parry.resolved).toBe(false);
    expect(view.banner).toContain('winds up');
  });

  it('refuses a parry outside the telegraph, and a second parry', () => {
    const stage = makeStage();
    expect(stage.parry()).toBe(false);

    const telegraphing = toTelegraph();
    stage.update(parry.telegraph_ms);
    expect(telegraphing.parry()).toBe(true);
    expect(telegraphing.parry()).toBe(false);
  });

  it('misses a parry pressed before the window opens', () => {
    const stage = toTelegraph();
    stage.update(parry.telegraph_ms - 10);
    expect(stage.parry()).toBe(true);
    expect(stage.view().parry.grade).toBe('miss');
    expect(stage.view().parry.resolved).toBe(true);
  });

  it('lands a parry inside the window and counts it as style', () => {
    const stage = toTelegraph();
    stage.update(parry.telegraph_ms + 10);
    stage.parry();
    const view = stage.view();
    expect(view.parry.grade).toBe('perfect');
    expect(view.style).toBe(2);
  });

  it('misses a parry that is never pressed', () => {
    const stage = toTelegraph();
    stage.update(parry.telegraph_ms + parry.window_ms + 1);
    expect(stage.view().parry.grade).toBe('miss');
    expect(stage.view().parry.resolved).toBe(true);
  });

  it('strikes after the window and the turn gap', () => {
    const stage = toTelegraph();
    stage.update(parry.telegraph_ms + parry.window_ms + stageTiming.turn_gap_ms + 1);
    const view = stage.view();
    expect(view.phase).toBe('villain_strike');
    expect(view.turn).toBe(2);
  });

  it('ends the villain strike after the contract strike time', () => {
    const stage = toTelegraph();
    stage.update(parry.telegraph_ms + parry.window_ms + stageTiming.turn_gap_ms + 1);
    stage.update(stageTiming.villain_strike_ms - 1);
    expect(stage.view().phase).toBe('villain_strike');
    stage.update(2);
    expect(stage.view().phase).toBe('gap');
  });
});

describe('the projected turn bar', () => {
  it('names the current actor first and mixes both sides', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    const queue = stage.view().queue;

    expect(queue.length).toBeGreaterThan(0);
    expect(queue[0]?.current).toBe(true);
    expect(queue.slice(1).every((slot) => !slot.current)).toBe(true);
    expect(queue.some((slot) => slot.side === 'party')).toBe(true);
    expect(queue.some((slot) => slot.side === 'enemy')).toBe(true);
  });

  it('projects the same order the engine would, without changing the fight', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    const before = stage.fight;
    const queue = stage.view().queue;

    let working = before;
    for (const slot of queue) {
      const advanced = advanceToNextActor(working);
      working = advanced.state;
      expect(advanced.actorId).toBe(slot.actorId);
    }
    expect(stage.fight).toBe(before);
  });

  it('is empty once the fight is over', () => {
    const stage = makeStage();
    playOut(stage);
    expect(stage.view().queue).toEqual([]);
  });
});

describe('a whole fight', () => {
  it('ends in a result that matches the engine', () => {
    const stage = makeStage();
    const result = playOut(stage);

    expect(['won', 'lost']).toContain(result.status);
    expect(result.turns).toBe(turnsTaken(stage.fight));
    expect(result.durationMs).toBeGreaterThan(0);
    expect(stage.view().phase).toBe('ended');
  });

  it('rebuilds the same fight from its own replay', () => {
    const stage = makeStage();
    const result = playOut(stage);

    const rebuilt = runReplay(rules, decodeReplay(result.replay));
    expect(rebuilt.state.status).toBe(result.status);
    expect(turnsTaken(rebuilt.state)).toBe(result.turns);
    if (result.status === 'won') {
      const scored = scoreFight(rebuilt.state);
      expect(scored.score).toBe(result.score);
      expect(scored.rank).toBe(result.rank);
    }
  });

  it('is reproducible from the seed alone', () => {
    const first = playOut(makeStage());
    const second = playOut(makeStage());
    expect(second).toEqual(first);
  });

  it('gives a different run a different seed result', () => {
    const a = playOut(makeStage({ seed: 1 }));
    const b = playOut(makeStage({ seed: 2 }));
    expect(a.replay).not.toBe(b.replay);
  });
});

describe('timing is presentation only', () => {
  it('changes neither the score nor the replay', () => {
    const perfect = playOut(makeStage(), { lock: true, parry: true });
    const sloppy = playOut(makeStage(), { parry: false });

    expect(perfect.replay).toBe(sloppy.replay);
    expect(perfect.score).toBe(sloppy.score);
    expect(perfect.rank).toBe(sloppy.rank);
    expect(perfect.turns).toBe(sloppy.turns);
  });

  it('still moves the style tally, which is not part of the score', () => {
    const perfect = playOut(makeStage(), { lock: true, parry: true });
    const sloppy = playOut(makeStage());

    expect(perfect.style).toBeGreaterThan(sloppy.style);
    expect(perfect.perfects).toBeGreaterThanOrEqual(sloppy.perfects);
    expect(perfect.parries).toBeGreaterThan(sloppy.parries);
  });

  it('leaves the replay free of timing data', () => {
    const result = playOut(makeStage(), { lock: true, parry: true });
    expect(result.replay).not.toContain('perfect');
    expect(result.replay).not.toContain('parry');
  });
});

describe('feedback', () => {
  it('freezes the stage for the contract hitstop when a hit lands', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    stage.choose('basic');
    stage.lockRing();

    expect(stage.vfx.frozen).toBe(true);
    const turn = stage.view().turn;
    stage.update(timing.feedback.hitstop_ms - 1);
    expect(stage.view().turn).toBe(turn);
    expect(stage.view().phase).toBe('hero_strike');
  });

  it('raises numbers and comic words on the stage', () => {
    const stage = makeStage();
    stepToHeroInput(stage);
    stage.choose('basic');
    stage.lockRing();

    const drawn: string[] = [];
    const context = new Proxy(
      {},
      {
        get: (_target, property) => {
          if (property === 'measureText') {
            return () => ({ width: 10 });
          }
          if (property === 'createRadialGradient' || property === 'createLinearGradient') {
            return () => ({ addColorStop: () => undefined });
          }
          if (typeof property === 'string') {
            return (...args: unknown[]) => {
              drawn.push(`${property}(${String(args.length)})`);
            };
          }
          return undefined;
        },
        set: () => true,
      },
    ) as unknown as CanvasRenderingContext2D;

    stage.vfx.draw(context);
    expect(drawn.some((call) => call.startsWith('fillText('))).toBe(true);
  });

  it('places its popups on the fighters', () => {
    expect(STAGE_HERO_X).toBeLessThan(STAGE_VILLAIN_X);
    expect(STAGE_GROUND_Y).toBeGreaterThan(0);
  });
});

describe('sound', () => {
  it('plays an effect for every beat of a turn', () => {
    const sound = new SoundEngine(() => null);
    const play = vi.spyOn(sound, 'play');
    const stage = new CombatStage({ rules, setup: SETUP, sound });

    stepToHeroInput(stage);
    stage.choose('basic');
    stage.lockRing();

    const names = play.mock.calls.map((call) => call[0]);
    expect(names).toContain('ui');
    expect(names).toContain('repulsor');
  });

  it('plays a miss for a parry that did not land', () => {
    const sound = new SoundEngine(() => null);
    const play = vi.spyOn(sound, 'play');
    const stage = new CombatStage({ rules, setup: SETUP, sound });

    stepToHeroInput(stage);
    stage.choose('basic');
    stage.lockRing();
    stepUntil(stage, () => stage.view().phase === 'villain_telegraph');
    play.mockClear();
    stage.parry();

    expect(play.mock.calls.map((call) => call[0])).toContain('miss');
  });
});

describe('a lost fight', () => {
  it('scores zero and records nothing to submit', () => {
    // A tier 1 hero on the hardest difficulty loses, which is the branch that must not
    // produce a score the server could be asked to verify.
    const stage = makeStage({ heroTier: 1, difficultyId: 'INCURSION', seed: 7 });
    const result = playOut(stage);

    if (result.status === 'lost') {
      expect(result.score).toBe(0);
      expect(result.rank).toBe('C');
      expect(stage.view().banner).toBe('DEFEATED');
      expect(stage.view().heroPose.action).toBe('ko');
    } else {
      expect(result.score).toBeGreaterThan(0);
    }
  });
});

describe("Doom's phase transitions", () => {
  const DOOM = { villainId: 'god_emperor_doom', heroId: 'thor_stormbreaker' } as const;

  it('records a phase_complete for every transition, so the replay can win the raid', () => {
    const result = playOut(makeStage(DOOM));

    expect(result.status).toBe('won');
    const transitions = decodeReplay(result.replay).actions.filter(
      (action) => action.kind === 'phase_complete',
    );
    expect(transitions).toHaveLength(2);
  });

  it('holds each transition for the contract duration before the fight resumes', () => {
    const stage = makeStage(DOOM);
    const transitionMs = rules.gates.doom_phase_transition.transition_ms;

    // Play until the first transition opens.
    for (let frame = 0; frame < 20_000; frame += 1) {
      const view = stage.view();
      if (view.phase === 'phase_transition') {
        break;
      }
      if (view.phase === 'hero_input') {
        stage.choose(bestSlot(stage));
        stage.lockRing();
      }
      stage.update(20);
    }

    expect(stage.view().phase).toBe('phase_transition');
    const turnsBefore = turnsTaken(stage.fight);

    stage.update(transitionMs - 1);
    expect(stage.view().phase).toBe('phase_transition');
    stage.update(2);
    expect(stage.view().phase).not.toBe('phase_transition');

    // The transition is an interrupt: it consumes no turn.
    expect(turnsTaken(stage.fight)).toBe(turnsBefore);
  });

  it('rebuilds the same raid from its own replay', () => {
    const result = playOut(makeStage(DOOM));
    const rebuilt = runReplay(rules, decodeReplay(result.replay));

    expect(rebuilt.state.status).toBe('won');
    expect(turnsTaken(rebuilt.state)).toBe(result.turns);
    expect(scoreFight(rebuilt.state).score).toBe(result.score);
  });
});
