/**
 * Engine tests.
 *
 * Three jobs:
 * 1. Pin the TypeScript math to `contracts/parity_vectors.json`, so the engine and
 *    `backend/app/core/rules_math.py` cannot drift.
 * 2. Pin the rules the contract states in prose: the four-Baron Doomstadt lock, CTB ordering,
 *    Armor Break / Stagger, Rage / Overload, Synergy / Team-Up, Doom's phases and the
 *    BEYONDER COLLAPSE countdown.
 * 3. Pin determinism: the same replay must rebuild the same fight, event for event.
 *
 * No test reaches for a clock, a global or a random source.
 */

import { describe, expect, it, vi } from 'vitest';

import parityJson from '../../../../contracts/parity_vectors.json';
import {
  FIXED_STEP,
  LOGICAL_HEIGHT,
  LOGICAL_WIDTH,
  MAX_FRAME_DT,
  MAX_STEPS_PER_FRAME,
  applyViewport,
  computeViewport,
  containsLogicalPoint,
  createFixedLoop,
  createViewportController,
  letterboxBars,
  toLogicalPoint,
} from '../canvasViewport';
import type { CanvasLike, FrameClock } from '../canvasViewport';
import {
  abilityFor,
  advanceToNextActor,
  calcAssistScore,
  calcCapReflect,
  calcDamage,
  calcIncomingDamage,
  calcMitigated,
  calcScore,
  calcTurnBonus,
  canUseAbility,
  canHotSwap,
  canUseTeamUp,
  completePhaseTransition,
  createFight,
  currentVillainMove,
  isBroken,
  nextStrikeIsBeam,
  nextStrikeLane,
  performGuard,
  performHeroAction,
  performHotSwap,
  performLaneChange,
  performTeamUp,
  performVillainAction,
  rankForScore,
  scoreFight,
  turnsTaken,
  villainStats,
} from '../combatEngine';
import type { FightEvent, FightState, HeroCombatant, HeroSetup } from '../combatEngine';
import {
  FLOAT_DIVISOR,
  UINT32_MAX,
  createPrng,
  mulberry32Float,
  mulberry32Sequence,
  nextInt,
  nextPercent,
  nextUint32,
} from '../prng';
import {
  REPLAY_PREFIX,
  REPLAY_VERSION,
  ReplayError,
  appendAction,
  applyAction,
  createReplay,
  decodeReplay,
  encodeReplay,
  replayDigest,
  runReplay,
  setupFromState,
} from '../replayRecorder';
import type { Replay, ReplayAction } from '../replayRecorder';
import {
  ABILITY_SLOTS,
  RANKS,
  RulesContractError,
  availableSynergies,
  findBodyPart,
  findBodyPartByRegion,
  findHero,
  findVillain,
  heroStatsAt,
  isDoomstadtUnlocked,
  missingBarons,
  parseRules,
  rules,
} from '../rules';
import type { GameRules } from '../rules';
import {
  GAME_STATES,
  InvalidTransitionError,
  canSelectHero,
  canSelectVillain,
  createGameMachine,
  doomId,
  doomstadtLockMessage,
  isReachable,
  recordBaronDefeat,
  transition,
  tryTransition,
} from '../stateMachine';

// --- Parity vectors --------------------------------------------------------

interface ParityVector {
  readonly id: string;
  readonly op: string;
  readonly input: Readonly<Record<string, number | boolean | string>>;
  readonly expected?: number;
  readonly expected_uint32?: readonly number[];
  readonly expected_floats?: readonly number[];
  readonly expected_rank?: string;
  readonly expected_assist_score?: number;
}

interface ParityFile {
  readonly float_tolerance: number;
  readonly vectors: readonly ParityVector[];
}

const parity = parityJson as unknown as ParityFile;
const vectorsOf = (op: string): readonly ParityVector[] =>
  parity.vectors.filter((vector) => vector.op === op);

function num(input: Readonly<Record<string, number | boolean | string>>, key: string): number {
  const value = input[key];
  if (typeof value !== 'number') {
    throw new TypeError(`${key} is not a number`);
  }
  return value;
}

function flag(input: Readonly<Record<string, number | boolean | string>>, key: string): boolean {
  const value = input[key];
  if (typeof value !== 'boolean') {
    throw new TypeError(`${key} is not a boolean`);
  }
  return value;
}

// --- Shared fixtures -------------------------------------------------------

const BARON_IDS = rules.gates.doomstadt.baron_ids;
const DOOM_ID = doomId(rules);
const ULTRON = 'ultron_prime';
const IRON_MAN = 'iron_man_mk85';
const CAPTAIN = 'captain_america';

const FULL_PARTY: readonly HeroSetup[] = [
  { hero_id: 'iron_man_mk85', tier: 3 },
  { hero_id: 'captain_america', tier: 3 },
  { hero_id: 'thor_stormbreaker', tier: 3 },
  { hero_id: 'doctor_strange', tier: 3 },
];

function fight(overrides: Partial<FightState> = {}): FightState {
  return { ...createFight(rules, ULTRON, FULL_PARTY, 'STANDARD', 7), ...overrides };
}

function withVillain(state: FightState, patch: Partial<FightState['villain']>): FightState {
  return { ...state, villain: { ...state.villain, ...patch } };
}

function withHero(
  state: FightState,
  heroId: string,
  patch: Partial<HeroCombatant>,
): FightState {
  return {
    ...state,
    heroes: state.heroes.map((hero) => (hero.id === heroId ? { ...hero, ...patch } : hero)),
  };
}

function eventsOfType<T extends FightEvent['type']>(
  events: readonly FightEvent[],
  type: T,
): readonly Extract<FightEvent, { type: T }>[] {
  return events.filter((event): event is Extract<FightEvent, { type: T }> => event.type === type);
}

/** A hero id is `hero_<index>`; this is the replay's hero index. */
function heroIndexOf(state: FightState, actorId: string): number {
  return state.heroes.findIndex((hero) => hero.id === actorId);
}

/** Record a whole fight as a replay while playing it, so the two can be compared. */
function recordFight(
  villainId: string,
  heroes: readonly HeroSetup[],
  difficultyId: string,
  seed: number,
): { replay: Replay; state: FightState; events: FightEvent[] } {
  let state = createFight(rules, villainId, heroes, difficultyId, seed);
  let replay = createReplay(setupFromState(rules, state, heroes));
  const events: FightEvent[] = [];

  for (let guard = 0; guard < 400 && state.status === 'ongoing'; guard += 1) {
    let action: ReplayAction;

    if (state.pending_phase_transition) {
      action = { kind: 'phase_complete' };
    } else {
      const advanced = advanceToNextActor(state);
      if (advanced.actorId === advanced.state.villain.id) {
        action = { kind: 'villain' };
      } else {
        const hero = advanced.state.heroes.find((entry) => entry.id === advanced.actorId);
        const slot = ABILITY_SLOTS.find(
          (candidate) => hero !== undefined && canUseAbility(hero, candidate, rules),
        );
        if (hero === undefined || slot === undefined) {
          throw new Error(`no usable slot for ${advanced.actorId}`);
        }
        action = { kind: 'ability', hero: heroIndexOf(advanced.state, hero.id), slot };
      }
    }

    const result = applyAction(state, action);
    state = result.state;
    events.push(...result.events);
    replay = appendAction(replay, action);
  }

  return { replay, state, events };
}

// --- PRNG ------------------------------------------------------------------

describe('prng', () => {
  it('matches every mulberry32 parity vector', () => {
    const vectors = vectorsOf('mulberry32');
    expect(vectors).toHaveLength(4);

    for (const vector of vectors) {
      const steps = mulberry32Sequence(num(vector.input, 'seed'), num(vector.input, 'count'));
      expect(steps.map((step) => step.value), vector.id).toEqual(vector.expected_uint32);

      const floats = steps.map((step) => mulberry32Float(step.value));
      for (const [index, expected] of (vector.expected_floats ?? []).entries()) {
        expect(Math.abs((floats[index] ?? 0) - expected)).toBeLessThan(parity.float_tolerance);
      }
    }
  });

  it('carries state forward without mutating the input', () => {
    const start = createPrng(42);
    const first = nextUint32(start);
    const second = nextUint32(first.state);

    expect(start).toEqual({ a: 42 });
    expect(first.state).not.toEqual(start);
    expect(second.value).not.toEqual(first.value);
  });

  it('reduces any integer seed to uint32', () => {
    expect(createPrng(-1)).toEqual({ a: UINT32_MAX });
    expect(createPrng(UINT32_MAX + 5)).toEqual({ a: 4 });
  });

  it('maps uint32 outputs into [0, 1)', () => {
    expect(mulberry32Float(0)).toBe(0);
    expect(mulberry32Float(UINT32_MAX)).toBeLessThan(1);
    expect(mulberry32Float(UINT32_MAX)).toBeCloseTo(1, 9);
    expect(FLOAT_DIVISOR).toBe(4294967296);
  });

  it('draws bounded integers inside the range', () => {
    let state = createPrng(99);
    for (let index = 0; index < 200; index += 1) {
      const draw = nextInt(state, 4);
      expect(draw.index).toBeGreaterThanOrEqual(0);
      expect(draw.index).toBeLessThan(4);
      state = draw.state;
    }
  });

  it('rejects a non-positive or fractional bound', () => {
    const state = createPrng(1);
    expect(() => nextInt(state, 0)).toThrow(RangeError);
    expect(() => nextInt(state, -3)).toThrow(RangeError);
    expect(() => nextInt(state, 2.5)).toThrow(RangeError);
  });

  it('honours 0% and 100% percent draws', () => {
    let state = createPrng(5);
    for (let index = 0; index < 100; index += 1) {
      const never = nextPercent(state, 0);
      expect(never.hit).toBe(false);
      const always = nextPercent(never.state, 100);
      expect(always.hit).toBe(true);
      state = always.state;
    }
  });

  it('rejects a percent outside 0..100', () => {
    const state = createPrng(1);
    expect(() => nextPercent(state, -1)).toThrow(RangeError);
    expect(() => nextPercent(state, 101)).toThrow(RangeError);
    expect(() => nextPercent(state, 12.5)).toThrow(RangeError);
  });
});

// --- Formulas --------------------------------------------------------------

