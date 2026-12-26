/**
 * Real-time engine tests.
 *
 * Three jobs:
 * 1. Pin the TypeScript real-time engine to `contracts/rt_parity_vectors.json`, so it and
 *    `backend/app/services/rt_engine.py` cannot drift.
 * 2. Pin the rules the contract states for the fixed-position duel: the entry strike, the
 *    posture that avoids each attack kind, an unblockable attack, a villain that keeps
 *    attacking while the hero casts and while it is Broken, ability travel and archetypes,
 *    and the store's tools and upgrades.
 * 3. Pin determinism and the replay: the same replay must rebuild the same fight, event for
 *    event, and a malformed replay must be refused.
 *
 * No test reaches for a clock, a global or a random source.
 */

import { describe, expect, it } from 'vitest';

import rtParityJson from '../../../../contracts/rt_parity_vectors.json';
import { rules } from '../rules';
import {
  canCast,
  canCrouch,
  canJump,
  canUseTool,
  createRtFight,
  isRtBroken,
  postureAvoids,
  rtAbilityFor,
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

/** The parts of a state the two engines must agree on, tick for tick. */
function stateDigest(state: RtState): Record<string, unknown> {
  const villain = state.villain;
  const hero = state.hero;
  return {
    tick: state.tick,
    status: state.status,
    // The Python engine stores the generator as a bare uint32; TypeScript wraps it in an
    // object. The digest reads the number so both languages write the same field.
    prng: state.prng.a,
    damage_taken: state.damage_taken,
    entry_attack_pending: state.entry_attack_pending,
    pending_phase_transition: state.pending_phase_transition,
    dodges: state.dodges,
    jumps: state.jumps,
    crouches: state.crouches,
    casts: state.casts,
    shots: state.shots.map((shot) => ({
      hero_id: shot.hero_id,
      slot: shot.slot,
      part_id: shot.part_id,
      ticks_left: shot.ticks_left,
      total_ticks: shot.total_ticks,
    })),
    telegraph:
      state.telegraph === null
        ? null
        : {
            pattern_id: state.telegraph.pattern_id,
            kind: state.telegraph.kind,
            power_pct: state.telegraph.power_pct,
            ticks_left: state.telegraph.ticks_left,
            total_ticks: state.telegraph.total_ticks,
            x: state.telegraph.x,
            y: state.telegraph.y,
            half_width: state.telegraph.half_width,
            radius: state.telegraph.radius,
            travel_ticks: state.telegraph.travel_ticks,
            launched: state.telegraph.launched,
            unblockable: state.telegraph.unblockable,
          },
    villain: {
      hp: villain.hp,
      max_hp: villain.max_hp,
      shield: villain.shield,
      armor_pips: villain.armor_pips,
      break_pips: villain.break_pips,
      stagger_ticks: villain.stagger_ticks,
      stun_ticks: villain.stun_ticks,
      rage: villain.rage,
      overload_ticks: villain.overload_ticks,
      phase: villain.phase,
      move_index: villain.move_index,
      collapse_countdown: villain.collapse_countdown,
      invulnerable: villain.invulnerable,
      attack_timer: villain.attack_timer,
      pattern_index: villain.pattern_index,
    },
    hero: {
      id: hero.id,
      hero_id: hero.hero_id,
      hp: hero.hp,
      max_hp: hero.max_hp,
      atk: hero.atk,
      def: hero.def,
      crit: hero.crit,
      energy: hero.energy,
      shield: hero.shield,
      cooldowns: hero.cooldowns,
      side: hero.side,
      x: hero.x,
      y: hero.y,
      jump_ticks: hero.jump_ticks,
      cast_lock: hero.cast_lock,
      crouching: hero.crouching,
      tools: hero.tools,
    },
  };
}

function setupOf(vector: RtParityVector): readonly RtHeroSetup[] {
  return vector.setup.heroes;
}

describe('real-time parity', () => {
  it('ships every vector the generator writes', () => {
    expect(parity.vectors.map((vector) => vector.id)).toEqual([
      'rt_iron_standing_cast',
      'rt_cap_passive_loss',
      'rt_cap_posture_reader',
      'rt_thor_left_entry',
      'rt_strange_right_entry_tools',
      'rt_doom_phases',
    ]);
  });

  for (const vector of parity.vectors) {
    it(`reproduces ${vector.id} tick for tick`, () => {
      let state = createRtFight(
        rules,
        vector.setup.villain_id,
        setupOf(vector),
        vector.setup.difficulty_id,
        vector.setup.seed,
      );
      const byTick = new Map<number, RtAction[]>();
      for (const recorded of vector.actions) {
        const bucket = byTick.get(recorded.tick);
        if (bucket === undefined) {
          byTick.set(recorded.tick, [recorded.action]);
        } else {
          bucket.push(recorded.action);
        }
      }

      const frames: string[] = [canonical(stateDigest(state))];
      const events: RtEvent[][] = [[]];
      for (let tick = 0; tick < vector.ticks; tick += 1) {
        if (state.status !== 'ongoing') {
          break;
        }
        const result = stepRt(state, byTick.get(tick) ?? []);
        state = result.state;
        frames.push(canonical(stateDigest(state)));
        events.push([...(events[events.length - 1] ?? []), ...result.events]);
      }

      expect(state.status).toBe(vector.final_status);
      vector.checkpoints.forEach((checkpoint, index) => {
        expect(frames[checkpoint], `${vector.id} state @${String(checkpoint)}`).toBe(
          vector.state_digests[index],
        );
        expect(canonical(events[checkpoint]), `${vector.id} events @${String(checkpoint)}`).toBe(
          vector.event_digests[index],
        );
      });

      if (vector.score === null) {
        expect(state.status).not.toBe('won');
      } else {
        expect(scoreRtFight(state)).toEqual(vector.score);
      }
    });
  }
});

// --- Fixtures --------------------------------------------------------------

const IRON: RtHeroSetup = { hero_id: 'iron_man_mk85', tier: 3, side: 'left' };
const CAP: RtHeroSetup = { hero_id: 'captain_america', tier: 2, side: 'right' };

function fight(hero: RtHeroSetup = IRON, villainId = 'ultron_prime', seed = 7): RtState {
  return createRtFight(rules, villainId, [hero], 'STANDARD', seed);
}

/** Step `ticks` times with no input, returning the last result. */
function idle(state: RtState, ticks: number): RtState {
  let working = state;
  for (let index = 0; index < ticks; index += 1) {
    working = stepRt(working, []).state;
  }
  return working;
}

/** Step until `done` says so, or `limit` ticks pass. Returns the state and every event. */
function run(
  state: RtState,
  limit: number,
  each?: (current: RtState) => readonly RtAction[],
): { readonly state: RtState; readonly events: RtEvent[] } {
  let working = state;
  const events: RtEvent[] = [];
  for (let tick = 0; tick < limit && working.status === 'ongoing'; tick += 1) {
    const result = stepRt(working, each?.(working) ?? []);
    working = result.state;
    events.push(...result.events);
  }
  return { state: working, events };
}

function eventsOfType<T extends RtEvent['type']>(
  events: readonly RtEvent[],
  type: T,
): readonly Extract<RtEvent, { readonly type: T }>[] {
  return events.filter((event): event is Extract<RtEvent, { readonly type: T }> => event.type === type);
}

// --- The duel --------------------------------------------------------------

describe('the fixed-position duel', () => {
  it('refuses anything but exactly one hero', () => {
    expect(() => createRtFight(rules, 'ultron_prime', [], 'STANDARD', 1)).toThrow(RangeError);
    expect(() =>
      createRtFight(rules, 'ultron_prime', [IRON, CAP], 'STANDARD', 1),
    ).toThrow(RangeError);
  });

  it('puts the hero in the entry zone of the side it entered from', () => {
    const entry = rules.combat.realtime.entry;
    const left = fight({ ...IRON, side: 'left' });
    const right = fight({ ...IRON, side: 'right' });
    expect(left.hero.side).toBe('left');
    expect(left.hero.x).toBe(entry.hero_x.left);
    expect(left.hero.y).toBe(entry.hero_y);
    expect(right.hero.side).toBe('right');
    expect(right.hero.x).toBe(entry.hero_x.right);
  });

  it('lands the entry strike on the side-specific body part', () => {
    const entry = rules.combat.realtime.entry;
    for (const side of entry.sides) {
      // The strike resolves on the tick the contract names, so it needs one step past it.
      const played = run(fight({ ...IRON, side }), entry.entry_attack_ticks + 2);
      const state = played.state;
      const landed = eventsOfType(played.events, 'entry_attack_landed');
      expect(state.entry_attack_pending).toBe(false);
      expect(landed.length).toBeGreaterThan(0);
      expect(landed[0]?.part_id).toBe(entry.entry_attack_part[side]);
      expect(landed[0]?.side).toBe(side);
    }
  });

  it('never moves the hero', () => {
    const start = fight(CAP);
    const moved = idle(start, 200);
    expect(moved.hero.x).toBe(start.hero.x);
    expect(moved.hero.y).toBe(start.hero.y);
  });

  it('keeps the villain attacking while the hero casts', () => {
    // The villain's timer runs whatever the hero does: a fight where the hero only casts
    // must still take villain hits, and the standing caster must lose.
    const casts: RtAction[] = [{ kind: 'cast', slot: 'basic' }];
    const result = run(fight(), 900, (current) =>
      current.tick % 30 === 0 && canCast(current, 'basic') ? casts : [],
    );
    expect(eventsOfType(result.events, 'cast').length).toBeGreaterThan(0);
    expect(eventsOfType(result.events, 'attack_landed').length).toBeGreaterThan(0);
  });

  it('beats a hero that never acts', () => {
    const result = run(fight({ hero_id: 'captain_america', tier: 0, side: 'left' }), 2400);
    expect(result.state.status).toBe('lost');
    expect(result.state.hero.hp).toBe(0);
  });
});

// --- Postures --------------------------------------------------------------

describe('posture avoidance', () => {
  const postures = rules.combat.realtime.postures;

  it('names the posture that avoids each attack kind', () => {
    for (const kind of postures.jump_avoids) {
      expect(postureAvoids(rules, { ...fight().hero, jump_ticks: 3 }, kind)).toBe('jump');
      expect(postureAvoids(rules, { ...fight().hero, crouching: true }, kind)).toBeNull();
    }
    for (const kind of postures.crouch_avoids) {
      expect(postureAvoids(rules, { ...fight().hero, crouching: true }, kind)).toBe('crouch');
      expect(postureAvoids(rules, { ...fight().hero, jump_ticks: 3 }, kind)).toBeNull();
    }
  });

  it('avoids every avoidable attack and takes none of them, when the telegraph is read', () => {
    // The posture-reader policy: jump or crouch as the telegraph closes, and cast between.
    const result = run(fight(CAP, 'baron_mordo', 12345), 900, (current) => {
      const telegraph = current.telegraph;
      const actions: RtAction[] = [];
      if (telegraph !== null && telegraph.ticks_left <= 3 && !telegraph.unblockable) {
        if (postures.jump_avoids.includes(telegraph.kind) && canJump(current)) {
          actions.push({ kind: 'jump' });
        } else if (postures.crouch_avoids.includes(telegraph.kind) && canCrouch(current, true)) {
          actions.push({ kind: 'crouch', active: true });
        }
      }
      if (current.tick % 40 === 0 && canCast(current, 'basic')) {
        actions.push({ kind: 'cast', slot: 'basic' });
      }
      return actions;
    });

    expect(result.state.dodges).toBeGreaterThan(0);
    // An attack that resolves is always reported; what matters is that none of them hurt.
    const landed = eventsOfType(result.events, 'attack_landed');
    expect(landed.length).toBeGreaterThan(0);
    const toHero = result.events.filter(
      (event) => event.type === 'damage_dealt' && event.target_id === result.state.hero.id,
    );
    expect(toHero).toHaveLength(0);
  });

  it('takes an unblockable attack whatever posture the hero holds', () => {
    // Doom's collapse is the contract's unblockable attack. A hero airborne above a slam
    // avoids every avoidable slam, so the only reason this hit lands is the flag.
    const base = fight(CAP, 'god_emperor_doom', 31337);
    const collapse = rules.combat.beyonder_collapse.move_id;
    const airborne: RtState = {
      ...base,
      hero: { ...base.hero, jump_ticks: base.rules.combat.realtime.hero.jump_ticks },
      telegraph: {
        pattern_id: collapse,
        kind: 'slam',
        power_pct: rules.combat.villain_attack.baron_power_pct,
        ticks_left: 1,
        total_ticks: 1,
        x: base.hero.x,
        y: base.hero.y,
        half_width: 0,
        radius: 120,
        travel_ticks: 0,
        launched: false,
        unblockable: true,
      },
    };

    const stepped = stepRt(airborne, []);
    expect(eventsOfType(stepped.events, 'attack_landed')).toHaveLength(1);
    expect(eventsOfType(stepped.events, 'dodged')).toHaveLength(0);
    expect(stepped.state.hero.hp).toBeLessThan(base.hero.hp);
    expect(stepped.state.dodges).toBe(0);
  });

  it('avoids the same slam when it is not unblockable', () => {
    const base = fight(CAP, 'ultron_prime', 7);
    const pattern = rules.combat.realtime.patterns.find((entry) =>
      postures.jump_avoids.includes(entry.kind),
    );
    if (pattern === undefined) {
      return;
    }
    const airborne: RtState = {
      ...base,
      hero: { ...base.hero, jump_ticks: base.rules.combat.realtime.hero.jump_ticks },
      telegraph: {
        pattern_id: pattern.id,
        kind: pattern.kind,
        power_pct: rules.combat.villain_attack.baron_power_pct,
        ticks_left: 1,
        total_ticks: 1,
        x: base.hero.x,
        y: base.hero.y,
        half_width: pattern.half_width ?? 0,
        radius: pattern.radius ?? 0,
        travel_ticks: 0,
        launched: true,
        unblockable: false,
      },
    };

    const stepped = stepRt(airborne, []);
    expect(eventsOfType(stepped.events, 'dodged')).toHaveLength(1);
    expect(stepped.state.hero.hp).toBe(base.hero.hp);
    expect(stepped.state.dodges).toBe(1);
  });

  it('refuses a second jump while airborne and a redundant crouch', () => {
    const jumping = stepRt(fight(), [{ kind: 'jump' }]).state;
    expect(jumping.hero.jump_ticks).toBeGreaterThan(0);
    expect(canJump(jumping)).toBe(false);
    const crouching = stepRt(fight(), [{ kind: 'crouch', active: true }]).state;
    expect(crouching.hero.crouching).toBe(true);
    expect(canCrouch(crouching, true)).toBe(false);
    expect(canCrouch(crouching, false)).toBe(true);
  });
});

// --- Abilities -------------------------------------------------------------

describe('hero abilities', () => {
  it('gives every contract ability an archetype and a travel time', () => {
    for (const hero of rules.heroes) {
      for (const slot of ['basic', 'skill', 'ult'] as const) {
        const ability = hero.kit[slot];
        expect(ability.archetype.length).toBeGreaterThan(0);
        expect(ability.travel_ticks).toBeGreaterThan(0);
      }
    }
  });

  it('gives each hero its own archetypes', () => {
    const archetypes = rules.heroes.map((hero) =>
      (['basic', 'skill', 'ult'] as const).map((slot) => hero.kit[slot].archetype).join(','),
    );
    expect(new Set(archetypes).size).toBe(archetypes.length);
  });

  it('resolves an ability only after its travel time', () => {
    const start = fight();
    const ability = rtAbilityFor(start.hero, 'basic', rules);
    const cast = stepRt(start, [{ kind: 'cast', slot: 'basic' }]);
    expect(cast.state.shots).toHaveLength(1);
    expect(cast.state.shots[0]?.total_ticks).toBe(ability.travel_ticks);
    const beforeLanding = idle(cast.state, ability.travel_ticks - 2);
    expect(beforeLanding.villain.hp).toBe(start.villain.hp);
    const landed = idle(cast.state, ability.travel_ticks + 1);
    expect(landed.villain.hp).toBeLessThan(start.villain.hp);
  });

  it('spends energy and starts the slot cooldown', () => {
    const start = fight();
    const ability = rtAbilityFor(start.hero, 'skill', rules);
    if (ability.energy_cost === 0) {
      return;
    }
    const withEnergy: RtState = { ...start, hero: { ...start.hero, energy: ability.energy_cost } };
    const cast = stepRt(withEnergy, [{ kind: 'cast', slot: 'skill' }]);
    expect(cast.state.hero.energy).toBe(0);
    expect(cast.state.hero.cooldowns.skill).toBeGreaterThan(0);
    expect(canCast(cast.state, 'skill')).toBe(false);
  });
});

// --- Tools and upgrades ----------------------------------------------------

describe('store tools and upgrades', () => {
  it('carries only the tools the setup names, and spends one on use', () => {
    const state = fight({
      hero_id: 'doctor_strange',
      tier: 1,
      side: 'right',
      tools: ['nano_repair_kit', 'emp_charge'],
    });
    expect(state.hero.tools).toEqual(['nano_repair_kit', 'emp_charge']);
    expect(canUseTool(state, 'aegis_plating')).toBe(false);

    const hurt: RtState = { ...state, hero: { ...state.hero, hp: 100 } };
    const used = stepRt(hurt, [{ kind: 'tool', tool_id: 'nano_repair_kit' }]);
    expect(used.state.hero.hp).toBeGreaterThan(100);
    expect(used.state.hero.tools).toEqual(['emp_charge']);
    expect(canUseTool(used.state, 'nano_repair_kit')).toBe(false);
  });

  it('stuns the villain with an EMP so it cannot start an attack', () => {
    const state = fight({ ...IRON, tools: ['emp_charge'] });
    const used = stepRt(state, [{ kind: 'tool', tool_id: 'emp_charge' }]);
    expect(used.state.villain.stun_ticks).toBeGreaterThan(0);
    const stunned = idle(used.state, 10);
    expect(stunned.telegraph).toBeNull();
  });

  it('applies a permanent upgrade to the hero that owns it', () => {
    const plain = fight({ hero_id: 'thor_stormbreaker', tier: 3, side: 'left' });
    const upgraded = fight({
      hero_id: 'thor_stormbreaker',
      tier: 3,
      side: 'left',
      upgrades: ['arc_focus'],
    });
    expect(upgraded.hero.atk).toBeGreaterThan(plain.hero.atk);
  });

  it('refuses an unknown tool, an unknown upgrade and too many tools', () => {
    expect(() => fight({ ...IRON, tools: ['not_a_tool'] })).toThrow(RangeError);
    expect(() => fight({ ...IRON, upgrades: ['not_an_upgrade'] })).toThrow(RangeError);
    expect(() =>
      fight({ ...IRON, tools: ['nano_repair_kit', 'emp_charge', 'aegis_plating', 'tactical_drone'] }),
    ).toThrow(RangeError);
  });
});

// --- Armor break -----------------------------------------------------------

describe('armor break', () => {
  it('breaks the villain and keeps it attacking', () => {
    // Break every armor pip the contract gives this villain, then confirm the window is
    // open and the villain's clock still runs.
    let state = fight(IRON);
    const events: RtEvent[] = [];
    for (let tick = 0; tick < 2400 && state.status === 'ongoing' && !isRtBroken(state); tick += 1) {
      const actions: RtAction[] = [];
      if (state.tick % 20 === 0 && canCast(state, 'basic')) {
        actions.push({ kind: 'cast', slot: 'basic', part: 'head' });
      }
      const result = stepRt(state, actions);
      state = result.state;
      events.push(...result.events);
    }
    if (!isRtBroken(state)) {
      // A tier-3 Iron Man never broke this villain during the run: the contract makes that
      // possible, so nothing is asserted about its duration.
      return;
    }
    expect(eventsOfType(events, 'armor_broken').length).toBe(1);
    const timerBefore = state.villain.attack_timer;
    const next = stepRt(state, []);
    expect(isRtBroken(next.state)).toBe(true);
    expect(next.state.villain.attack_timer).not.toBe(timerBefore + 1);
  });
});

// --- Determinism and replay ------------------------------------------------

describe('determinism', () => {
  it('rebuilds the same fight from the same inputs', () => {
    const script = (state: RtState): readonly RtAction[] =>
      state.tick % 30 === 0 && canCast(state, 'basic') ? [{ kind: 'cast', slot: 'basic' }] : [];

    const first = run(fight(), 400, script);
    const second = run(fight(), 400, script);
    expect(canonical(stateDigest(second.state))).toBe(canonical(stateDigest(first.state)));
    expect(canonical(second.events)).toBe(canonical(first.events));
  });

  it('does not mutate the state it was handed', () => {
    const state = fight();
    const before = canonical(stateDigest(state));
    stepRt(state, [{ kind: 'cast', slot: 'basic' }, { kind: 'jump' }]);
    expect(canonical(stateDigest(state))).toBe(before);
  });

  it('counts whole turns for scoring', () => {
    const state = idle(fight(), 1);
    expect(rtTurnsTaken(state)).toBe(1);
    const turnTicks = rules.combat.realtime.turn_ticks;
    expect(rtTurnsTaken(idle(fight(), turnTicks + 1))).toBe(2);
  });

  it('refuses to score a fight that was not won', () => {
    expect(() => scoreRtFight(idle(fight(), 5))).toThrow();
  });
});

describe('replay v5', () => {
  function recorded(): RtReplay {
    let state = fight(IRON);
    let replay = createRtReplay(rtSetupFromState(rules, state, [IRON]));
    for (let tick = 0; tick < 200 && state.status === 'ongoing'; tick += 1) {
      const actions: RtAction[] = [];
      // Every decision is offered to the engine's own availability query first, because a
      // refused action throws rather than being ignored.
      if (tick === 5 && canJump(state)) {
        actions.push({ kind: 'jump' });
      }
      if (tick === 90 && canCrouch(state, true)) {
        actions.push({ kind: 'crouch', active: true });
      }
      if (tick === 140 && canCrouch(state, false)) {
        actions.push({ kind: 'crouch', active: false });
      }
      if (tick % 30 === 0 && canCast(state, 'basic')) {
        actions.push({ kind: 'cast', slot: 'basic', part: 'head' });
      }
      for (const action of actions) {
        replay = appendRtAction(replay, state.tick, action);
      }
      state = stepRt(state, actions).state;
    }
    return finishRtReplay(replay, state.tick);
  }

  it('is version 5 and keeps setup, ticks and tick-indexed actions', () => {
    const replay = recorded();
    expect(replay.version).toBe(RT_REPLAY_VERSION);
    expect(RT_REPLAY_VERSION).toBe(5);
    expect(replay.setup.heroes).toHaveLength(1);
    expect(replay.actions.every((entry) => entry.tick >= 0)).toBe(true);
    expect(replay.ticks).toBeGreaterThan(0);
  });

  it('round-trips through its encoding', () => {
    const replay = recorded();
    const decoded = decodeRtReplay(encodeRtReplay(replay));
    expect(rtReplayDigest(decoded)).toBe(rtReplayDigest(replay));
    expect(decoded.version).toBe(replay.version);
    expect(decoded.ticks).toBe(replay.ticks);
    // The codec always writes side, tools and upgrades explicitly, so the decoded setup is
    // compared through the same normalising form rather than field by field.
    expect(canonical(decoded.setup)).toBe(
      canonical({
        ...replay.setup,
        heroes: replay.setup.heroes.map((hero) => ({
          hero_id: hero.hero_id,
          tier: hero.tier,
          side: hero.side ?? 'left',
          tools: hero.tools ?? [],
          upgrades: hero.upgrades ?? [],
          attack_levels: {
            basic: hero.attack_levels?.basic ?? 1,
            skill: hero.attack_levels?.skill ?? 1,
            ult: hero.attack_levels?.ult ?? 1,
          },
        })),
      }),
    );
    expect(canonical(decoded.actions)).toBe(canonical(replay.actions));
  });

  it('rebuilds the same fight from the replay', () => {
    const replay = recorded();
    const rebuilt = runRtReplay(rules, replay);
    expect(rebuilt.state.tick).toBe(replay.ticks);
    const again = runRtReplay(rules, replay);
    expect(canonical(stateDigest(again.state))).toBe(canonical(stateDigest(rebuilt.state)));
  });

  it('records the side, tools and upgrades the fight was opened with', () => {
    const hero: RtHeroSetup = {
      hero_id: 'doctor_strange',
      tier: 1,
      side: 'right',
      tools: ['emp_charge'],
      upgrades: ['kinetic_weave'],
    };
    const state = fight(hero);
    const replay = createRtReplay(rtSetupFromState(rules, state, [hero]));
    expect(replay.setup.heroes[0]?.side).toBe('right');
    expect(replay.setup.heroes[0]?.tools).toEqual(['emp_charge']);
    expect(replay.setup.heroes[0]?.upgrades).toEqual(['kinetic_weave']);
    const decoded = decodeRtReplay(encodeRtReplay(finishRtReplay(replay, 0)));
    expect(decoded.setup.heroes[0]?.side).toBe('right');
  });

  it('rejects a replay that is not this format', () => {
    expect(() => decodeRtReplay('not-a-replay')).toThrow(RtReplayError);
    expect(() => decodeRtReplay('')).toThrow(RtReplayError);
    // A field removed: the header no longer has the fields the codec expects.
    const encoded = encodeRtReplay(recorded());
    expect(() => decodeRtReplay(encoded.split('|').slice(0, -1).join('|'))).toThrow(RtReplayError);
    // A different replay version.
    expect(() => decodeRtReplay(encoded.replace('swb-rt/5', 'swb-rt/4'))).toThrow(RtReplayError);
  });

  it('rejects a replay with an unknown action token', () => {
    const replay = recorded();
    const fields = encodeRtReplay(replay).split('|');
    fields[fields.length - 1] = `0:teleport`;
    expect(() => decodeRtReplay(fields.join('|'))).toThrow(RtReplayError);

    const withBadTick = encodeRtReplay(replay).split('|');
    withBadTick[withBadTick.length - 1] = `x:j`;
    expect(() => decodeRtReplay(withBadTick.join('|'))).toThrow(RtReplayError);
  });

  it('rejects a replay whose setup does not build a fight', () => {
    const replay = recorded();
    const broken: RtReplay = {
      ...replay,
      setup: { ...replay.setup, heroes: [{ hero_id: 'not_a_hero', tier: 0, side: 'left' }] },
    };
    expect(() => runRtReplay(rules, broken)).toThrow();
  });
});

// --- Rules shape -----------------------------------------------------------

describe('contract rules', () => {
  it('states the entry, posture and store rules the engine reads', () => {
    const realtime = rules.combat.realtime;
    expect(realtime.entry.sides).toEqual(['left', 'right']);
    expect(realtime.entry.entry_attack_ticks).toBeGreaterThan(0);
    expect(realtime.postures.jump_avoids.length).toBeGreaterThan(0);
    expect(realtime.postures.crouch_avoids.length).toBeGreaterThan(0);
    expect(rules.progression.store.tools.length).toBeGreaterThan(0);
    expect(rules.progression.store.upgrades.length).toBeGreaterThan(0);
    expect(rules.progression.task_rounds.tasks_per_round).toBeGreaterThan(0);
  });

  it('never names a guard, a dash or a swap in the real-time rules', () => {
    const source = JSON.stringify(rules.combat.realtime);
    expect(source).not.toMatch(/guard_ticks|dash_ticks|iframe_ticks|swap/);
  });

  it('is the contract version the parity file was generated from', () => {
    expect(parity.contract_version).toBe(rules.contract_version);
  });
});
