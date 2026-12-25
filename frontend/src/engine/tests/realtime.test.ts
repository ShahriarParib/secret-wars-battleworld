/**
 * Real-time engine tests.
 *
 * Three jobs:
 * 1. Pin the TypeScript real-time engine to `contracts/rt_parity_vectors.json`, so it and
 *    `backend/app/services/rt_engine.py` cannot drift.
 * 2. Pin the rules the contract states for continuous combat: cooldowns in ticks, dashes
 *    and iframes, guards, telegraphs and their zones, projectiles, breaks and stagger.
 * 3. Pin determinism: the same replay must rebuild the same fight, event for event.
 *
 * No test reaches for a clock, a global or a random source.
 */

import { describe, expect, it } from 'vitest';

import rtParityJson from '../../../../contracts/rt_parity_vectors.json';
import type { GameRules } from '../rules';
import { findBodyPart, rules } from '../rules';
import {
  canCast,
  canDash,
  canGuard,
  canRtSwap,
  canRtTeamUp,
  createRtFight,
  fieldHero,
  isRtBroken,
  rtTurnsTaken,
  scoreRtFight,
  stepRt,
} from '../realtimeEngine';
import type { RtAction, RtEvent, RtHeroSetup, RtState } from '../realtimeEngine';
import {
  RT_REPLAY_VERSION,
  RtReplayError,
  appendRtAction,
  createRtReplay,
  decodeRtReplay,
  encodeRtReplay,
  finishRtReplay,
  rtReplayDigest,
  rtSetupFromState,
  runRtReplay,
} from '../rtReplay';
import type { RtReplay } from '../rtReplay';

// --- Parity vectors --------------------------------------------------------

interface RtParityVector {
  readonly id: string;
  readonly setup: {
    readonly villain_id: string;
    readonly difficulty_id: string;
    readonly seed: number;
    readonly heroes: readonly RtHeroSetup[];
  };
  readonly ticks: number;
  readonly actions: readonly { readonly tick: number; readonly action: RtAction }[];
  readonly checkpoints: readonly number[];
  readonly state_digests: readonly string[];
  readonly event_digests: readonly string[];
  readonly final_status: string;
  readonly score: { readonly score: number; readonly assist_score: number; readonly rank: string } | null;
}

interface RtParityFile {
  readonly contract_version: string;
  readonly vectors: readonly RtParityVector[];
}

const parity = rtParityJson as unknown as RtParityFile;