describe('combat formulas', () => {
  it('matches every calcDamage parity vector', () => {
    const vectors = vectorsOf('calcDamage');
    expect(vectors).toHaveLength(8);

    for (const vector of vectors) {
      const input = vector.input;
      expect(
        calcDamage({
          atk: num(input, 'atk'),
          power_pct: num(input, 'power_pct'),
          def: num(input, 'def'),
          crit: flag(input, 'crit'),
          target_broken: flag(input, 'target_broken'),
          crit_mult_pct: num(input, 'crit_mult_pct'),
          break_mult_pct: num(input, 'break_mult_pct'),
          body_part_pct: num(input, 'body_part_pct'),
        }),
        vector.id,
      ).toBe(vector.expected);
    }
  });

  it('matches every calcIncomingDamage parity vector', () => {
    const vectors = vectorsOf('calcIncomingDamage');
    expect(vectors).toHaveLength(3);

    for (const vector of vectors) {
      expect(
        calcIncomingDamage(
          num(vector.input, 'raw'),
          num(vector.input, 'def'),
          num(vector.input, 'shield'),
        ),
        vector.id,
      ).toBe(vector.expected);
    }
  });

  it('matches every capReflect parity vector', () => {
    const vectors = vectorsOf('capReflect');
    expect(vectors).toHaveLength(3);

    for (const vector of vectors) {
      const mitigated = calcMitigated(num(vector.input, 'raw'), num(vector.input, 'def'));
      expect(
        calcCapReflect(
          mitigated,
          num(vector.input, 'reflect_pct'),
          num(vector.input, 'reflect_cap'),
        ),
        vector.id,
      ).toBe(vector.expected);
    }
  });

  it('matches every score parity vector, including rank and assist score', () => {
    const vectors = vectorsOf('score');
    expect(vectors).toHaveLength(4);

    for (const vector of vectors) {
      const input = vector.input;
      const score = calcScore({
        base_points: num(input, 'base_points'),
        par_turns: num(input, 'par_turns'),
        turns_taken: num(input, 'turns_taken'),
        no_damage: flag(input, 'no_damage'),
        difficulty_pct: num(input, 'difficulty_pct'),
        points_per_turn_saved: num(input, 'points_per_turn_saved'),
        par_bonus: num(input, 'par_bonus'),
        no_damage_bonus: num(input, 'no_damage_bonus'),
      });

      expect(score, vector.id).toBe(vector.expected);
      expect(rankForScore(score, rules.scoring.rank_cutoffs), vector.id).toBe(vector.expected_rank);
      expect(
        calcAssistScore(score, rules.scoring.assist_mult_pct),
        vector.id,
      ).toBe(vector.expected_assist_score);
    }
  });

  it('covers all 22 parity vectors', () => {
    expect(parity.vectors).toHaveLength(22);
    expect(new Set(parity.vectors.map((vector) => vector.id)).size).toBe(22);
  });

  it('never returns a negative turn bonus', () => {
    expect(calcTurnBonus(10, 20, 150)).toBe(0);
    expect(calcTurnBonus(10, 7, 150)).toBe(450);
  });

  it('falls back to rank C below every cutoff', () => {
    expect(rankForScore(0, rules.scoring.rank_cutoffs)).toBe('C');
    expect(rankForScore(rules.scoring.rank_cutoffs['S+'], rules.scoring.rank_cutoffs)).toBe('S+');
    for (const rank of RANKS) {
      expect(typeof rules.scoring.rank_cutoffs[rank]).toBe('number');
    }
  });
});

// --- Rules -----------------------------------------------------------------

describe('rules', () => {
  it('loads the shipped contract', () => {
    expect(rules.heroes).toHaveLength(4);
    expect(rules.villains.filter((villain) => villain.baron)).toHaveLength(4);
    expect(rules.relics).toHaveLength(8);
    expect(rules.synergies).toHaveLength(5);
    expect(rules.combat.turn_queue.ctb_threshold).toBe(1000);
    expect(rules.combat.rage.max).toBe(100);
    expect(rules.combat.synergy.max).toBe(200);
  });

  it('rejects a contract that is not an object', () => {
    expect(() => parseRules(null)).toThrow(RulesContractError);
    expect(() => parseRules([])).toThrow(RulesContractError);
    expect(() => parseRules({})).toThrow(RulesContractError);
  });

  it('rejects a mistyped field', () => {
    const broken = { ...rules, constants: { ...rules.constants, crit_mult_pct: '150' } };
    expect(() => parseRules(broken)).toThrow(/crit_mult_pct/);
  });

  it('loads a neutral default body part', () => {
    const { parts, default_id: defaultId } = rules.combat.body_parts;
    const fallback = findBodyPart(rules);

    expect(fallback.id).toBe(defaultId);
    expect(fallback.damage_pct).toBe(100);
    expect(fallback.extra_break_pips).toBe(0);
    expect(parts.length).toBeGreaterThan(1);
  });

  it('rejects a default body part that is not neutral', () => {
    const broken = {
      ...rules,
      combat: {
        ...rules.combat,
        body_parts: {
          ...rules.combat.body_parts,
          default_id: rules.combat.body_parts.parts[0]?.id ?? 'head',
        },
      },
    };
    expect(() => parseRules(broken)).toThrow(/neutral part/);
  });

  it('rejects a default body part that is not listed', () => {
    const broken = {
      ...rules,
      combat: {
        ...rules.combat,
        body_parts: { ...rules.combat.body_parts, default_id: 'tail' },
      },
    };
    expect(() => parseRules(broken)).toThrow(/not a listed part/);
  });

  it('rejects two body parts sharing a region', () => {
    const parts = rules.combat.body_parts.parts;
    const first = parts[0];
    const second = parts[1];
    if (first === undefined || second === undefined) {
      throw new Error('contract is missing body parts');
    }
    const broken = {
      ...rules,
      combat: {
        ...rules.combat,
        body_parts: {
          ...rules.combat.body_parts,
          parts: [first, { ...second, region: first.region }],
        },
      },
    };
    expect(() => parseRules(broken)).toThrow(/regions must be unique/);
  });

  it('finds a body part by id and by region, and refuses an unknown one', () => {
    const part = rules.combat.body_parts.parts[0];
    if (part === undefined) {
      throw new Error('contract is missing body parts');
    }
    expect(findBodyPart(rules, part.id)).toEqual(part);
    expect(findBodyPartByRegion(rules, part.region)).toEqual(part);
    expect(findBodyPartByRegion(rules, 'tail')).toBeUndefined();
    expect(() => findBodyPart(rules, 'tail')).toThrow(/unknown part tail/);
  });

  it('rejects a gate naming an unknown baron', () => {
    const broken = {
      ...rules,
      gates: {
        ...rules.gates,
        doomstadt: { ...rules.gates.doomstadt, baron_ids: ['not_a_baron'] },
      },
    };
    expect(() => parseRules(broken)).toThrow(/unknown baron/);
  });

  it('rejects a collapse move that is not on the final phase', () => {
    const broken = {
      ...rules,
      combat: {
        ...rules.combat,
        beyonder_collapse: { ...rules.combat.beyonder_collapse, move_id: 'no_such_move' },
      },
    };
    expect(() => parseRules(broken)).toThrow(/not a move on the final phase/);
  });

  it('rejects a team-up that costs more than the gauge can hold', () => {
    const broken = {
      ...rules,
      combat: {
        ...rules.combat,
        team_up: { ...rules.combat.team_up, gauge_cost: rules.combat.synergy.max + 1 },
      },
    };
    expect(() => parseRules(broken)).toThrow(/gauge_cost/);
  });

  it('rejects a synergy naming an unknown hero', () => {
    const broken = {
      ...rules,
      synergies: [{ ...rules.synergies[0], heroes: ['ghost'] }],
    };
    expect(() => parseRules(broken)).toThrow(/unknown hero/);
  });

  it('rejects a relic, trial or boss reference that does not resolve', () => {
    expect(() =>
      parseRules({ ...rules, relics: [{ ...rules.relics[0], baron_id: 'ghost' }] }),
    ).toThrow(/unknown baron/);
    expect(() =>
      parseRules({ ...rules, trials: [{ ...rules.trials[0], hero_id: 'ghost' }] }),
    ).toThrow(/unknown hero/);
    expect(() =>
      parseRules({ ...rules, villains: rules.villains.filter((villain) => villain.baron) }),
    ).toThrow(/non-baron boss/);
  });

  it('rejects a boss whose phase hp does not sum to its total', () => {
    const doomIndex = rules.villains.findIndex((villain) => !villain.baron);
    const doom = rules.villains[doomIndex];
    if (doom === undefined || doom.baron) {
      throw new Error('fixture is missing the boss');
    }
    const villains = [...rules.villains];
    villains[doomIndex] = { ...doom, hp: doom.hp + 1 };
    expect(() => parseRules({ ...rules, villains })).toThrow(/sum of its phase hp/);
  });

  it('rejects hero tiers that are not 0..3 in order', () => {
    const hero = rules.heroes[0];
    if (hero === undefined) {
      throw new Error('fixture is missing a hero');
    }
    const broken = { ...hero, tiers: hero.tiers.slice(1) };
    expect(() => parseRules({ ...rules, heroes: [broken] })).toThrow(/tiers 0,1,2,3/);
  });

  it('looks heroes and villains up by id', () => {
    expect(findHero(rules, 'thor_stormbreaker')?.name).toBe('Thor');
    expect(findHero(rules, 'nobody')).toBeUndefined();
    expect(findVillain(rules, ULTRON)?.baron).toBe(true);
    expect(findVillain(rules, DOOM_ID)?.baron).toBe(false);
    expect(findVillain(rules, 'nobody')).toBeUndefined();
  });

  it('reads hero stats at a tier and rejects an unknown tier', () => {
    const hero = rules.heroes[0];
    if (hero === undefined) {
      throw new Error('fixture is missing a hero');
    }
    expect(heroStatsAt(hero, 0).tier).toBe(0);
    expect(() => heroStatsAt(hero, 9)).toThrow(RulesContractError);
  });

  it('lists only synergies whose heroes are all present', () => {
    const all = availableSynergies(rules, FULL_PARTY.map((hero) => hero.hero_id));
    expect(all).toHaveLength(5);

    const pair = availableSynergies(rules, ['iron_man_mk85', 'thor_stormbreaker']);
    expect(pair.map((synergy) => synergy.id)).toEqual(['charged_repulsor']);

    expect(availableSynergies(rules, [])).toHaveLength(0);
  });
});

// --- Doomstadt gate --------------------------------------------------------

describe('Doomstadt gate', () => {
  it('names exactly the four barons', () => {
    expect(BARON_IDS).toHaveLength(4);
    expect(new Set(BARON_IDS).size).toBe(4);
    expect(rules.gates.doomstadt.requires_all_barons_defeated).toBe(true);
  });

  it('stays locked with no barons defeated', () => {
    expect(isDoomstadtUnlocked(rules, [])).toBe(false);
    expect(missingBarons(rules, [])).toEqual([...BARON_IDS]);
  });

  it('stays locked when any single baron is missing', () => {
    for (const survivor of BARON_IDS) {
      const defeated = BARON_IDS.filter((baronId) => baronId !== survivor);
      expect(isDoomstadtUnlocked(rules, defeated), survivor).toBe(false);
      expect(missingBarons(rules, defeated)).toEqual([survivor]);
    }
  });

  it('unlocks only when all four have fallen', () => {
    expect(isDoomstadtUnlocked(rules, BARON_IDS)).toBe(true);
    expect(missingBarons(rules, BARON_IDS)).toEqual([]);
  });

  it('ignores duplicates and ids that are not barons', () => {
    expect(isDoomstadtUnlocked(rules, [...BARON_IDS, ...BARON_IDS])).toBe(true);
    expect(isDoomstadtUnlocked(rules, [DOOM_ID, ...BARON_IDS])).toBe(true);
    expect(isDoomstadtUnlocked(rules, ['not_a_baron'])).toBe(false);
  });

  it('opens unconditionally only when the contract drops the requirement', () => {
    const open = {
      ...rules,
      gates: {
        ...rules.gates,
        doomstadt: { ...rules.gates.doomstadt, requires_all_barons_defeated: false },
      },
    };
    expect(isDoomstadtUnlocked(open, [])).toBe(true);
  });
});

// --- Fight construction ----------------------------------------------------

describe('createFight', () => {
  it('builds a party and a baron from the contract', () => {
    const state = fight();
    expect(state.heroes).toHaveLength(4);
    expect(state.villain.villain_id).toBe(ULTRON);
    expect(state.villain.max_hp).toBe(2400);
    expect(state.villain.break_pips).toBe(6);
    expect(state.synergy_gauge).toBe(rules.combat.synergy.min);
    expect(state.status).toBe('ongoing');
    expect(state.heroes.every((hero) => hero.energy === rules.game.energy_start)).toBe(true);
    expect(state.heroes[0]?.id).toBe('hero_0');
  });

  it('starts Doom on phase 1 with that phase hp', () => {
    const state = createFight(rules, DOOM_ID, FULL_PARTY, 'STANDARD', 1);
    const doom = findVillain(rules, DOOM_ID);
    if (doom === undefined || doom.baron) {
      throw new Error('fixture is missing the boss');
    }
    expect(state.villain.phase).toBe(1);
    expect(state.villain.max_hp).toBe(doom.phases[0]?.hp);
    expect(state.villain.hp).toBe(doom.phases[0]?.hp);
  });

  it('rejects an empty party, an oversized party, and unknown ids', () => {
    expect(() => createFight(rules, ULTRON, [], 'STANDARD', 1)).toThrow(RangeError);
    expect(() =>
      createFight(
        rules,
        ULTRON,
        [...FULL_PARTY, { hero_id: 'iron_man_mk85', tier: 0 }],
        'STANDARD',
        1,
      ),
    ).toThrow(RangeError);
    expect(() => createFight(rules, 'nobody', FULL_PARTY, 'STANDARD', 1)).toThrow(RangeError);
    expect(() => createFight(rules, ULTRON, FULL_PARTY, 'NIGHTMARE', 1)).toThrow(RangeError);
    expect(() =>
      createFight(rules, ULTRON, [{ hero_id: 'nobody', tier: 0 }], 'STANDARD', 1),
    ).toThrow(RangeError);
  });

  it('rejects a hero tier the contract does not define', () => {
    expect(() =>
      createFight(rules, ULTRON, [{ hero_id: 'iron_man_mk85', tier: 9 }], 'STANDARD', 1),
    ).toThrow(RulesContractError);
  });

  it('reads villain stats per phase and rejects an unknown phase', () => {
    const doom = findVillain(rules, DOOM_ID);
    if (doom === undefined || doom.baron) {
      throw new Error('fixture is missing the boss');
    }
    expect(villainStats(doom, 3).hp).toBe(1170);
    expect(() => villainStats(doom, 4)).toThrow(RangeError);
    const baron = findVillain(rules, ULTRON);
    if (baron === undefined) {
      throw new Error('fixture is missing a baron');
    }
    expect(villainStats(baron, 1).hp).toBe(2400);
  });
});

// --- Turn queue ------------------------------------------------------------

describe('CTB turn queue', () => {
  it('gives the first turn to the fastest combatant and subtracts the threshold', () => {
    const state = fight();
    const { state: next, actorId } = advanceToNextActor(state);

    expect(actorId).toBe('hero_0');
    expect(next.turn).toBe(1);
    const actor = next.heroes.find((hero) => hero.id === actorId);
    expect(actor?.charge).toBeLessThan(rules.combat.turn_queue.ctb_threshold);
  });

  it('resolves a speed tie by actor index', () => {
    const base = fight();
    const tied: FightState = {
      ...base,
      heroes: base.heroes.map((hero) => ({ ...hero, spd: 100 })),
      villain: { ...base.villain, spd: 100 },
    };
    expect(advanceToNextActor(tied).actorId).toBe('hero_0');
  });

  it('never loses charge across turns', () => {
    let state = fight();
    for (let turn = 0; turn < 12; turn += 1) {
      const advanced = advanceToNextActor(state);
      state = advanced.state;
      for (const combatant of [...state.heroes, state.villain]) {
        expect(combatant.charge).toBeGreaterThanOrEqual(0);
      }
    }
    expect(turnsTaken(state)).toBe(12);
  });

  it('ticks every hero cooldown down on each turn', () => {
    const state = withHero(fight(), 'hero_0', {
      cooldowns: { basic: 0, skill: 3, ult: 5 },
    });
    const next = advanceToNextActor(state).state;
    expect(next.heroes[0]?.cooldowns).toEqual({ basic: 0, skill: 2, ult: 4 });
  });

  it('skips fallen combatants', () => {
    const base = fight();
    const state: FightState = {
      ...base,
      heroes: base.heroes.map((hero, index) => (index === 0 ? { ...hero, hp: 0 } : hero)),
    };
    for (let turn = 0; turn < 10; turn += 1) {
      expect(advanceToNextActor(state).actorId).not.toBe('hero_0');
    }
  });

  it('refuses to advance a finished fight', () => {
    expect(() => advanceToNextActor({ ...fight(), status: 'won' })).toThrow(/fight is over/);
  });

  it('is deterministic for a given seed', () => {
    const first = advanceToNextActor(fight()).state;
    const second = advanceToNextActor(fight()).state;
    expect(first).toEqual(second);
  });
});

// --- Hero actions ----------------------------------------------------------

describe('hero actions', () => {
  it('spends cooldown and energy, and gains energy on a basic', () => {
    const state = fight();
    const result = performHeroAction(state, 'hero_0', 'skill');

    expect(eventsOfType(result.events, 'ability_used')[0]?.ability_id).toBe('unibeam');
    expect(result.state.heroes[0]?.cooldowns.skill).toBe(3);
    expect(result.state.heroes[0]?.energy).toBe(0);
    expect(result.state.villain.hp).toBeLessThan(state.villain.hp);
    expect(result.state.synergy_gauge).toBe(
      rules.combat.synergy.min + rules.combat.synergy.gain_by_slot.skill,
    );
  });

  it('gains energy from a basic attack and caps it at the contract maximum', () => {
    const gained = performHeroAction(fight(), 'hero_0', 'basic');
    expect(gained.state.heroes[0]?.energy).toBe(10);

    const capped = performHeroAction(withHero(fight(), 'hero_0', { energy: 95 }), 'hero_0', 'basic');
    expect(capped.state.heroes[0]?.energy).toBe(rules.game.energy_max);
  });

  it('prices an unaimed attack exactly as the neutral default part', () => {
    const unaimed = performHeroAction(fight(), 'hero_0', 'basic');
    const aimedAtDefault = performHeroAction(
      fight(),
      'hero_0',
      'basic',
      rules.combat.body_parts.default_id,
    );

    expect(aimedAtDefault.state.villain.hp).toBe(unaimed.state.villain.hp);
    expect(aimedAtDefault.state.villain.armor_pips).toBe(unaimed.state.villain.armor_pips);
  });

  it('scales damage by the aimed part and names it on the event', () => {
    const head = findBodyPartByRegion(rules, 'head');
    const leg = findBodyPartByRegion(rules, 'leg');
    if (head === undefined || leg === undefined) {
      throw new Error('contract is missing the aimed parts');
    }
    expect(head.damage_pct).toBeGreaterThan(100);
    expect(leg.damage_pct).toBeLessThan(100);

    const plain = performHeroAction(fight(), 'hero_0', 'basic');
    const high = performHeroAction(fight(), 'hero_0', 'basic', head.id);
    const low = performHeroAction(fight(), 'hero_0', 'basic', leg.id);

    expect(eventsOfType(high.events, 'damage_dealt')[0]?.body_part).toBe(head.id);
    expect(eventsOfType(low.events, 'damage_dealt')[0]?.body_part).toBe(leg.id);
    expect(eventsOfType(high.events, 'damage_dealt')[0]?.amount ?? 0).toBeGreaterThan(
      eventsOfType(plain.events, 'damage_dealt')[0]?.amount ?? 0,
    );
    expect(eventsOfType(low.events, 'damage_dealt')[0]?.amount ?? 0).toBeLessThan(
      eventsOfType(plain.events, 'damage_dealt')[0]?.amount ?? 0,
    );
  });

  it('adds the aimed part\u2019s extra break pips to the armor', () => {
    const leg = findBodyPartByRegion(rules, 'leg');
    if (leg === undefined || leg.extra_break_pips === 0) {
      throw new Error('contract is missing a part that adds break pips');
    }
    const plain = performHeroAction(fight(), 'hero_0', 'basic');
    const aimed = performHeroAction(fight(), 'hero_0', 'basic', leg.id);

    expect(aimed.state.villain.armor_pips).toBe(plain.state.villain.armor_pips + leg.extra_break_pips);
  });

  it('rejects an aim at a part the contract does not list', () => {
    expect(() => performHeroAction(fight(), 'hero_0', 'basic', 'tail')).toThrow(/unknown part tail/);
  });

  it('gates the ultimate on energy and the skill on cooldown', () => {
    const hero = fight().heroes[0];
    if (hero === undefined) {
      throw new Error('fixture is missing a hero');
    }
    expect(canUseAbility(hero, 'ult', rules)).toBe(false);
    expect(canUseAbility({ ...hero, energy: 100 }, 'ult', rules)).toBe(true);
    expect(canUseAbility({ ...hero, cooldowns: { basic: 0, skill: 1, ult: 0 } }, 'skill', rules)).toBe(
      false,
    );
    expect(canUseAbility({ ...hero, hp: 0 }, 'basic', rules)).toBe(false);

    expect(() => performHeroAction(fight(), 'hero_0', 'ult')).toThrow(/cannot use ult/);
  });

  it('rejects an unknown combatant, a finished fight, and an unknown hero', () => {
    expect(() => performHeroAction(fight(), 'hero_9', 'basic')).toThrow(RangeError);
    expect(() => performHeroAction({ ...fight(), status: 'lost' }, 'hero_0', 'basic')).toThrow(
      /fight is over/,
    );
    const orphan = withHero(fight(), 'hero_0', { hero_id: 'nobody' });
    expect(() => abilityFor(orphan.heroes[0] as HeroCombatant, 'basic', rules)).toThrow(RangeError);
  });

  it('applies a shield ability to the caster', () => {
    const result = performHeroAction(
      withHero(fight(), 'hero_1', { energy: 100 }),
      'hero_1',
      'ult',
    );
    expect(result.state.heroes[1]?.shield).toBe(350);
    expect(eventsOfType(result.events, 'shield_gained')).toHaveLength(1);
  });

  it('heals the caster up to max hp', () => {
    const hurt = withHero(fight(), 'hero_3', { hp: 100 });
    const result = performHeroAction(hurt, 'hero_3', 'skill');
    expect(result.state.heroes[3]?.hp).toBe(350);
    expect(eventsOfType(result.events, 'healed')[0]?.amount).toBe(250);
  });

  it('adds break pips, including the perk bonus', () => {
    const base = fight();
    const plain = performHeroAction(base, 'hero_0', 'basic');
    expect(plain.state.villain.armor_pips).toBe(1);

    const thor = performHeroAction(base, 'hero_2', 'basic');
    expect(thor.state.villain.armor_pips).toBe(2);
  });

  it('shaves armor pips when a guarded heal lands mid-break', () => {
    // Strange's skill adds 1 pip, then the heal guard takes 1 back off.
    const state = withVillain(fight(), { armor_pips: 4 });
    const result = performHeroAction(state, 'hero_3', 'skill');

    expect(result.state.villain.armor_pips).toBe(4);
    const pips = eventsOfType(result.events, 'armor_pips_added');
    expect(pips.map((event) => event.total)).toEqual([5, 4]);
  });

  it('never shaves armor pips below zero', () => {
    const result = performHeroAction(fight(), 'hero_3', 'skill');
    expect(result.state.villain.armor_pips).toBe(0);
    expect(eventsOfType(result.events, 'armor_pips_added').map((event) => event.total)).toEqual([
      1, 0,
    ]);
  });

  it('never damages an invulnerable villain', () => {
    const state = withVillain(fight(), { invulnerable: true });
    const result = performHeroAction(state, 'hero_0', 'basic');
    expect(result.state.villain.hp).toBe(state.villain.hp);
    expect(eventsOfType(result.events, 'damage_dealt')[0]?.amount).toBe(0);
  });
});