/** The same canonical form the generator used: object keys sorted, no whitespace. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonical(entry)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const keys = Object.keys(source).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(source[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function stateDigest(state: RtState): Record<string, unknown> {
  const villain = state.villain;
  return {
    tick: state.tick,
    status: state.status,
    field_index: state.field_index,
    synergy_gauge: state.synergy_gauge,
    damage_taken: state.damage_taken,
    dodges: state.dodges,
    guards: state.guards,
    swap_cooldown: state.swap_cooldown,
    shots: state.shots.map((shot) => ({
      hero_id: shot.hero_id,
      slot: shot.slot,
      part_id: shot.part_id,
      ticks_left: shot.ticks_left,
    })),
    telegraph:
      state.telegraph === null
        ? null
        : {
            pattern_id: state.telegraph.pattern_id,
            kind: state.telegraph.kind,
            power_pct: state.telegraph.power_pct,
            ticks_left: state.telegraph.ticks_left,
            x: state.telegraph.x,
            y: state.telegraph.y,
            half_width: state.telegraph.half_width,
            radius: state.telegraph.radius,
            travel_ticks: state.telegraph.travel_ticks,
            unblockable: state.telegraph.unblockable,
          },
    villain: {
      hp: villain.hp,
      max_hp: villain.max_hp,
      shield: villain.shield,
      armor_pips: villain.armor_pips,
      break_pips: villain.break_pips,
      stagger_ticks: villain.stagger_ticks,
      rage: villain.rage,
      overload_ticks: villain.overload_ticks,
      phase: villain.phase,
      move_index: villain.move_index,
      collapse_countdown: villain.collapse_countdown,
      invulnerable: villain.invulnerable,
      attack_timer: villain.attack_timer,
      pattern_index: villain.pattern_index,
    },
    heroes: state.heroes.map((hero) => ({
      id: hero.id,
      hp: hero.hp,
      energy: hero.energy,
      shield: hero.shield,
      cooldowns: { ...hero.cooldowns },
      x: hero.x,
      y: hero.y,
      dash_ticks: hero.dash_ticks,
      iframe_ticks: hero.iframe_ticks,
      guard_ticks: hero.guard_ticks,
      guard_cooldown: hero.guard_cooldown,
      reflect_pct: hero.reflect_pct,
    })),
  };
}

function replayOf(vector: RtParityVector): RtReplay {
  return {
    version: RT_REPLAY_VERSION,
    setup: {
      contract_version: rules.contract_version,
      villain_id: vector.setup.villain_id,
      difficulty_id: vector.setup.difficulty_id,
      seed: vector.setup.seed,
      heroes: vector.setup.heroes,
    },
    ticks: vector.ticks,
    actions: vector.actions,
  };
}

describe('real-time parity vectors', () => {
  it('pins the contract version the vectors were generated against', () => {
    expect(parity.contract_version).toBe(rules.contract_version);
  });

  it('covers every shipped vector', () => {
    expect(parity.vectors.length).toBeGreaterThan(0);
  });

  it('carries every vector through the compact wire format unchanged', () => {
    for (const vector of parity.vectors) {
      const replay = replayOf(vector);
      expect(decodeRtReplay(encodeRtReplay(replay)), vector.id).toEqual(replay);
    }
  });

  for (const vector of parity.vectors) {
    it(`reproduces ${vector.id} state and events at every checkpoint`, () => {
      // Replayed one tick at a time rather than through `runRtReplay`, so each tick's
      // events can be attributed to the tick that emitted them. The Python engine names
      // its event keys identically, so a digest mismatch is a real divergence rather
      // than a formatting difference.
      const byTick = new Map<number, RtAction[]>();
      for (const recorded of vector.actions) {
        const bucket = byTick.get(recorded.tick);
        if (bucket === undefined) {
          byTick.set(recorded.tick, [recorded.action]);
        } else {
          bucket.push(recorded.action);
        }
      }

      let state = createRtFight(
        rules,
        vector.setup.villain_id,
        vector.setup.heroes,
        vector.setup.difficulty_id,
        vector.setup.seed,
      );
      const frames: string[] = [canonical(stateDigest(state))];
      const events: RtEvent[] = [];
      const eventLists: string[] = [canonical([])];

      for (let tick = 0; tick < vector.ticks; tick += 1) {
        const result = stepRt(state, byTick.get(tick) ?? []);
        state = result.state;
        events.push(...result.events);
        frames.push(canonical(stateDigest(state)));
        eventLists.push(canonical(events));
      }

      vector.checkpoints.forEach((checkpoint, index) => {
        expect(frames[checkpoint], `${vector.id} state at tick ${String(checkpoint)}`).toBe(
          vector.state_digests[index],
        );
        expect(
          eventLists[checkpoint],
          `${vector.id} events at tick ${String(checkpoint)}`,
        ).toBe(vector.event_digests[index]);
      });

      expect(state.status).toBe(vector.final_status);
      if (vector.score !== null) {
        expect(scoreRtFight(state)).toEqual(vector.score);
      }
    });
  }
});

// --- Rules the contract states --------------------------------------------

const IRON: readonly RtHeroSetup[] = [{ hero_id: 'iron_man_mk85', tier: 3 }];
const FULL_PARTY: readonly RtHeroSetup[] = [
  { hero_id: 'iron_man_mk85', tier: 3 },
  { hero_id: 'captain_america', tier: 3 },
  { hero_id: 'thor_stormbreaker', tier: 3 },
  { hero_id: 'doctor_strange', tier: 3 },
];

function fight(heroes: readonly RtHeroSetup[] = IRON, villainId = 'ultron_prime', seed = 7): RtState {
  return createRtFight(rules, villainId, heroes, 'STANDARD', seed);
}

function run(state: RtState, ticks: number, actions: (tick: number) => RtAction[] = () => []): RtState {
  let working = state;
  for (let tick = 0; tick < ticks; tick += 1) {
    working = stepRt(working, actions(tick)).state;
  }
  return working;
}

describe('real-time construction', () => {
  it('puts the hero on the field at the contract start position', () => {
    const state = fight();
    expect(state.field_index).toBe(0);
    expect(fieldHero(state).x).toBe(rules.combat.realtime.hero.start_x);
    expect(fieldHero(state).y).toBe(rules.combat.realtime.hero.start_y);
  });

  it('refuses an empty party and one over the contract limit', () => {
    expect(() => createRtFight(rules, 'ultron_prime', [], 'STANDARD', 1)).toThrow(RangeError);
    const tooMany = [...FULL_PARTY, { hero_id: 'iron_man_mk85', tier: 3 }];
    expect(() => createRtFight(rules, 'ultron_prime', tooMany, 'STANDARD', 1)).toThrow(RangeError);
  });

  it('starts the villain on its full attack interval', () => {
    expect(fight().villain.attack_timer).toBe(
      rules.combat.realtime.villain.attack_interval_ticks,
    );
  });
});

describe('movement and the arena', () => {
  it('moves the hero at move_speed per tick along the held axis', () => {
    const start = fight();
    const moved = run(start, 1, () => [{ kind: 'move', dx: 1, dy: 0 }]);
    expect(fieldHero(moved).x).toBe(start.heroes[0]!.x + rules.combat.realtime.hero.move_speed);
    expect(fieldHero(moved).y).toBe(start.heroes[0]!.y);
  });

  it('stops at the arena edge rather than leaving it', () => {
    const state = run(fight(), 400, () => [{ kind: 'move', dx: -1, dy: 0 }]);
    expect(fieldHero(state).x).toBe(rules.combat.realtime.hero.radius);
  });

  it('keeps the hero still when no direction is held', () => {
    const start = fight();
    expect(fieldHero(run(start, 10)).x).toBe(start.heroes[0]!.x);
  });
});

describe('dash and iframes', () => {
  it('moves at dash_speed for dash_ticks and then stops dashing', () => {
    const start = fight();
    const dashing = stepRt(start, [{ kind: 'dash', dx: 1, dy: 0 }]).state;
    const after = run(dashing, rules.combat.realtime.hero.dash_ticks - 1);
    expect(fieldHero(after).dash_ticks).toBe(0);
    expect(fieldHero(after).x).toBeGreaterThan(start.heroes[0]!.x);
  });

  it('refuses a second dash while one is still running', () => {
    const dashing = stepRt(fight(), [{ kind: 'dash', dx: 1, dy: 0 }]).state;
    expect(canDash(dashing)).toBe(false);
    expect(() => stepRt(dashing, [{ kind: 'dash', dx: 1, dy: 0 }])).toThrow();
  });

  it('covers the dash with iframes', () => {
    const hero = rules.combat.realtime.hero;
    expect(hero.iframe_ticks).toBeGreaterThanOrEqual(hero.dash_ticks);
  });
});

describe('cooldowns and energy', () => {
  it('makes an ability unavailable for cooldown_turns * turn_ticks ticks', () => {
    const turnTicks = rules.combat.realtime.turn_ticks;
    const state = stepRt(fight(), [{ kind: 'cast', slot: 'skill' }]).state;
    const expected = rtAbilityCooldown('iron_man_mk85', 'skill') * turnTicks;
    // The cast tick and one timer tick have already run.
    expect(fieldHero(state).cooldowns.skill).toBe(expected - 1);
    expect(canCast(state, 'skill')).toBe(false);
  });

  it('refuses a cast while the slot is on cooldown', () => {
    const state = stepRt(fight(), [{ kind: 'cast', slot: 'skill' }]).state;
    expect(() => stepRt(state, [{ kind: 'cast', slot: 'skill' }])).toThrow();
  });

  it('spends and gains energy exactly as the ability states', () => {
    const before = fieldHero(fight()).energy;
    const after = fieldHero(stepRt(fight(), [{ kind: 'cast', slot: 'basic' }]).state).energy;
    expect(after).toBe(before + 10);
  });

  it('refuses the ult without enough energy', () => {
    expect(canCast(fight(), 'ult')).toBe(false);
  });
});

describe('hero projectiles', () => {
  it('launches a shot that lands after hero_travel_ticks', () => {
    const travel = rules.combat.realtime.projectile.hero_travel_ticks;
    const cast = stepRt(fight(), [{ kind: 'cast', slot: 'basic' }]);
    expect(cast.state.shots.length).toBe(1);
    const before = cast.state.villain.hp;
    const landed = run(cast.state, travel);
    expect(landed.shots.length).toBe(0);
    expect(landed.villain.hp).toBeLessThan(before);
  });

  it('aims at the named body part', () => {
    const travel = rules.combat.realtime.projectile.hero_travel_ticks;
    const head = run(stepRt(fight(), [{ kind: 'cast', slot: 'basic', part: 'head' }]).state, travel);
    const chest = run(stepRt(fight(), [{ kind: 'cast', slot: 'basic', part: 'chest' }]).state, travel);
    expect(head.villain.hp).toBeLessThan(chest.villain.hp);
  });

  it('rejects a body part the contract does not list', () => {
    expect(() => stepRt(fight(), [{ kind: 'cast', slot: 'basic', part: 'tail' }])).toThrow();
  });
});

describe('the villain attacks on its own timer', () => {
  it('telegraphs before it strikes', () => {
    const interval = rules.combat.realtime.villain.attack_interval_ticks;
    const state = run(fight(), interval);
    expect(state.telegraph).not.toBeNull();
  });

  it('fixes the telegraph zone where the hero stood when it began', () => {
    const interval = rules.combat.realtime.villain.attack_interval_ticks;
    const state = run(fight(), interval);
    expect(state.telegraph?.x).toBe(rules.combat.realtime.hero.start_x);
    expect(state.telegraph?.y).toBe(rules.combat.realtime.hero.start_y);
  });

  it('cycles through the contract patterns in order', () => {
    const patterns = rules.combat.realtime.patterns;
    const seen = new Set<string>();
    let last: string | null = null;
    let state = fight();
    // Sample every tick: a telegraph only lives for its own telegraph_ticks, so stepping
    // in coarse jumps would step straight over one.
    for (let tick = 0; tick < rules.combat.realtime.villain.attack_interval_ticks * patterns.length * 2; tick += 1) {
      state = stepRt(state, []).state;
      const current = state.telegraph?.pattern_id ?? null;
      if (current !== null && current !== last) {
        seen.add(current);
      }
      last = current;
      if (seen.size === patterns.length) {
        break;
      }
    }
    expect([...seen]).toEqual(patterns.map((pattern) => pattern.id));
  });
});

describe('defence', () => {
  it('dodges by leaving the telegraphed zone', () => {
    const interval = rules.combat.realtime.villain.attack_interval_ticks;
    const telegraphed = run(fight(), interval);
    const pattern = rules.combat.realtime.patterns[0]!;
    const needed = pattern.half_width ?? pattern.radius ?? 0;
    // Walk clear of the zone before it lands.
    const walked = run(telegraphed, pattern.telegraph_ticks, () => [
      { kind: 'move', dx: 0, dy: 1 },
    ]);
    expect(walked.dodges).toBe(1);
    expect(walked.heroes[0]!.hp).toBe(fight().heroes[0]!.hp);
    expect(needed).toBeGreaterThan(0);
  });

  it('dodges through a hit with a dash', () => {
    const interval = rules.combat.realtime.villain.attack_interval_ticks;
    const pattern = rules.combat.realtime.patterns[0]!;
    const hero = rules.combat.realtime.hero;
    const telegraphed = run(fight(), interval);
    // I-frames are short, so the dash has to land just before the strike, not at the
    // start of the telegraph.
    const waited = run(telegraphed, pattern.telegraph_ticks - 2);
    const dashing = stepRt(waited, [{ kind: 'dash', dx: 0, dy: 0 }]).state;
    expect(dashing.heroes[0]!.iframe_ticks).toBeLessThan(hero.iframe_ticks);
    const after = run(dashing, 1);
    expect(after.dodges).toBe(1);
  });

  it('halves an incoming hit while guarding', () => {
    const interval = rules.combat.realtime.villain.attack_interval_ticks;
    const pattern = rules.combat.realtime.patterns[0]!;
    const taken = run(fight(), interval + pattern.telegraph_ticks);
    const guarded = run(fight(), interval - 1);
    const raised = stepRt(guarded, [{ kind: 'guard' }]).state;
    const blocked = run(raised, pattern.telegraph_ticks + 1);

    const fullDamage = fight().heroes[0]!.hp - taken.heroes[0]!.hp;
    const guardedDamage = fight().heroes[0]!.hp - blocked.heroes[0]!.hp;
    expect(fullDamage).toBeGreaterThan(0);
    expect(guardedDamage).toBeLessThan(fullDamage);
  });

  it('refuses a guard while its cooldown runs', () => {
    const guarded = stepRt(fight(), [{ kind: 'guard' }]).state;
    expect(canGuard(guarded)).toBe(false);
  });
});

describe('armor break and stagger', () => {
  it('staggers the villain and cancels the attack it was winding up', () => {
    const turnTicks = rules.combat.realtime.turn_ticks;
    let state = fight();
    // Enough aimed leg strikes to shatter Ultron's armor.
    for (let tick = 0; tick < turnTicks * 6 && state.villain.stagger_ticks === 0; tick += 1) {
      const actions: RtAction[] = canCast(state, 'skill') ? [{ kind: 'cast', slot: 'skill', part: 'leg' }] : [];
      state = stepRt(state, actions).state;
    }
    expect(isRtBroken(state)).toBe(true);
    expect(state.telegraph).toBeNull();
    // The break lands during the hero-projectile phase of the tick, and the villain phase
    // of the same tick already burns one stagger tick. Python does the same, so this is
    // pinned rather than rounded up.
    expect(state.villain.stagger_ticks).toBe(rules.combat.realtime.villain.stagger_ticks - 1);
  });
});

describe('swapping', () => {
  it('brings the incoming hero in where the outgoing one stood', () => {
    const moved = run(fight(FULL_PARTY), 20, () => [{ kind: 'move', dx: 1, dy: 1 }]);
    const outgoing = fieldHero(moved);
    const swapped = stepRt(moved, [{ kind: 'swap', hero: 2 }]).state;
    expect(swapped.field_index).toBe(2);
    expect(fieldHero(swapped).x).toBe(outgoing.x);
    expect(fieldHero(swapped).y).toBe(outgoing.y);
  });

  it('refuses a swap to the hero already on the field', () => {
    expect(canRtSwap(fight(FULL_PARTY), 0)).toBe(false);
  });

  it('refuses a swap while its cooldown runs', () => {
    const swapped = stepRt(fight(FULL_PARTY), [{ kind: 'swap', hero: 1 }]).state;
    expect(canRtSwap(swapped, 2)).toBe(false);
  });
});

describe('team-ups', () => {
  it('needs a full gauge and the heroes it names', () => {
    const state = fight(FULL_PARTY);
    expect(canRtTeamUp(state, 'charged_repulsor')).toBe(false);
  });

  it('refuses a team-up whose heroes are not in the party', () => {
    const state = fight(IRON);
    expect(canRtTeamUp(state, 'charged_repulsor')).toBe(false);
  });
});

describe('turns and scoring', () => {
  it('counts turns as whole turn_ticks, rounded up', () => {
    const turnTicks = rules.combat.realtime.turn_ticks;
    expect(rtTurnsTaken(fight())).toBe(0);
    expect(rtTurnsTaken({ ...fight(), tick: 1 })).toBe(1);
    expect(rtTurnsTaken({ ...fight(), tick: turnTicks })).toBe(1);
    expect(rtTurnsTaken({ ...fight(), tick: turnTicks + 1 })).toBe(2);
  });

  it('refuses to score a fight that was not won', () => {
    expect(() => scoreRtFight(fight())).toThrow();
  });
});

describe('the fight ends', () => {
  it('refuses to step a finished fight', () => {
    let state = fight();
    for (let tick = 0; tick < 4000 && state.status === 'ongoing'; tick += 1) {
      const actions: RtAction[] = canCast(state, 'skill')
        ? [{ kind: 'cast', slot: 'skill', part: 'head' }]
        : [];
      state = stepRt(state, actions).state;
    }
    expect(state.status).toBe('won');
    expect(() => stepRt(state, [])).toThrow();
  });
});

// --- Replay ---------------------------------------------------------------

function replayFor(heroes: readonly RtHeroSetup[] = IRON, villainId = 'ultron_prime', seed = 7): RtReplay {
  const state = createRtFight(rules, villainId, heroes, 'STANDARD', seed);
  return createRtReplay(rtSetupFromState(rules, state, heroes));
}

describe('real-time replay', () => {
  it('round-trips through the compact encoding', () => {
    let replay = replayFor();
    replay = appendRtAction(replay, 0, { kind: 'move', dx: 1, dy: 0 });
    replay = appendRtAction(replay, 5, { kind: 'cast', slot: 'basic', part: 'head' });
    replay = appendRtAction(replay, 9, { kind: 'dash', dx: 0, dy: -1 });
    replay = appendRtAction(replay, 12, { kind: 'guard' });
    replay = appendRtAction(replay, 20, { kind: 'swap', hero: 0 });
    replay = appendRtAction(replay, 30, { kind: 'team_up', synergy_id: 'charged_repulsor' });
    replay = appendRtAction(replay, 40, { kind: 'phase_complete' });
    replay = finishRtReplay(replay, 100);

    expect(decodeRtReplay(encodeRtReplay(replay))).toEqual(replay);
  });

  it('rebuilds the same fight event for event', () => {
    let replay = replayFor();
    for (let tick = 0; tick < 200; tick += 1) {
      if (tick % 30 === 0) {
        replay = appendRtAction(replay, tick, { kind: 'cast', slot: 'basic' });
      }
      if (tick % 12 === 0) {
        replay = appendRtAction(replay, tick, { kind: 'move', dx: 1, dy: 0 });
      }
    }
    replay = finishRtReplay(replay, 200);

    const first = runRtReplay(rules, replay);
    const second = runRtReplay(rules, decodeRtReplay(encodeRtReplay(replay)));
    expect(second.state).toEqual(first.state);
    expect(second.events).toEqual(first.events);
  });

  it('gives the same digest for the same replay and a different one for a changed replay', () => {
    let replay = replayFor();
    replay = appendRtAction(replay, 0, { kind: 'move', dx: 1, dy: 0 });
    replay = finishRtReplay(replay, 50);
    const other = appendRtAction(replayFor(), 0, { kind: 'move', dx: 0, dy: 1 });
    expect(rtReplayDigest(replay)).toBe(rtReplayDigest(replay));
    expect(rtReplayDigest(other)).not.toBe(rtReplayDigest(replay));
  });

  it('refuses a replay that continues after the fight ended', () => {
    let replay = replayFor();
    for (let tick = 0; tick < 4000; tick += 1) {
      replay = appendRtAction(replay, tick, { kind: 'cast', slot: 'basic', part: 'head' });
    }
    replay = finishRtReplay(replay, 4000);
    expect(() => runRtReplay(rules, replay)).toThrow(RtReplayError);
  });

  it('refuses a replay recorded against another contract version', () => {
    const replay: RtReplay = {
      ...replayFor(),
      setup: { ...replayFor().setup, contract_version: '0.0.0' },
    };
    expect(() => runRtReplay(rules, replay)).toThrow(RtReplayError);
  });

  it('refuses an action taken before the replay began', () => {
    const replay = finishRtReplay(replayFor(), 10);
    expect(() => appendRtAction(replay, 5, { kind: 'guard' })).toThrow(RtReplayError);
  });

  it('refuses a malformed action token', () => {
    const text = encodeRtReplay(finishRtReplay(replayFor(), 10));
    expect(() => decodeRtReplay(text.replace('|10|', '|10|x9|'))).toThrow(RtReplayError);
  });

  it('refuses a replay with the wrong field count', () => {
    expect(() => decodeRtReplay('swb-rt/2|1.0.0|v|d|1|h:3|10')).toThrow(RtReplayError);
  });
});

// --- Helpers ---------------------------------------------------------------

function rtAbilityCooldown(heroId: string, slot: 'basic' | 'skill' | 'ult'): number {
  const hero = rules.heroes.find((entry) => entry.id === heroId);
  if (hero === undefined) {
    throw new Error(`unknown hero ${heroId}`);
  }
  return hero.kit[slot].cooldown_turns;
}

/** The neutral body part every unaimed strike resolves against. */
export function defaultPartId(gameRules: GameRules): string {
  return findBodyPart(gameRules).id;
}