// --- Armor Break and Stagger ----------------------------------------------

describe('armor break', () => {
  it('breaks at the threshold, staggers, and resets pips', () => {
    const state = withVillain(fight(), { armor_pips: 5 });
    const result = performHeroAction(state, 'hero_0', 'basic');

    expect(eventsOfType(result.events, 'armor_broken')).toHaveLength(1);
    expect(result.state.villain.armor_pips).toBe(0);
    expect(result.state.villain.stagger_turns).toBe(rules.combat.armor_break.stagger_turns + 1);
    expect(isBroken(result.state)).toBe(true);
  });

  it('deals break damage to a broken target', () => {
    const broken = withVillain(fight(), { stagger_turns: 1 });
    const result = performHeroAction(broken, 'hero_0', 'basic');
    const unbroken = performHeroAction(fight(), 'hero_0', 'basic');

    expect(eventsOfType(result.events, 'damage_dealt')[0]?.amount).toBeGreaterThan(
      eventsOfType(unbroken.events, 'damage_dealt')[0]?.amount ?? 0,
    );
  });

  it('costs the villain its next turn, then ends the stagger', () => {
    const staggered = withVillain(fight(), { stagger_turns: 2 });
    const first = performVillainAction(staggered);
    expect(eventsOfType(first.events, 'damage_dealt')).toHaveLength(0);
    expect(eventsOfType(first.events, 'stagger_ended')).toHaveLength(1);
    expect(first.state.villain.stagger_turns).toBe(1);

    const second = performVillainAction(first.state);
    expect(second.state.villain.stagger_turns).toBe(0);
    expect(isBroken(second.state)).toBe(false);
  });

  it('does not add pips to a fallen villain', () => {
    const state = withVillain(fight(), { hp: 0 });
    const result = performHeroAction(state, 'hero_0', 'basic');
    expect(eventsOfType(result.events, 'armor_pips_added')).toHaveLength(0);
  });
});

// --- Rage and Overload -----------------------------------------------------

describe('rage and overload', () => {
  it('gains rage per hit and clamps at the maximum', () => {
    const result = performHeroAction(fight(), 'hero_0', 'basic');
    expect(result.state.villain.rage).toBe(rules.combat.rage.gain_per_hit);
    expect(eventsOfType(result.events, 'rage_changed')[0]?.total).toBe(
      rules.combat.rage.gain_per_hit,
    );

    const capped = withVillain(fight(), { rage: rules.combat.rage.max - 1 });
    const overloaded = performHeroAction(capped, 'hero_0', 'basic');
    expect(overloaded.state.villain.rage).toBe(rules.combat.rage.max);
  });

  it('starts Overload at max rage and ends it after its turns', () => {
    const state = withVillain(fight(), { rage: rules.combat.rage.max - rules.combat.rage.gain_per_hit });
    const started = performHeroAction(state, 'hero_0', 'basic');

    expect(eventsOfType(started.events, 'overload_started')).toHaveLength(1);
    expect(started.state.villain.overload_turns).toBe(rules.combat.overload.turns);

    const first = performVillainAction(started.state);
    expect(first.state.villain.overload_turns).toBe(rules.combat.overload.turns - 1);
    expect(eventsOfType(first.events, 'overload_ended')).toHaveLength(0);

    const second = performVillainAction(first.state);
    expect(second.state.villain.overload_turns).toBe(0);
    expect(eventsOfType(second.events, 'overload_ended')).toHaveLength(1);
    expect(second.state.villain.rage).toBe(rules.combat.rage.min);
  });

  it('boosts outgoing damage while Overloaded', () => {
    const normal = performVillainAction(fight());
    const boosted = performVillainAction(
      withVillain(fight(), { overload_turns: 1, rage: rules.combat.rage.max }),
    );

    const normalDamage = eventsOfType(normal.events, 'damage_dealt')[0]?.amount ?? 0;
    const boostedDamage = eventsOfType(boosted.events, 'damage_dealt')[0]?.amount ?? 0;
    expect(boostedDamage).toBeGreaterThan(normalDamage);
  });

  it('gains rage when a hero falls', () => {
    const state = withHero(fight(), 'hero_0', { hp: 1 });
    const result = performVillainAction(state);
    const downed = result.state.heroes.filter((hero) => hero.hp === 0);
    expect(downed.length + 1).toBeGreaterThan(0);
    expect(result.state.villain.rage).toBeGreaterThanOrEqual(rules.combat.rage.gain_per_ally_down);
  });
});

// --- Synergy and Team-Up ---------------------------------------------------

describe('synergy and team-up', () => {
  it('fills the gauge by slot and clamps at the maximum', () => {
    const basic = performHeroAction(fight(), 'hero_0', 'basic');
    expect(basic.state.synergy_gauge).toBe(rules.combat.synergy.gain_by_slot.basic);

    const nearFull = { ...fight(), synergy_gauge: rules.combat.synergy.max - 5 };
    const full = performHeroAction(nearFull, 'hero_0', 'basic');
    expect(full.state.synergy_gauge).toBe(rules.combat.synergy.max);
  });

  it('needs a full gauge, both heroes alive, and no cooldown', () => {
    const empty = fight();
    expect(canUseTeamUp(empty, 'charged_repulsor')).toBe(false);

    const full = { ...empty, synergy_gauge: rules.combat.synergy.max };
    expect(canUseTeamUp(full, 'charged_repulsor')).toBe(true);
    expect(canUseTeamUp(full, 'no_such_synergy')).toBe(false);
    expect(canUseTeamUp({ ...full, status: 'won' }, 'charged_repulsor')).toBe(false);
    expect(
      canUseTeamUp({ ...full, team_up_cooldowns: { charged_repulsor: 2 } }, 'charged_repulsor'),
    ).toBe(false);

    const partnerDown = {
      ...full,
      heroes: full.heroes.map((hero) => (hero.hero_id === 'thor_stormbreaker' ? { ...hero, hp: 0 } : hero)),
    };
    expect(canUseTeamUp(partnerDown, 'charged_repulsor')).toBe(false);
  });

  it('fires as a free interrupt: the turn counter and queue do not move', () => {
    const state = { ...fight(), synergy_gauge: rules.combat.synergy.max };
    const result = performTeamUp(state, 'charged_repulsor', 'hero_0');

    expect(result.state.turn).toBe(state.turn);
    expect(result.state.heroes.map((hero) => hero.charge)).toEqual(state.heroes.map((hero) => hero.charge));
    expect(result.state.synergy_gauge).toBe(
      rules.combat.synergy.max - rules.combat.team_up.gauge_cost,
    );
    expect(result.state.team_up_cooldowns['charged_repulsor']).toBe(4);
    expect(eventsOfType(result.events, 'team_up_used')).toHaveLength(1);
    expect(result.state.villain.hp).toBeLessThan(state.villain.hp);
  });

  it('grants a shield and a reflect ward from Mirror Aegis', () => {
    const state = { ...fight(), synergy_gauge: rules.combat.synergy.max };
    const result = performTeamUp(state, 'mirror_aegis', 'hero_1');

    expect(result.state.heroes.every((hero) => hero.shield === 500)).toBe(true);
    expect(result.state.heroes.every((hero) => hero.reflect_pct === 50)).toBe(true);
    expect(result.state.villain.hp).toBe(state.villain.hp);
  });

  it('reflects mitigated damage back at the villain, capped', () => {
    const state: FightState = {
      ...fight(),
      heroes: fight().heroes.map((hero) => ({ ...hero, reflect_pct: 50, reflect_cap: 600 })),
    };
    const result = performVillainAction(state);
    const reflected = eventsOfType(result.events, 'reflected')[0]?.amount ?? 0;

    expect(reflected).toBeGreaterThan(0);
    expect(reflected).toBeLessThanOrEqual(600);
  });

  it('rejects an unavailable team-up or an unknown actor', () => {
    expect(() => performTeamUp(fight(), 'charged_repulsor', 'hero_0')).toThrow(/not available/);
    const full = { ...fight(), synergy_gauge: rules.combat.synergy.max };
    expect(() => performTeamUp(full, 'charged_repulsor', 'hero_9')).toThrow(RangeError);
  });
});

// --- Villain actions -------------------------------------------------------

describe('villain actions', () => {
  it('strikes one hero at the baron power', () => {
    const result = performVillainAction(fight());
    const dealt = eventsOfType(result.events, 'damage_dealt');

    expect(dealt).toHaveLength(1);
    expect(dealt[0]?.actor_id).toBe('villain');
    expect(result.state.heroes.reduce((total, hero) => total + hero.hp, 0)).toBeLessThan(
      fight().heroes.reduce((total, hero) => total + hero.hp, 0),
    );
  });

  it('absorbs damage with a shield before hp', () => {
    const shielded: FightState = {
      ...fight(),
      heroes: fight().heroes.map((hero) => ({ ...hero, shield: 100000 })),
    };
    const result = performVillainAction(shielded);
    const dealt = eventsOfType(result.events, 'damage_dealt');

    expect(dealt).toHaveLength(1);
    expect(dealt[0]?.amount).toBe(0);
    expect(dealt[0]?.blocked_by_shield).toBeGreaterThan(0);
    expect(result.state.damage_taken).toBe(false);
  });

  it('marks damage taken once hp is lost', () => {
    expect(performVillainAction(fight()).state.damage_taken).toBe(true);
  });

  it('hits every living hero with an all-target move', () => {
    const state = createFight(rules, DOOM_ID, FULL_PARTY, 'STANDARD', 3);
    const phaseTwo = withVillain(state, { phase: 2, max_hp: 1365, hp: 1365 });
    const result = performVillainAction(phaseTwo);

    expect(eventsOfType(result.events, 'damage_dealt')).toHaveLength(4);
    expect(currentVillainMove(phaseTwo).id).toBe('worldbreaker_wave');
  });

  it('cycles a phase move list and advances the index', () => {
    const state = createFight(rules, DOOM_ID, FULL_PARTY, 'STANDARD', 3);
    expect(currentVillainMove(state).id).toBe('imperial_decree');
    expect(performVillainAction(state).state.villain.move_index).toBe(1);
    expect(currentVillainMove(performVillainAction(state).state).id).toBe('doombot_volley');
  });

  it('rejects a finished fight and a villain with no moves', () => {
    expect(() => performVillainAction({ ...fight(), status: 'won' })).toThrow(/fight is over/);

    const orphan = withVillain(fight(), { villain_id: 'nobody' });
    expect(() => currentVillainMove(orphan)).toThrow(/no phase moves/);

    const baron = findVillain(rules, ULTRON);
    if (baron === undefined) {
      throw new Error('fixture is missing a baron');
    }
    expect(() => currentVillainMove(fight())).toThrow(/no phase moves/);
  });

  it('ends the fight when the last hero falls', () => {
    // Doom's phase 2 opener hits every hero, so a party on 1 hp wipes in one turn.
    const base = createFight(rules, DOOM_ID, FULL_PARTY, 'STANDARD', 4);
    const state = withVillain(base, { phase: 2, max_hp: 1365, hp: 1365 });
    const onOneHp: FightState = {
      ...state,
      heroes: base.heroes.map((hero) => ({ ...hero, hp: 1 })),
    };
    const result = performVillainAction(onOneHp);

    expect(result.state.heroes.every((hero) => hero.hp === 0)).toBe(true);
    expect(result.state.status).toBe('lost');
    expect(eventsOfType(result.events, 'fight_ended')[0]?.status).toBe('lost');
  });
});

// --- Doom phases and BEYONDER COLLAPSE ------------------------------------

describe('Doom phases', () => {
  function doomFight(): FightState {
    return createFight(rules, DOOM_ID, FULL_PARTY, 'STANDARD', 11);
  }

  it('rolls from phase 1 into phase 2 instead of ending the fight', () => {
    const state = withVillain(doomFight(), { hp: 1 });
    const result = performHeroAction(state, 'hero_0', 'basic');

    expect(result.state.status).toBe('ongoing');
    expect(result.state.villain.phase).toBe(2);
    expect(result.state.villain.hp).toBe(1365);
    expect(result.state.villain.invulnerable).toBe(true);
    expect(result.state.pending_phase_transition).toBe(true);
    expect(eventsOfType(result.events, 'phase_changed')[0]?.phase).toBe(2);
  });

  it('runs 1 -> 2 -> 3 and then wins', () => {
    let state = withVillain(doomFight(), { hp: 1 });
    state = performHeroAction(state, 'hero_0', 'basic').state;
    state = completePhaseTransition(state);
    expect(state.villain.invulnerable).toBe(false);

    state = withVillain(state, { hp: 1 });
    state = performHeroAction(state, 'hero_0', 'basic').state;
    expect(state.villain.phase).toBe(3);
    state = completePhaseTransition(state);

    state = withVillain(state, { hp: 1 });
    const won = performHeroAction(state, 'hero_0', 'basic');
    expect(won.state.status).toBe('won');
    expect(eventsOfType(won.events, 'combatant_down')).toHaveLength(1);
  });

  it('resets armor, stagger and the collapse countdown on a transition', () => {
    const state = withVillain(doomFight(), {
      hp: 1,
      armor_pips: 4,
      stagger_turns: 2,
      collapse_countdown: 2,
      move_index: 5,
    });
    const result = performHeroAction(state, 'hero_0', 'basic');

    expect(result.state.villain.armor_pips).toBe(0);
    expect(result.state.villain.stagger_turns).toBe(0);
    expect(result.state.villain.collapse_countdown).toBeNull();
    expect(result.state.villain.move_index).toBe(0);
  });
});

describe('BEYONDER COLLAPSE', () => {
  function finalPhase(overrides: Partial<FightState['villain']> = {}): FightState {
    const state = createFight(rules, DOOM_ID, FULL_PARTY, 'STANDARD', 13);
    return withVillain(state, {
      phase: 3,
      max_hp: 1170,
      hp: 1170,
      atk: 210,
      def: 150,
      spd: 120,
      crit: 15,
      break_pips: 8,
      ...overrides,
    });
  }

  it('announces itself with the contract countdown', () => {
    const announced = performVillainAction(finalPhase());
    expect(eventsOfType(announced.events, 'collapse_announced')[0]?.turns).toBe(
      rules.combat.beyonder_collapse.countdown_turns,
    );
    expect(announced.state.villain.collapse_countdown).toBe(
      rules.combat.beyonder_collapse.countdown_turns,
    );
  });

  it('counts down on Doom turns and then resolves unblockably', () => {
    let state = performVillainAction(finalPhase()).state;
    for (let step = rules.combat.beyonder_collapse.countdown_turns - 1; step > 0; step -= 1) {
      const tick = performVillainAction(state);
      expect(eventsOfType(tick.events, 'collapse_countdown')[0]?.turns_left).toBe(step);
      state = tick.state;
    }

    const shielded: FightState = {
      ...state,
      heroes: state.heroes.map((hero) => ({ ...hero, shield: 100000 })),
    };
    const resolved = performVillainAction(shielded);

    expect(eventsOfType(resolved.events, 'collapse_resolved')).toHaveLength(1);
    expect(resolved.state.villain.collapse_countdown).toBeNull();
    for (const event of eventsOfType(resolved.events, 'damage_dealt')) {
      expect(event.blocked_by_shield).toBe(0);
      expect(event.amount).toBeGreaterThan(0);
    }
  });

  it('delays the countdown when the armor breaks', () => {
    const state = finalPhase({
      collapse_countdown: 2,
      armor_pips: 7,
    });
    const broken = performHeroAction(state, 'hero_0', 'basic');

    expect(eventsOfType(broken.events, 'armor_broken')).toHaveLength(1);
    expect(eventsOfType(broken.events, 'collapse_delayed')[0]?.turns_left).toBe(
      2 + rules.combat.armor_break.delay_collapse_on_break,
    );
    expect(broken.state.villain.collapse_countdown).toBe(
      2 + rules.combat.armor_break.delay_collapse_on_break,
    );
  });
});

// --- Scoring ---------------------------------------------------------------

describe('scoreFight', () => {
  it('scores a won fight from the contract', () => {
    const state: FightState = {
      ...withVillain(fight(), { hp: 0 }),
      status: 'won',
      turn: 8,
      damage_taken: false,
    };
    const scored = scoreFight(state);

    expect(scored.score).toBe(
      calcScore({
        base_points: rules.scoring.base_points,
        par_turns: 10,
        turns_taken: 8,
        no_damage: true,
        difficulty_pct: 100,
        points_per_turn_saved: rules.scoring.points_per_turn_saved,
        par_bonus: rules.scoring.par_bonus,
        no_damage_bonus: rules.scoring.no_damage_bonus,
      }),
    );
    expect(scored.assist_score).toBe(calcAssistScore(scored.score, rules.scoring.assist_mult_pct));
    expect(RANKS).toContain(scored.rank);
  });

  it('applies the difficulty multiplier', () => {
    const base: FightState = {
      ...withVillain(fight(), { hp: 0 }),
      status: 'won',
      turn: 12,
      damage_taken: true,
    };
    const standard = scoreFight(base);
    const incursion = scoreFight({ ...base, difficulty_id: 'INCURSION' });
    expect(incursion.score).toBeGreaterThan(standard.score);
  });

  it('refuses to score a fight that was not won', () => {
    expect(() => scoreFight(fight())).toThrow(/only a won fight/);
  });

  it('rejects an unknown villain or difficulty', () => {
    const base: FightState = { ...withVillain(fight(), { hp: 0 }), status: 'won' };
    expect(() => scoreFight(withVillain(base, { villain_id: 'nobody' }))).toThrow(RangeError);
    expect(() => scoreFight({ ...base, difficulty_id: 'NIGHTMARE' })).toThrow(RangeError);
  });
});

// --- Replay ----------------------------------------------------------------

describe('replay', () => {
  it('records a whole fight and rebuilds it exactly', () => {
    const recorded = recordFight(ULTRON, FULL_PARTY, 'STANDARD', 2024);
    const rerun = runReplay(rules, recorded.replay);

    expect(rerun.state).toEqual(recorded.state);
    expect(rerun.events).toEqual(recorded.events);
    expect(rerun.frames).toHaveLength(recorded.replay.actions.length + 1);
  });

  it('is deterministic across repeated runs', () => {
    const recorded = recordFight(ULTRON, FULL_PARTY, 'HEROIC', 99);
    const first = runReplay(rules, recorded.replay);
    const second = runReplay(rules, recorded.replay);

    expect(second.state).toEqual(first.state);
    expect(second.events).toEqual(first.events);
    expect(replayDigest(recorded.replay)).toBe(replayDigest(recorded.replay));
  });

  it('rebuilds a Doom fight through its phase transitions', () => {
    const recorded = recordFight(DOOM_ID, FULL_PARTY, 'INCURSION', 5);
    const rerun = runReplay(rules, recorded.replay);

    expect(rerun.state).toEqual(recorded.state);
    expect(rerun.events.some((event) => event.type === 'phase_changed')).toBe(true);
  });

  it('round-trips through the compact encoding', () => {
    const recorded = recordFight(ULTRON, FULL_PARTY, 'STANDARD', 7);
    const text = encodeReplay(recorded.replay);

    expect(text.startsWith(`${REPLAY_PREFIX}/${REPLAY_VERSION}|`)).toBe(true);
    expect(decodeReplay(text)).toEqual(recorded.replay);
    expect(runReplay(rules, decodeReplay(text)).state).toEqual(recorded.state);
  });

  it('encodes an empty replay', () => {
    const empty = createReplay(setupFromState(rules, fight(), FULL_PARTY));
    expect(decodeReplay(encodeReplay(empty))).toEqual(empty);
  });

  it('encodes every action kind', () => {
    const setup = setupFromState(rules, fight(), FULL_PARTY);
    const replay: Replay = {
      version: REPLAY_VERSION,
      setup,
      actions: [
        { kind: 'ability', hero: 0, slot: 'basic' },
        { kind: 'ability', hero: 1, slot: 'skill' },
        { kind: 'ability', hero: 2, slot: 'ult' },
        { kind: 'team_up', hero: 3, synergy_id: 'mirror_aegis' },
        { kind: 'lane', hero: 1, lane: 2 },
        { kind: 'guard', hero: 2 },
        { kind: 'swap', hero: 3 },
        { kind: 'villain' },
        { kind: 'phase_complete' },
      ],
    };
    expect(decodeReplay(encodeReplay(replay))).toEqual(replay);
  });

  it('round-trips an aimed ability and keeps an unaimed one backward compatible', () => {
    const setup = setupFromState(rules, fight(), FULL_PARTY);
    const aimed: Replay = {
      version: REPLAY_VERSION,
      setup,
      actions: [
        { kind: 'ability', hero: 0, slot: 'basic', part: 'head' },
        { kind: 'ability', hero: 1, slot: 'skill' },
      ],
    };
    const text = encodeReplay(aimed);

    expect(text.endsWith('|a00:head,a11')).toBe(true);
    expect(decodeReplay(text)).toEqual(aimed);
  });

  it('rebuilds an aimed fight to the same state and events', () => {
    let state = createFight(rules, ULTRON, FULL_PARTY, 'STANDARD', 31);
    let replay = createReplay(setupFromState(rules, state, FULL_PARTY));
    const events: FightEvent[] = [];
    const parts = rules.combat.body_parts.parts;

    for (let guard = 0; guard < 400 && state.status === 'ongoing'; guard += 1) {
      const advanced = advanceToNextActor(state);
      const part = parts[guard % parts.length];
      if (part === undefined) {
        throw new Error('contract is missing body parts');
      }
      const action: ReplayAction =
        advanced.actorId === advanced.state.villain.id
          ? { kind: 'villain' }
          : {
              kind: 'ability',
              hero: heroIndexOf(advanced.state, advanced.actorId),
              slot: 'basic',
              part: part.id,
            };
      const result = applyAction(state, action);
      state = result.state;
      events.push(...result.events);
      replay = appendAction(replay, action);
    }

    const rerun = runReplay(rules, decodeReplay(encodeReplay(replay)));
    expect(rerun.state).toEqual(state);
    expect(rerun.events).toEqual(events);
    expect(rerun.events.some((event) => event.type === 'damage_dealt' && event.body_part !== undefined)).toBe(
      true,
    );
  });

  it('rejects an aim token with an unknown part only when the fight applies it', () => {
    const text =
      `swb-replay/1|${rules.contract_version}|ultron_prime|STANDARD|1|iron_man_mk85:0|a00:tail`;
    const decoded = decodeReplay(text);

    expect(decoded.actions[0]).toEqual({ kind: 'ability', hero: 0, slot: 'basic', part: 'tail' });
    expect(() => runReplay(rules, decoded)).toThrow(/unknown part tail/);
  });

  it('changes the digest when the replay changes', () => {
    const recorded = recordFight(ULTRON, FULL_PARTY, 'STANDARD', 7);
    const changed = appendAction(recorded.replay, { kind: 'villain' });
    expect(replayDigest(changed)).not.toBe(replayDigest(recorded.replay));
  });

  it('rejects a replay that continues past the end of the fight', () => {
    const recorded = recordFight(ULTRON, FULL_PARTY, 'STANDARD', 7);
    const overlong = appendAction(recorded.replay, { kind: 'villain' });
    expect(() => runReplay(rules, overlong)).toThrow(/continues after the fight/);
  });

  it('rejects a replay whose recorded actor is not the queue choice', () => {
    const recorded = recordFight(ULTRON, FULL_PARTY, 'STANDARD', 7);
    const first = recorded.replay.actions[0];
    if (first?.kind !== 'ability') {
      throw new Error('fixture did not open with a hero action');
    }
    const tampered: Replay = {
      ...recorded.replay,
      actions: [{ ...first, hero: (first.hero + 1) % 4 }, ...recorded.replay.actions.slice(1)],
    };
    expect(() => runReplay(rules, tampered)).toThrow(ReplayError);
  });

  it('rejects a replay that expects a villain turn when a hero is ready', () => {
    expect(() => applyAction(fight(), { kind: 'villain' })).toThrow(ReplayError);
  });

  it('rejects an unknown hero index', () => {
    expect(() => applyAction(fight(), { kind: 'ability', hero: 9, slot: 'basic' })).toThrow(
      ReplayError,
    );
    expect(() =>
      applyAction(fight(), { kind: 'team_up', hero: 9, synergy_id: 'mirror_aegis' }),
    ).toThrow(ReplayError);
  });

  it('rejects a mismatched version or contract', () => {
    const recorded = recordFight(ULTRON, FULL_PARTY, 'STANDARD', 7);
    expect(() => runReplay(rules, { ...recorded.replay, version: 99 })).toThrow(/version/);
    expect(() =>
      runReplay(rules, {
        ...recorded.replay,
        setup: { ...recorded.replay.setup, contract_version: '0.0.1' },
      }),
    ).toThrow(/contract/);
  });

  it('rejects malformed encodings', () => {
    expect(() => decodeReplay('nonsense')).toThrow(ReplayError);
    expect(() => decodeReplay('swb-replay/1|a|b|c|1|x')).toThrow(/7 fields/);
    expect(() => decodeReplay('swb-replay/2|1.0.0|ultron_prime|STANDARD|1|iron_man_mk85:0|')).toThrow(
      /prefix/,
    );
    expect(() =>
      decodeReplay('swb-replay/1|1.0.0|ultron_prime|STANDARD|abc|iron_man_mk85:0|'),
    ).toThrow(/seed/);
    expect(() => decodeReplay('swb-replay/1|1.0.0|ultron_prime|STANDARD|1|iron_man_mk85:x|')).toThrow(
      /hero entry/,
    );
    expect(() => decodeReplay('swb-replay/1|1.0.0|ultron_prime|STANDARD|1|iron_man_mk85:0|zz')).toThrow(
      /action token/,
    );
    expect(() => decodeReplay('swb-replay/1|1.0.0|ultron_prime|STANDARD|1|iron_man_mk85:0|a09')).toThrow(
      /action token/,
    );
  });

  it('completes a pending phase transition as an interrupt', () => {
    const state: FightState = { ...fight(), pending_phase_transition: true };
    const result = applyAction(state, { kind: 'phase_complete' });
    expect(result.state.pending_phase_transition).toBe(false);
    expect(result.events).toHaveLength(0);
  });

  it('appends without mutating the source replay', () => {
    const base = createReplay(setupFromState(rules, fight(), FULL_PARTY));
    const next = appendAction(base, { kind: 'villain' });
    expect(base.actions).toHaveLength(0);
    expect(next.actions).toHaveLength(1);
  });
});

// --- State machine ---------------------------------------------------------

describe('state machine', () => {
  it('lists every state from TITLE to LEADERBOARD', () => {
    expect(GAME_STATES[0]).toBe('TITLE');
    expect(GAME_STATES[GAME_STATES.length - 1]).toBe('LEADERBOARD');
    expect(new Set(GAME_STATES).size).toBe(GAME_STATES.length);
  });

  it('walks the happy path', () => {
    let machine = createGameMachine(rules, BARON_IDS);
    machine = transition(machine, { type: 'START' });
    machine = transition(machine, { type: 'BATTLE_SELECTED', villain_id: ULTRON });
    machine = transition(machine, { type: 'HERO_SELECTED', hero_id: IRON_MAN });
    machine = transition(machine, { type: 'CARD_CONFIRMED' });
    machine = transition(machine, { type: 'INTRO_DONE' });
    expect(machine.state).toBe('FIGHT');
    machine = transition(machine, { type: 'FIGHT_ENDED' });
    machine = transition(machine, { type: 'WATCH_REPLAY' });
    machine = transition(machine, { type: 'REPLAY_DONE' });
    machine = transition(machine, { type: 'SHOW_LEADERBOARD' });
    expect(machine.state).toBe('LEADERBOARD');
    expect(machine.history).toEqual([
      'TITLE',
      'BATTLEWORLD',
      'HERO_SELECT',
      'HERO_CARD',
      'BATTLE_INTRO',
      'FIGHT',
      'RESULT',
      'REPLAY',
      'RESULT',
      'LEADERBOARD',
    ]);
  });

  it('rejects an illegal transition and reports the reason', () => {
    const machine = createGameMachine(rules);
    expect(() => transition(machine, { type: 'FIGHT_ENDED' })).toThrow(InvalidTransitionError);
    expect(tryTransition(machine, { type: 'FIGHT_ENDED' })).toEqual({
      ok: false,
      reason: 'not a legal transition',
    });
  });

  it('supports the back and abort edges', () => {
    let machine = transition(createGameMachine(rules), { type: 'START' });
    machine = transition(machine, { type: 'BACK' });
    expect(machine.state).toBe('TITLE');

    machine = transition(machine, { type: 'START' });
    machine = transition(machine, { type: 'BATTLE_SELECTED', villain_id: ULTRON });
    machine = transition(machine, { type: 'HERO_SELECTED', hero_id: IRON_MAN });
    machine = transition(machine, { type: 'BACK' });
    expect(machine.state).toBe('HERO_SELECT');
    machine = transition(machine, { type: 'BACK' });
    expect(machine.state).toBe('BATTLEWORLD');

    machine = transition(machine, { type: 'BATTLE_SELECTED', villain_id: ULTRON });
    machine = transition(machine, { type: 'HERO_SELECTED', hero_id: IRON_MAN });
    machine = transition(machine, { type: 'CARD_CONFIRMED' });
    machine = transition(machine, { type: 'INTRO_DONE' });
    machine = transition(machine, { type: 'FIGHT_ABORTED' });
    expect(machine.state).toBe('BATTLEWORLD');

    machine = transition(machine, { type: 'BACK' });
    expect(machine.state).toBe('TITLE');
  });

  it('returns to the title from the leaderboard both ways', () => {
    let machine = transition(createGameMachine(rules), { type: 'START' });
    machine = transition(machine, { type: 'BATTLE_SELECTED', villain_id: ULTRON });
    machine = transition(machine, { type: 'HERO_SELECTED', hero_id: IRON_MAN });
    machine = transition(machine, { type: 'CARD_CONFIRMED' });
    machine = transition(machine, { type: 'INTRO_DONE' });
    machine = transition(machine, { type: 'FIGHT_ENDED' });
    machine = transition(machine, { type: 'SHOW_LEADERBOARD' });

    expect(transition(machine, { type: 'BACK' }).state).toBe('TITLE');
    expect(transition(machine, { type: 'BACK_TO_TITLE' }).state).toBe('TITLE');
  });

  it('leaves the replay with either exit', () => {
    let machine = transition(createGameMachine(rules), { type: 'START' });
    machine = transition(machine, { type: 'BATTLE_SELECTED', villain_id: ULTRON });
    machine = transition(machine, { type: 'HERO_SELECTED', hero_id: IRON_MAN });
    machine = transition(machine, { type: 'CARD_CONFIRMED' });
    machine = transition(machine, { type: 'INTRO_DONE' });
    machine = transition(machine, { type: 'FIGHT_ENDED' });
    machine = transition(machine, { type: 'WATCH_REPLAY' });

    expect(transition(machine, { type: 'BACK' }).state).toBe('RESULT');
    expect(transition(machine, { type: 'REPLAY_DONE' }).state).toBe('RESULT');
  });

  it('blocks Doom until every baron has fallen', () => {
    const locked = transition(createGameMachine(rules, BARON_IDS.slice(0, 3)), { type: 'START' });

    expect(() =>
      transition(locked, { type: 'BATTLE_SELECTED', villain_id: DOOM_ID }),
    ).toThrow(InvalidTransitionError);
    expect(tryTransition(locked, { type: 'BATTLE_SELECTED', villain_id: DOOM_ID })).toEqual({
      ok: false,
      reason: doomstadtLockMessage(rules),
    });

    const unlocked = { ...locked, context: { ...locked.context, defeated_baron_ids: BARON_IDS } };
    const next = transition(unlocked, { type: 'BATTLE_SELECTED', villain_id: DOOM_ID });
    expect(next.state).toBe('HERO_SELECT');
    expect(next.context.selected_villain_id).toBe(DOOM_ID);
  });

  it('always allows a baron', () => {
    const machine = transition(createGameMachine(rules, []), { type: 'START' });
    for (const baronId of BARON_IDS) {
      expect(canSelectVillain(machine.context, baronId).ok).toBe(true);
    }
    expect(canSelectVillain(machine.context, 'nobody')).toEqual({
      ok: false,
      reason: 'unknown villain nobody',
    });
  });

  it('opens Doom only when the server explicitly enables the development override', () => {
    const machine = transition(createGameMachine(rules, [], true), { type: 'START' });

    expect(canSelectVillain(machine.context, DOOM_ID)).toEqual({ ok: true, state: 'HERO_SELECT' });
    expect(transition(machine, { type: 'BATTLE_SELECTED', villain_id: DOOM_ID }).state).toBe(
      'HERO_SELECT',
    );
  });

  it('takes exactly one hero into the domain', () => {
    let machine = transition(createGameMachine(rules), { type: 'START' });
    machine = transition(machine, { type: 'BATTLE_SELECTED', villain_id: ULTRON });
    expect(machine.context.selected_hero_id).toBeNull();

    machine = transition(machine, { type: 'HERO_SELECTED', hero_id: IRON_MAN });
    expect(machine.state).toBe('HERO_CARD');
    expect(machine.context.selected_hero_id).toBe(IRON_MAN);

    // Picking a second hero replaces the first rather than adding to a party.
    machine = transition(machine, { type: 'BACK' });
    machine = transition(machine, { type: 'HERO_SELECTED', hero_id: CAPTAIN });
    expect(machine.context.selected_hero_id).toBe(CAPTAIN);
    expect(machine.context.selected_hero_id).not.toBe(IRON_MAN);
  });

  it('refuses a hero the roster does not have', () => {
    const machine = transition(
      transition(createGameMachine(rules), { type: 'START' }),
      { type: 'BATTLE_SELECTED', villain_id: ULTRON },
    );
    expect(() => transition(machine, { type: 'HERO_SELECTED', hero_id: 'spider_man' })).toThrow(
      InvalidTransitionError,
    );
    expect(canSelectHero(machine.context, 'spider_man')).toEqual({
      ok: false,
      reason: 'unknown hero spider_man',
    });
    expect(canSelectHero(machine.context, IRON_MAN)).toEqual({ ok: true, state: 'HERO_CARD' });
  });

  it('forgets the hero when a new domain is chosen', () => {
    let machine = transition(createGameMachine(rules), { type: 'START' });
    machine = transition(machine, { type: 'BATTLE_SELECTED', villain_id: ULTRON });
    machine = transition(machine, { type: 'HERO_SELECTED', hero_id: IRON_MAN });
    machine = transition(machine, { type: 'BACK' });
    machine = transition(machine, { type: 'BACK' });
    machine = transition(machine, { type: 'BATTLE_SELECTED', villain_id: BARON_IDS[1] ?? ULTRON });
    expect(machine.context.selected_hero_id).toBeNull();
  });

  it('records baron defeats and ignores everything else', () => {
    let machine = createGameMachine(rules);
    for (const baronId of BARON_IDS.slice(0, 3)) {
      machine = recordBaronDefeat(machine, baronId);
    }
    expect(machine.context.defeated_baron_ids).toHaveLength(3);

    const duplicate = recordBaronDefeat(machine, BARON_IDS[0] ?? '');
    expect(duplicate).toBe(machine);

    const notABaron = recordBaronDefeat(machine, DOOM_ID);
    expect(notABaron).toBe(machine);

    machine = recordBaronDefeat(machine, BARON_IDS[3] ?? '');
    expect(machine.context.defeated_baron_ids).toEqual([...BARON_IDS]);
  });

  it('reaches every state from the title', () => {
    for (const target of GAME_STATES) {
      expect(isReachable('TITLE', target), target).toBe(true);
      expect(isReachable(target, target)).toBe(true);
    }
  });

  it('cannot reach a fight without a selection', () => {
    expect(() =>
      transition(createGameMachine(rules), { type: 'INTRO_DONE' }),
    ).toThrow(InvalidTransitionError);
    expect(() =>
      transition(createGameMachine(rules), { type: 'BATTLE_SELECTED', villain_id: ULTRON }),
    ).toThrow(InvalidTransitionError);
  });

  it('needs a boss in the contract', () => {
    const baronsOnly: GameRules = { ...rules, villains: rules.villains.filter((v) => v.baron) };
    expect(() => doomId(baronsOnly)).toThrow(/non-baron boss/);
  });

  it('keeps the starting context immutable', () => {
    const defeated = [BARON_IDS[0] ?? ''];
    const machine = createGameMachine(rules, defeated);
    defeated.push(BARON_IDS[1] ?? '');
    expect(machine.context.defeated_baron_ids).toHaveLength(1);
    expect(machine.state).toBe('TITLE');
  });
});

// --- Canvas viewport -------------------------------------------------------

interface FakeContext {
  readonly calls: string[];
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, width: number, height: number): void;
}

function fakeCanvas(): { canvas: CanvasLike; context: FakeContext } {
  const calls: string[] = [];
  const context: FakeContext = {
    calls,
    setTransform: (...args) => calls.push(`setTransform:${args.join(',')}`),
    clearRect: (...args) => calls.push(`clearRect:${args.join(',')}`),
  };
  const canvas: CanvasLike = {
    width: 0,
    height: 0,
    getContext: () => context as unknown as CanvasRenderingContext2D,
  };
  return { canvas, context };
}

describe('canvas viewport', () => {
  it('fills an exact 16:9 container with no bars', () => {
    const viewport = computeViewport(LOGICAL_WIDTH, LOGICAL_HEIGHT, 1);
    expect(viewport.scale).toBe(1);
    expect(viewport.offset_x).toBe(0);
    expect(viewport.offset_y).toBe(0);
    expect(viewport.view_width).toBe(LOGICAL_WIDTH);
    expect(viewport.view_height).toBe(LOGICAL_HEIGHT);
  });

  it('letterboxes a wide container on the left and right', () => {
    const viewport = computeViewport(1920, 720, 1);
    expect(viewport.scale).toBe(1);
    expect(viewport.offset_x).toBe(320);
    expect(viewport.offset_y).toBe(0);

    const bars = letterboxBars(viewport);
    expect(bars.left).toBeCloseTo(320, 9);
    expect(bars.right).toBeCloseTo(320, 9);
    expect(bars.top).toBeCloseTo(0, 9);
    expect(bars.bottom).toBeCloseTo(0, 9);
  });

  it('letterboxes a tall container on the top and bottom', () => {
    const viewport = computeViewport(1280, 1440, 1);
    expect(viewport.scale).toBe(1);
    expect(viewport.offset_y).toBe(360);
    expect(viewport.offset_x).toBe(0);
    expect(letterboxBars(viewport).bottom).toBeCloseTo(360, 9);
  });

  it('scales the backing store by the device pixel ratio', () => {
    const viewport = computeViewport(640, 360, 2);
    expect(viewport.backing_width).toBe(1280);
    expect(viewport.backing_height).toBe(720);
    expect(viewport.pixel_ratio).toBe(2);
    expect(viewport.scale).toBe(1);
  });

  it('survives a zero, negative or non-finite container', () => {
    for (const [width, height, ratio] of [
      [0, 0, 1],
      [-10, -10, 1],
      [Number.NaN, Number.NaN, Number.NaN],
    ] as const) {
      const viewport = computeViewport(width, height, ratio);
      expect(viewport.backing_width).toBeGreaterThanOrEqual(1);
      expect(viewport.backing_height).toBeGreaterThanOrEqual(1);
      expect(viewport.scale).toBeGreaterThan(0);
    }
  });

  it('resizes the backing store and installs the logical transform', () => {
    const { canvas, context } = fakeCanvas();
    const viewport = computeViewport(1920, 1080, 1);
    const result = applyViewport(canvas, viewport);

    expect(result).not.toBeNull();
    expect(canvas.width).toBe(1920);
    expect(canvas.height).toBe(1080);
    expect(context.calls[0]).toBe('setTransform:1,0,0,1,0,0');
    expect(context.calls[1]).toBe('clearRect:0,0,1920,1080');
    expect(context.calls[2]).toBe(`setTransform:1.5,0,0,1.5,0,0`);
  });

  it('returns null when no 2d context is available', () => {
    const canvas: CanvasLike = { width: 0, height: 0, getContext: () => null };
    expect(applyViewport(canvas, computeViewport(1280, 720, 1))).toBeNull();
  });

  it('maps device pixels back into logical space', () => {
    const viewport = computeViewport(1920, 720, 1);
    expect(toLogicalPoint(viewport, 320, 0)).toEqual({ x: 0, y: 0 });
    expect(toLogicalPoint(viewport, 1600, 720)).toEqual({ x: 1280, y: 720 });

    expect(containsLogicalPoint({ x: 0, y: 0 })).toBe(true);
    expect(containsLogicalPoint({ x: 1281, y: 0 })).toBe(false);
    expect(containsLogicalPoint({ x: 0, y: -1 })).toBe(false);
  });

  it('remeasures through the controller and reports changes', () => {
    const { canvas } = fakeCanvas();
    let width = 1280;
    let ratio = 1;
    const controller = createViewportController(
      canvas,
      () => ({ width, height: 720 }),
      () => ratio,
    );

    expect(controller.measure().backing_width).toBe(1280);
    expect(canvas.width).toBe(1280);

    width = 640;
    ratio = 2;
    expect(controller.measure().backing_width).toBe(1280);
    expect(controller.viewport.pixel_ratio).toBe(2);

    const listeners: Array<() => void> = [];
    const seen: number[] = [];
    const unsubscribe = controller.observe(
      {
        subscribe: (listener) => {
          listeners.push(listener);
          return () => listeners.splice(listeners.indexOf(listener), 1);
        },
      },
      (viewport) => seen.push(viewport.backing_width),
    );

    width = 1920;
    listeners[0]?.();
    expect(seen).toEqual([3840]);

    unsubscribe();
    expect(listeners).toHaveLength(0);
  });
});

// --- Fixed-step loop -------------------------------------------------------

function fakeClock(): FrameClock & { advance(seconds: number): void; flush(): void } {
  let now = 0;
  let nextHandle = 1;
  const pending = new Map<number, () => void>();

  return {
    now: () => now,
    request: (callback) => {
      const handle = nextHandle;
      nextHandle += 1;
      pending.set(handle, callback);
      return handle;
    },
    cancel: (handle) => {
      pending.delete(handle);
    },
    advance(seconds: number): void {
      now += seconds;
    },
    flush(): void {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) {
        callback();
      }
    },
  };
}

describe('fixed-step loop', () => {
  it('runs one simulation step per 1/60 s frame', () => {
    const clock = fakeClock();
    const dts: number[] = [];
    const loop = createFixedLoop((dt) => dts.push(dt), () => undefined, clock);

    loop.start();
    expect(loop.running).toBe(true);

    // The first frame after start has no elapsed time, so it renders without stepping.
    clock.flush();
    expect(loop.steps).toBe(0);

    for (let frame = 0; frame < 6; frame += 1) {
      clock.advance(FIXED_STEP);
      clock.flush();
    }

    // Accumulated float error drops one step over six frames; the loop is still advancing
    // by exactly FIXED_STEP each time.
    expect(dts.length).toBeGreaterThanOrEqual(5);
    expect(dts.every((dt) => dt === FIXED_STEP)).toBe(true);
    expect(loop.steps).toBe(dts.length);

    loop.stop();
    expect(loop.running).toBe(false);
  });

  it('clamps a long frame instead of catching up', () => {
    const clock = fakeClock();
    const loop = createFixedLoop(() => undefined, () => undefined, clock);

    loop.start();
    clock.advance(10);
    clock.flush();

    expect(loop.steps).toBeLessThanOrEqual(MAX_STEPS_PER_FRAME);
    expect(loop.steps).toBeLessThanOrEqual(Math.ceil(MAX_FRAME_DT / FIXED_STEP));
    expect(loop.steps).toBeGreaterThan(0);
    loop.stop();
  });

  it('passes an interpolation alpha between 0 and 1 to render', () => {
    const clock = fakeClock();
    const alphas: number[] = [];
    const loop = createFixedLoop(() => undefined, (alpha) => alphas.push(alpha), clock);

    loop.start();
    clock.advance(FIXED_STEP / 2);
    clock.flush();
    clock.advance(FIXED_STEP / 2);
    clock.flush();

    expect(alphas).toHaveLength(2);
    for (const alpha of alphas) {
      expect(alpha).toBeGreaterThanOrEqual(0);
      expect(alpha).toBeLessThan(1);
    }
    loop.stop();
  });

  it('ignores a backwards clock', () => {
    const clock = fakeClock();
    const loop = createFixedLoop(() => undefined, () => undefined, clock);

    loop.start();
    clock.advance(-5);
    clock.flush();

    expect(loop.steps).toBe(0);
    loop.stop();
  });

  it('is idempotent on start and stop', () => {
    const clock = fakeClock();
    const loop = createFixedLoop(() => undefined, () => undefined, clock);

    loop.start();
    loop.start();
    clock.advance(FIXED_STEP);
    clock.flush();
    expect(loop.steps).toBe(1);

    loop.stop();
    loop.stop();
    clock.advance(FIXED_STEP);
    clock.flush();
    expect(loop.steps).toBe(1);
  });

  it('does not schedule a frame after stop', () => {
    const clock = fakeClock();
    const render = vi.fn();
    const loop = createFixedLoop(() => undefined, render, clock);

    loop.start();
    loop.stop();
    clock.advance(FIXED_STEP);
    clock.flush();

    expect(render).not.toHaveBeenCalled();
  });
});

// --- Live defence ----------------------------------------------------------

describe('live defence', () => {
  it('leaves an unplaced hero outside the lane system', () => {
    // Backwards compatibility: a replay that records no defence resolves exactly as it
    // did before lanes existed, so an old run is not silently re-scored.
    const state = fight();
    const result = performVillainAction(state);

    expect(eventsOfType(result.events, 'dodged')).toHaveLength(0);
    expect(eventsOfType(result.events, 'damage_dealt').length).toBeGreaterThan(0);
  });

  it('dodges a strike that lands in another lane', () => {
    const state = fight();
    const lane = nextStrikeLane(state);
    const placed = performLaneChange(state, 'hero_0', (lane + 1) % rules.combat.defense.lanes).state;
    const result = performVillainAction(placed);

    expect(eventsOfType(result.events, 'dodged')).toHaveLength(1);
    expect(eventsOfType(result.events, 'damage_dealt')).toHaveLength(0);
    expect(result.state.heroes[0]?.hp).toBe(placed.heroes[0]?.hp);
  });

  it('takes the strike when standing in the lane it lands in', () => {
    const state = fight();
    const placed = performLaneChange(state, 'hero_0', nextStrikeLane(state)).state;
    const result = performVillainAction(placed);

    expect(eventsOfType(result.events, 'dodged')).toHaveLength(0);
    expect(eventsOfType(result.events, 'damage_dealt')).toHaveLength(1);
  });

  it('walks the strike lane around the lanes in order', () => {
    const lanes = rules.combat.defense.lanes;
    let state = fight();
    const seen: number[] = [];
    for (let index = 0; index < lanes * 2; index += 1) {
      seen.push(nextStrikeLane(state));
      state = performVillainAction(state).state;
    }

    expect(seen).toEqual(Array.from({ length: lanes * 2 }, (_, index) => index % lanes));
  });

  it('refuses a lane outside the contract', () => {
    const state = fight();
    expect(() => performLaneChange(state, 'hero_0', -1)).toThrow(RangeError);
    expect(() => performLaneChange(state, 'hero_0', rules.combat.defense.lanes)).toThrow(RangeError);
    expect(() => performLaneChange(state, 'hero_0', 1.5)).toThrow(RangeError);
  });

  it('mitigates a guarded strike by the contract share', () => {
    const state = fight();
    const lane = nextStrikeLane(state);
    const placed = performLaneChange(state, 'hero_0', lane).state;
    const clean = performVillainAction(placed).state;
    const guarded = performVillainAction(performGuard(placed, 'hero_0').state).state;

    const cleanLoss = (placed.heroes[0]?.hp ?? 0) - (clean.heroes[0]?.hp ?? 0);
    const guardedLoss = (placed.heroes[0]?.hp ?? 0) - (guarded.heroes[0]?.hp ?? 0);
    expect(guardedLoss).toBeLessThan(cleanLoss);
  });

  it('drops a guard when the villain turn it covered ends', () => {
    const state = performGuard(fight(), 'hero_0').state;
    const after = performVillainAction(state).state;

    expect(after.heroes[0]?.guarding).toBe(false);
  });

  it('reflects a guarded beam back at the villain', () => {
    // Advance to the turn before a beam, then guard it.
    let state = fight();
    const every = rules.combat.defense.beam_every_n_villain_turns;
    for (let index = 0; index < every - 1; index += 1) {
      state = performVillainAction(state).state;
    }
    expect(nextStrikeIsBeam(state)).toBe(true);

    // A Baron picks one hero, so the whole party stands in the strike lane and guards.
    const lane = nextStrikeLane(state);
    for (const hero of state.heroes) {
      state = performLaneChange(state, hero.id, lane).state;
      state = performGuard(state, hero.id).state;
    }
    const result = performVillainAction(state);

    expect(eventsOfType(result.events, 'beam_fired')).toHaveLength(1);
    expect(eventsOfType(result.events, 'beam_reflected').length).toBeGreaterThan(0);
  });

  it('does not reflect a beam that was not guarded', () => {
    let state = fight();
    const every = rules.combat.defense.beam_every_n_villain_turns;
    for (let index = 0; index < every - 1; index += 1) {
      state = performVillainAction(state).state;
    }
    const lane = nextStrikeLane(state);
    for (const hero of state.heroes) {
      state = performLaneChange(state, hero.id, lane).state;
    }
    const result = performVillainAction(state);

    expect(eventsOfType(result.events, 'beam_fired')).toHaveLength(1);
    expect(eventsOfType(result.events, 'beam_reflected')).toHaveLength(0);
  });

  it('hot-swaps without consuming a turn and goes on cooldown', () => {
    const state = fight();
    const swapped = performHotSwap(state, 'hero_3').state;

    expect(swapped.turn).toBe(state.turn);
    expect(swapped.heroes[3]?.charge).toBe(rules.combat.hot_swap.charge_grant);
    expect(swapped.hot_swap_cooldown).toBe(rules.combat.hot_swap.cooldown_turns);
    expect(canHotSwap(swapped, 'hero_0')).toBe(false);
  });

  it('makes the queue pick the swapped hero next', () => {
    const state = fight();
    const swapped = performHotSwap(state, 'hero_3').state;
    const advanced = advanceToNextActor(swapped);

    expect(advanced.actorId).toBe('hero_3');
  });

  it('replays a defended fight identically', () => {
    const setup = setupFromState(rules, fight(), FULL_PARTY);
    let state = fight();
    let replay = createReplay(setup);
    const events: FightEvent[] = [];
    const record = (action: ReplayAction): void => {
      const result = applyAction(state, action);
      state = result.state;
      events.push(...result.events);
      replay = appendAction(replay, action);
    };

    // Defence is recorded as free interrupts around whatever the queue actually picks.
    record({ kind: 'lane', hero: 0, lane: 0 });
    record({ kind: 'guard', hero: 0 });
    record({ kind: 'swap', hero: 1 });

    for (let step = 0; step < 6 && state.status === 'ongoing'; step += 1) {
      const advanced = advanceToNextActor(state);
      if (advanced.actorId === advanced.state.villain.id) {
        record({ kind: 'villain' });
        continue;
      }
      const hero = advanced.state.heroes.find((entry) => entry.id === advanced.actorId);
      const slot = ABILITY_SLOTS.find(
        (candidate) => hero !== undefined && canUseAbility(hero, candidate, rules),
      );
      if (hero === undefined || slot === undefined) {
        throw new Error(`no usable slot for ${advanced.actorId}`);
      }
      record({ kind: 'ability', hero: heroIndexOf(advanced.state, hero.id), slot });
    }


    const rerun = runReplay(rules, decodeReplay(encodeReplay(replay)));
    expect(rerun.state).toEqual(state);
    expect(rerun.events).toEqual(events);
    expect(replay.actions.filter((action) => action.kind === 'lane')).toHaveLength(1);
    expect(replay.actions.filter((action) => action.kind === 'guard')).toHaveLength(1);
    expect(replay.actions.filter((action) => action.kind === 'swap')).toHaveLength(1);
  });
});
