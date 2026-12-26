/**
 * Pure combat math and the fight simulation.
 *
 * Every formula here is the TypeScript half of a cross-language contract:
 * `backend/app/core/rules_math.py` implements the same integer arithmetic and
 * `contracts/parity_vectors.json` pins both to identical outputs. Damage and scoring use
 * integer division only, floored at every step in the order the contract states, so the two
 * languages cannot drift.
 *
 * Determinism rules for this module:
 * - no React, no DOM, and no clock or ambient random source
 * - all randomness comes from `prng.ts`, with its state carried inside the fight state
 * - every mutation is a pure function returning the next state; nothing is mutated in place
 *
 * Gauges (CTB, Armor Break, Rage, Overload, Synergy, the BEYONDER COLLAPSE countdown) and
 * their limits all come from `rules.combat`. No threshold is written as a literal here.
 */

import type { PrngState } from './prng';
import { createPrng, nextInt, nextPercent } from './prng';
import type {
  Ability,
  AbilitySlot,
  Baron,
  BodyPart,
  CombatantStats,
  Doom,
  DoomPhase,
  GameRules,
  Hero,
  Perk,
  Rank,
  TierStats,
  VillainMove,
} from './rules';
import { findBodyPart, findHero, findVillain, heroStatsAt } from './rules';

// --- Pure formulas ---------------------------------------------------------

/** Inputs to `calcDamage`, named as the contract's formula names them. */
export interface DamageInput {
  readonly atk: number;
  readonly power_pct: number;
  readonly def: number;
  readonly crit: boolean;
  readonly target_broken: boolean;
  readonly crit_mult_pct: number;
  readonly break_mult_pct: number;
  /** The struck body part's damage scale, or 100 for an unaimed strike. */
  readonly body_part_pct: number;
}

/**
 * Outgoing damage, minimum 1.
 *
 * Order is fixed by `formulas.calc_damage`: base, crit, break, body part, then defense
 * mitigation, flooring at each step. Reordering any two steps changes the result.
 */
export function calcDamage(input: DamageInput): number {
  let raw = Math.floor((input.atk * input.power_pct) / 100);
  if (input.crit) {
    raw = Math.floor((raw * input.crit_mult_pct) / 100);
  }
  if (input.target_broken) {
    raw = Math.floor((raw * input.break_mult_pct) / 100);
  }
  raw = Math.floor((raw * input.body_part_pct) / 100);
  const mitigated = Math.floor((raw * 100) / (100 + input.def));
  return Math.max(1, mitigated);
}

/** Defense mitigation only. This is the base a reflect is computed from. */
export function calcMitigated(raw: number, def: number): number {
  return Math.floor((raw * 100) / (100 + def));
}

/** Damage that reaches HP after mitigation and shield absorption. */
export function calcIncomingDamage(raw: number, def: number, shield: number): number {
  const mitigated = calcMitigated(raw, def);
  const absorbed = Math.min(shield, mitigated);
  return mitigated - absorbed;
}

/** Reflected damage, clamped to the cap. */
export function calcCapReflect(
  mitigated: number,
  reflect_pct: number,
  reflect_cap: number,
): number {
  return Math.min(Math.floor((mitigated * reflect_pct) / 100), reflect_cap);
}

/** Points for finishing under par. Never negative. */
export function calcTurnBonus(
  par_turns: number,
  turns_taken: number,
  points_per_turn_saved: number,
): number {
  return Math.max(0, par_turns - turns_taken) * points_per_turn_saved;
}

/** Inputs to `calcScore`, named as the contract's formula names them. */
export interface ScoreInput {
  readonly base_points: number;
  readonly par_turns: number;
  readonly turns_taken: number;
  readonly no_damage: boolean;
  readonly difficulty_pct: number;
  readonly points_per_turn_saved: number;
  readonly par_bonus: number;
  readonly no_damage_bonus: number;
}

/** Final score for a cleared run. */
export function calcScore(input: ScoreInput): number {
  let raw =
    input.base_points + calcTurnBonus(input.par_turns, input.turns_taken, input.points_per_turn_saved);
  if (input.no_damage) {
    raw += input.no_damage_bonus;
  }
  if (input.turns_taken <= input.par_turns) {
    raw += input.par_bonus;
  }
  return Math.floor((raw * input.difficulty_pct) / 100);
}

/** Score credited to a co-op assist, per the assist multiplier. */
export function calcAssistScore(score: number, assist_mult_pct: number): number {
  return Math.floor((score * assist_mult_pct) / 100);
}

/** Highest rank whose cutoff the score meets, falling back to `C`. */
export function rankForScore(score: number, cutoffs: Readonly<Record<Rank, number>>): Rank {
  const ordered: readonly Rank[] = ['S+', 'S', 'A', 'B'];
  for (const rank of ordered) {
    if (score >= cutoffs[rank]) {
      return rank;
    }
  }
  return 'C';
}

// --- Fight state -----------------------------------------------------------

export interface HeroCombatant {
  readonly kind: 'hero';
  readonly id: string;
  readonly side: 'party';
  readonly hero_id: string;
  readonly name: string;
  readonly tier: number;
  readonly max_hp: number;
  readonly hp: number;
  readonly atk: number;
  readonly def: number;
  readonly spd: number;
  readonly crit: number;
  readonly energy: number;
  readonly shield: number;
  readonly charge: number;
  /** Reflect granted by a Team-Up, as a share of mitigated damage. */
  readonly reflect_pct: number;
  readonly reflect_cap: number;
  readonly cooldowns: Readonly<Record<AbilitySlot, number>>;
  readonly perk_id: string;
  /** Lane the hero stands in, or null while they have never been placed in one. */
  readonly lane: number | null;
  /** True while the hero is guarding; cleared when the villain's next turn resolves. */
  readonly guarding: boolean;
}

export interface VillainCombatant {
  readonly kind: 'villain';
  readonly id: string;
  readonly side: 'enemy';
  readonly villain_id: string;
  readonly name: string;
  readonly max_hp: number;
  readonly hp: number;
  readonly atk: number;
  readonly def: number;
  readonly spd: number;
  readonly crit: number;
  readonly shield: number;
  readonly charge: number;
  /** Armor pips accumulated toward a break. */
  readonly armor_pips: number;
  /** Pips at which the armor shatters. */
  readonly break_pips: number;
  /** The villain's own turns of Stagger remaining. */
  readonly stagger_turns: number;
  readonly rage: number;
  /** The villain's own turns of Overload remaining. */
  readonly overload_turns: number;
  readonly weaknesses: readonly string[];
  /** Doom only: 1-based phase index. */
  readonly phase: number;
  readonly move_index: number;
  readonly collapse_countdown: number | null;
  /** True while a Doom phase transition plays out; the villain cannot be damaged. */
  readonly invulnerable: boolean;
}

export type Combatant = HeroCombatant | VillainCombatant;

export type FightStatus = 'ongoing' | 'won' | 'lost';

export interface FightState {
  readonly rules: GameRules;
  readonly seed: number;
  readonly prng: PrngState;
  readonly villain_id: string;
  readonly difficulty_id: string;
  readonly turn: number;
  readonly heroes: readonly HeroCombatant[];
  readonly villain: VillainCombatant;
  readonly synergy_gauge: number;
  readonly team_up_cooldowns: Readonly<Record<string, number>>;
  readonly status: FightStatus;
  /** True once any hero has lost HP, forfeiting the no-damage bonus. */
  readonly damage_taken: boolean;
  readonly pending_phase_transition: boolean;
  /** How many of the villain's turns have actually struck, which fixes the lane and the beam. */
  readonly villain_strikes: number;
  /** Turns left before another hot-swap may be used. */
  readonly hot_swap_cooldown: number;
}

export type FightEvent =
  | { readonly type: 'turn_started'; readonly actor_id: string; readonly turn: number }
  | { readonly type: 'ability_used'; readonly actor_id: string; readonly ability_id: string }
  | {
      readonly type: 'damage_dealt';
      readonly actor_id: string;
      readonly target_id: string;
      readonly amount: number;
      readonly crit: boolean;
      readonly blocked_by_shield: number;
      /** The body part an aimed hero strike landed on; absent for every other strike. */
      readonly body_part?: string;
    }
  | { readonly type: 'reflected'; readonly target_id: string; readonly amount: number }
  | { readonly type: 'healed'; readonly target_id: string; readonly amount: number }
  | { readonly type: 'shield_gained'; readonly target_id: string; readonly amount: number }
  | {
      readonly type: 'armor_pips_added';
      readonly target_id: string;
      readonly amount: number;
      readonly total: number;
    }
  | { readonly type: 'armor_broken'; readonly target_id: string }
  | { readonly type: 'stagger_ended'; readonly target_id: string }
  | {
      readonly type: 'rage_changed';
      readonly target_id: string;
      readonly amount: number;
      readonly total: number;
    }
  | { readonly type: 'overload_started'; readonly target_id: string }
  | { readonly type: 'overload_ended'; readonly target_id: string }
  | { readonly type: 'synergy_changed'; readonly amount: number; readonly total: number }
  | { readonly type: 'team_up_used'; readonly synergy_id: string; readonly actor_id: string }
  | { readonly type: 'phase_transition_started'; readonly phase: number }
  | { readonly type: 'phase_changed'; readonly phase: number }
  | { readonly type: 'collapse_announced'; readonly turns: number }
  | { readonly type: 'collapse_countdown'; readonly turns_left: number }
  | { readonly type: 'collapse_delayed'; readonly turns_left: number }
  | { readonly type: 'collapse_resolved'; readonly damage: number }
  | { readonly type: 'combatant_down'; readonly target_id: string }
  | { readonly type: 'lane_changed'; readonly target_id: string; readonly lane: number }
  | { readonly type: 'guard_raised'; readonly target_id: string }
  | { readonly type: 'dodged'; readonly target_id: string; readonly lane: number }
  | { readonly type: 'guarded'; readonly target_id: string; readonly amount: number }
  | { readonly type: 'beam_fired'; readonly lane: number }
  | { readonly type: 'beam_reflected'; readonly target_id: string; readonly amount: number }
  | { readonly type: 'hot_swapped'; readonly target_id: string }
  | { readonly type: 'fight_ended'; readonly status: 'won' | 'lost' };

export interface FightResult {
  readonly state: FightState;
  readonly events: readonly FightEvent[];
}

// --- Construction ----------------------------------------------------------

export interface HeroSetup {
  readonly hero_id: string;
  readonly tier: number;
}

/**
 * Build the opening fight state for a party against one villain.
 *
 * A Doom fight starts on phase 1 and transitions later, so the opening stats come from the
 * first phase rather than the boss's total HP.
 */
export function createFight(
  rules: GameRules,
  villainId: string,
  heroes: readonly HeroSetup[],
  difficultyId: string,
  seed: number,
): FightState {
  if (heroes.length === 0 || heroes.length > rules.game.max_heroes_per_run) {
    throw new RangeError(
      `a run takes 1..${rules.game.max_heroes_per_run} heroes, got ${heroes.length}`,
    );
  }
  if (!rules.difficulty.some((entry) => entry.id === difficultyId)) {
    throw new RangeError(`unknown difficulty ${difficultyId}`);
  }

  const villain = findVillain(rules, villainId);
  if (villain === undefined) {
    throw new RangeError(`unknown villain ${villainId}`);
  }

  return {
    rules,
    seed,
    prng: createPrng(seed),
    villain_id: villainId,
    difficulty_id: difficultyId,
    turn: 0,
    heroes: heroes.map((setup, index) => {
      const hero = findHero(rules, setup.hero_id);
      if (hero === undefined) {
        throw new RangeError(`unknown hero ${setup.hero_id}`);
      }
      return toHeroCombatant(hero, heroStatsAt(hero, setup.tier), index, rules);
    }),
    villain: toVillainCombatant(villain, 1),
    synergy_gauge: rules.combat.synergy.min,
    team_up_cooldowns: {},
    status: 'ongoing',
    damage_taken: false,
    pending_phase_transition: false,
    villain_strikes: 0,
    hot_swap_cooldown: 0,
  };
}

function toHeroCombatant(
  hero: Hero,
  stats: TierStats,
  index: number,
  rules: GameRules,
): HeroCombatant {
  return {
    kind: 'hero',
    id: `hero_${index}`,
    side: 'party',
    hero_id: hero.id,
    name: hero.name,
    tier: stats.tier,
    max_hp: stats.hp,
    hp: stats.hp,
    atk: stats.atk,
    def: stats.def,
    spd: stats.spd,
    crit: stats.crit,
    energy: rules.game.energy_start,
    shield: 0,
    charge: 0,
    reflect_pct: 0,
    reflect_cap: 0,
    cooldowns: { basic: 0, skill: 0, ult: 0 },
    perk_id: hero.s_rank_perk.id,
    lane: null,
    guarding: false,
  };
}

/** The stat block a villain is currently fighting with. */
export function villainStats(villain: Baron | Doom, phase: number): CombatantStats {
  if (villain.baron) {
    return villain;
  }
  const found = villain.phases.find((entry) => entry.id === phase);
  if (found === undefined) {
    throw new RangeError(`${villain.id} has no phase ${phase}`);
  }
  return found;
}

function toVillainCombatant(villain: Baron | Doom, phase: number): VillainCombatant {
  const stats = villainStats(villain, phase);
  const maxHp = villain.baron ? villain.hp : (stats as DoomPhase).hp;
  return {
    kind: 'villain',
    id: 'villain',
    side: 'enemy',
    villain_id: villain.id,
    name: villain.name,
    max_hp: maxHp,
    hp: maxHp,
    atk: stats.atk,
    def: stats.def,
    spd: stats.spd,
    crit: stats.crit,
    shield: 0,
    charge: 0,
    armor_pips: 0,
    break_pips: stats.break_pips,
    stagger_turns: 0,
    rage: 0,
    overload_turns: 0,
    weaknesses: stats.weaknesses,
    phase,
    move_index: 0,
    collapse_countdown: null,
    invulnerable: false,
  };
}

// --- Turn queue ------------------------------------------------------------

/**
 * Advance the CTB queue until someone is ready to act.
 *
 * Each tick adds every living combatant's `spd` to its charge. The first combatant at or
 * above `ctb_threshold` acts and has the threshold subtracted, so no charge is lost. Ties
 * resolve by actor index ascending, which is what makes the queue deterministic.
 *
 * A single tick can never be enough for a slow actor, so this loops. The bound is the
 * threshold itself: with a positive speed, at most `threshold` ticks reach it.
 */
export function advanceToNextActor(state: FightState): { state: FightState; actorId: string } {
  if (state.status !== 'ongoing') {
    throw new Error('the fight is over');
  }

  const threshold = state.rules.combat.turn_queue.ctb_threshold;
  let actors: Combatant[] = [...state.heroes, state.villain].filter(isAlive);

  for (let tick = 0; tick <= threshold; tick += 1) {
    actors = actors.map((actor) => ({ ...actor, charge: actor.charge + actor.spd }));
    const ready = firstReady(actors, threshold);

    if (ready === undefined) {
      continue;
    }

    const advanced = actors.map((actor) =>
      actor.id === ready.id ? { ...actor, charge: actor.charge - threshold } : actor,
    );

    return {
      state: {
        ...state,
        turn: state.turn + 1,
        // A hero's cooldowns tick down on every turn taken by anyone, so a slow hero's
        // skill is not artificially kept unavailable.
        heroes: advanced.filter(isHero).map((hero) => ({
          ...hero,
          cooldowns: tickDown(hero.cooldowns),
        })),
        villain: advanced.find(isVillain) ?? state.villain,
        hot_swap_cooldown: Math.max(0, state.hot_swap_cooldown - 1),
      },
      actorId: ready.id,
    };
  }

  throw new Error('turn queue failed to produce an actor');
}

function firstReady(actors: readonly Combatant[], threshold: number): Combatant | undefined {
  for (const actor of actors) {
    if (actor.charge >= threshold) {
      return actor;
    }
  }
  return undefined;
}

function isAlive(combatant: Combatant): boolean {
  return combatant.hp > 0;
}

function isHero(combatant: Combatant): combatant is HeroCombatant {
  return combatant.kind === 'hero';
}

function isVillain(combatant: Combatant): combatant is VillainCombatant {
  return combatant.kind === 'villain';
}

function tickDown(cooldowns: Readonly<Record<AbilitySlot, number>>): Record<AbilitySlot, number> {
  return {
    basic: Math.max(0, cooldowns.basic - 1),
    skill: Math.max(0, cooldowns.skill - 1),
    ult: Math.max(0, cooldowns.ult - 1),
  };
}

// --- Queries ---------------------------------------------------------------

/** The ability a hero has in a slot. */
export function abilityFor(hero: HeroCombatant, slot: AbilitySlot, rules: GameRules): Ability {
  const heroDef = findHero(rules, hero.hero_id);
  if (heroDef === undefined) {
    throw new RangeError(`unknown hero ${hero.hero_id}`);
  }
  return heroDef.kit[slot];
}

/** Whether a hero may use the given slot right now. */
export function canUseAbility(hero: HeroCombatant, slot: AbilitySlot, rules: GameRules): boolean {
  if (hero.hp <= 0) {
    return false;
  }
  if (hero.cooldowns[slot] > 0) {
    return false;
  }
  return hero.energy >= abilityFor(hero, slot, rules).energy_cost;
}

/** Whether a Team-Up may be fired right now. */
export function canUseTeamUp(state: FightState, synergyId: string): boolean {
  const teamUp = state.rules.combat.team_up;
  const synergy = state.rules.synergies.find((entry) => entry.id === synergyId);
  if (synergy === undefined || state.status !== 'ongoing') {
    return false;
  }
  if ((state.team_up_cooldowns[synergyId] ?? 0) > 0) {
    return false;
  }
  if (state.synergy_gauge < teamUp.gauge_cost) {
    return false;
  }
  if (teamUp.requires_full_gauge && state.synergy_gauge < state.rules.combat.synergy.max) {
    return false;
  }
  const present = new Set(state.heroes.filter(isAlive).map((hero) => hero.hero_id));
  return synergy.heroes.every((id) => present.has(id));
}

/**
 * Whether a hero may be hot-swapped in right now.
 *
 * A hot-swap is a free interrupt: it does not consume a turn, it only raises the target's
 * charge so the queue picks them next. It is refused while the previous swap is still on
 * cooldown, while the fight is over, or while a Doom phase transition is presenting.
 */
export function canHotSwap(state: FightState, heroId: string): boolean {
  if (state.status !== 'ongoing' || state.pending_phase_transition) {
    return false;
  }
  if (state.hot_swap_cooldown > 0) {
    return false;
  }
  const hero = state.heroes.find((entry) => entry.id === heroId);
  return hero !== undefined && hero.hp > 0;
}

/**
 * Hot-swap a hero in: a free interrupt that makes the queue pick them next.
 *
 * The turn queue is untouched, so whoever was about to act still acts. Only the target's
 * charge changes, and the swap goes on cooldown.
 */
export function performHotSwap(state: FightState, heroId: string): FightResult {
  if (!canHotSwap(state, heroId)) {
    throw new Error(`hot-swap to ${heroId} is not available`);
  }
  const swap = state.rules.combat.hot_swap;
  const events: FightEvent[] = [{ type: 'hot_swapped', target_id: heroId }];
  const working: FightState = {
    ...state,
    heroes: state.heroes.map((hero) =>
      hero.id === heroId ? { ...hero, charge: Math.max(hero.charge, swap.charge_grant) } : hero,
    ),
    hot_swap_cooldown: swap.cooldown_turns,
  };
  return { state: working, events };
}

/**
 * Move a hero into a lane.
 *
 * Placing a hero is a free interrupt: it consumes no turn and leaves the queue alone. A
 * lane outside `combat.defense.lanes` is refused rather than clamped, so a replay cannot
 * smuggle in a position the stage could never have shown.
 */
export function performLaneChange(state: FightState, heroId: string, lane: number): FightResult {
  if (state.status !== 'ongoing') {
    throw new Error('the fight is over');
  }
  const lanes = state.rules.combat.defense.lanes;
  if (!Number.isInteger(lane) || lane < 0 || lane >= lanes) {
    throw new RangeError(`lane must be an integer in 0..${String(lanes - 1)}, got ${String(lane)}`);
  }
  const hero = state.heroes.find((entry) => entry.id === heroId);
  if (hero === undefined) {
    throw new RangeError(`unknown combatant ${heroId}`);
  }
  if (hero.hp <= 0) {
    throw new Error(`${heroId} is down`);
  }
  const events: FightEvent[] = [{ type: 'lane_changed', target_id: heroId, lane }];
  const working: FightState = {
    ...state,
    heroes: state.heroes.map((entry) =>
      entry.id === heroId ? { ...entry, lane, guarding: false } : entry,
    ),
  };
  return { state: working, events };
}

/**
 * Raise a guard for one villain turn.
 *
 * Like a lane change this is a free interrupt. The guard lasts until the villain's next
 * turn resolves, so it is recorded as an action and re-derived on replay rather than
 * being timed.
 */
export function performGuard(state: FightState, heroId: string): FightResult {
  if (state.status !== 'ongoing') {
    throw new Error('the fight is over');
  }
  const hero = state.heroes.find((entry) => entry.id === heroId);
  if (hero === undefined) {
    throw new RangeError(`unknown combatant ${heroId}`);
  }
  if (hero.hp <= 0) {
    throw new Error(`${heroId} is down`);
  }
  const events: FightEvent[] = [{ type: 'guard_raised', target_id: heroId }];
  const working: FightState = {
    ...state,
    heroes: state.heroes.map((entry) =>
      entry.id === heroId ? { ...entry, guarding: true } : entry,
    ),
  };
  return { state: working, events };
}

/** The lane the villain's next strike lands in. Derived from the strike count, never drawn. */
export function nextStrikeLane(state: FightState): number {
  return state.villain_strikes % state.rules.combat.defense.lanes;
}

/** Whether the villain's next strike is a gold beam a guard can reflect. */
export function nextStrikeIsBeam(state: FightState): boolean {
  const every = state.rules.combat.defense.beam_every_n_villain_turns;
  return (state.villain_strikes + 1) % every === 0;
}

/** The villain's current move, cycling through its phase move list. */
export function currentVillainMove(state: FightState): VillainMove {
  const villain = findVillain(state.rules, state.villain.villain_id);
  if (villain === undefined || villain.baron) {
    throw new Error(`${state.villain.villain_id} has no phase moves`);
  }
  const phase = villain.phases.find((entry) => entry.id === state.villain.phase);
  if (phase === undefined || phase.moves.length === 0) {
    throw new Error(`${state.villain.villain_id} phase ${state.villain.phase} has no moves`);
  }
  const move = phase.moves[state.villain.move_index % phase.moves.length];
  if (move === undefined) {
    throw new Error('move index out of range');
  }
  return move;
}

/** Total turns taken, used by the scoring formula. */
export function turnsTaken(state: FightState): number {
  return state.turn;
}

// --- Actions ---------------------------------------------------------------

/**
 * Resolve a hero's turn.
 *
 * `partId` aims the ability at one of the contract's villain body parts. Omitting it
 * resolves as the neutral default part, so an unaimed action prices exactly as before.
 */
export function performHeroAction(
  state: FightState,
  heroId: string,
  slot: AbilitySlot,
  partId?: string,
): FightResult {
  if (state.status !== 'ongoing') {
    throw new Error('the fight is over');
  }
  const hero = state.heroes.find((entry) => entry.id === heroId);
  if (hero === undefined) {
    throw new RangeError(`unknown combatant ${heroId}`);
  }
  if (!canUseAbility(hero, slot, state.rules)) {
    throw new Error(`${heroId} cannot use ${slot}`);
  }

  const ability = abilityFor(hero, slot, state.rules);
  const events: FightEvent[] = [
    { type: 'turn_started', actor_id: hero.id, turn: state.turn },
    { type: 'ability_used', actor_id: hero.id, ability_id: ability.id },
  ];

  // A hero ability always resolves against the single enemy; "all" only matters when a
  // fight has more than one enemy, which the engine does not model yet.
  let working = strikeVillain(state, hero, ability, events, findBodyPart(state.rules, partId));
  working = applyHeroSelfEffects(working, hero.id, ability, events);
  working = addSynergy(working, state.rules.combat.synergy.gain_by_slot[slot], events);
  working = spendAbility(working, hero.id, slot, ability);

  return settle(working, events);
}

/**
 * Fire a Team-Up as a free interrupt.
 *
 * The turn queue is untouched: the acting hero keeps their turn, and only the Synergy
 * gauge and the Team-Up cooldown change.
 */
export function performTeamUp(state: FightState, synergyId: string, actorId: string): FightResult {
  if (!canUseTeamUp(state, synergyId)) {
    throw new Error(`team-up ${synergyId} is not available`);
  }
  const synergy = state.rules.synergies.find((entry) => entry.id === synergyId);
  if (synergy === undefined) {
    throw new RangeError(`unknown synergy ${synergyId}`);
  }
  const actor = state.heroes.find((hero) => hero.id === actorId);
  if (actor === undefined) {
    throw new RangeError(`unknown combatant ${actorId}`);
  }

  const events: FightEvent[] = [
    { type: 'team_up_used', synergy_id: synergy.id, actor_id: actorId },
  ];
  let working = state;

  if ((synergy.power_pct ?? 0) > 0) {
    working = strikeVillain(
      working,
      actor,
      {
        id: synergy.id,
        name: synergy.name,
        // A Team-Up resolves at once, so it carries the fastest archetype and no travel.
        archetype: 'blast',
        travel_ticks: 1,
        power_pct: synergy.power_pct ?? 0,
        cooldown_turns: synergy.cooldown_turns,
        // Team-Ups resolve immediately and never use a hero magazine or attack level.
        charges: 1,
        reload_ticks: 1,
        level_power_bonus_pct: 0,
        max_level: 1,
        level_costs: [],
        energy_cost: 0,
        energy_gain: 0,
        break_pips: synergy.break_pips ?? 0,
        target: 'all',
      },
      events,
      // A Team-Up is not aimed: it lands on the neutral default part.
      findBodyPart(state.rules),
    );
  }

  if (synergy.shield_hp !== undefined) {
    const amount = synergy.shield_hp;
    working = {
      ...working,
      heroes: working.heroes.map((hero) =>
        isAlive(hero) ? { ...hero, shield: hero.shield + amount } : hero,
      ),
    };
    for (const hero of working.heroes.filter(isAlive)) {
      events.push({ type: 'shield_gained', target_id: hero.id, amount });
    }
  }

  // A Team-Up that carries a reflect ward grants it to every living hero until the fight
  // ends or another ward replaces it. Only the stronger ward is kept.
  if (synergy.reflect_pct !== undefined && synergy.reflect_cap !== undefined) {
    const { reflect_pct: pct, reflect_cap: cap } = synergy;
    working = {
      ...working,
      heroes: working.heroes.map((hero) =>
        isAlive(hero) && pct > hero.reflect_pct ? { ...hero, reflect_pct: pct, reflect_cap: cap } : hero,
      ),
    };
  }

  const cost = state.rules.combat.team_up.gauge_cost;
  working = {
    ...working,
    synergy_gauge: working.synergy_gauge - cost,
    team_up_cooldowns: { ...working.team_up_cooldowns, [synergyId]: synergy.cooldown_turns },
  };
  events.push({ type: 'synergy_changed', amount: -cost, total: working.synergy_gauge });

  return settle(working, events);
}

/** Resolve the villain's turn. */
export function performVillainAction(state: FightState): FightResult {
  if (state.status !== 'ongoing') {
    throw new Error('the fight is over');
  }

  const events: FightEvent[] = [
    { type: 'turn_started', actor_id: state.villain.id, turn: state.turn },
  ];

  // A staggered villain loses its turn entirely.
  if (state.villain.stagger_turns > 0) {
    const next: FightState = {
      ...state,
      villain: { ...state.villain, stagger_turns: state.villain.stagger_turns - 1 },
    };
    events.push({ type: 'stagger_ended', target_id: state.villain.id });
    return settle(endVillainTurn(clearGuards(next), events), events);
  }

  const villain = findVillain(state.rules, state.villain.villain_id);
  if (villain === undefined) {
    throw new RangeError(`unknown villain ${state.villain.villain_id}`);
  }

  // The lane and the beam are read before the counter advances, so the telegraph the
  // stage showed is exactly the strike the engine resolves.
  const lane = nextStrikeLane(state);
  const beam = nextStrikeIsBeam(state);
  const strike: FightState = { ...state, villain_strikes: state.villain_strikes + 1 };
  const working = villain.baron
    ? baronStrike(strike, events, lane, beam)
    : phaseMove(strike, events, lane, beam);

  return settle(endVillainTurn(clearGuards(working), events), events);
}

/** A guard lasts exactly one villain turn, so it comes down as that turn ends. */
function clearGuards(state: FightState): FightState {
  if (!state.heroes.some((hero) => hero.guarding)) {
    return state;
  }
  return {
    ...state,
    heroes: state.heroes.map((hero) => (hero.guarding ? { ...hero, guarding: false } : hero)),
  };
}

// --- Strike resolution -----------------------------------------------------

function strikeVillain(
  state: FightState,
  actor: HeroCombatant,
  ability: Ability,
  events: FightEvent[],
  part: BodyPart,
): FightState {
  const perk = perkFor(state.rules, actor.hero_id);
  const critChance = actor.crit + (isBroken(state) ? (perk?.crit_bonus_vs_broken ?? 0) : 0);
  const roll = nextPercent(state.prng, clampPercent(critChance));
  const crit = roll.hit;
  let working: FightState = { ...state, prng: roll.state };

  if (working.villain.invulnerable) {
    events.push({
      type: 'damage_dealt',
      actor_id: actor.id,
      target_id: working.villain.id,
      amount: 0,
      crit,
      blocked_by_shield: 0,
      body_part: part.id,
    });
    return working;
  }

  const damage = calcDamage({
    atk: actor.atk,
    power_pct: ability.power_pct,
    def: working.villain.def,
    crit,
    target_broken: isBroken(working),
    crit_mult_pct: working.rules.constants.crit_mult_pct,
    break_mult_pct: working.rules.constants.break_mult_pct,
    body_part_pct: part.damage_pct,
  });

  const blocked = Math.min(working.villain.shield, damage);
  const hpDamage = damage - blocked;
  const villain: VillainCombatant = {
    ...working.villain,
    hp: Math.max(0, working.villain.hp - hpDamage),
    shield: working.villain.shield - blocked,
  };

  events.push({
    type: 'damage_dealt',
    actor_id: actor.id,
    target_id: villain.id,
    amount: hpDamage,
    crit,
    blocked_by_shield: blocked,
    body_part: part.id,
  });
  if (villain.hp === 0) {
    events.push({ type: 'combatant_down', target_id: villain.id });
  }

  working = { ...working, villain };
  const pips = ability.break_pips + part.extra_break_pips + (perk?.extra_break_pips ?? 0);
  working = addArmorPips(working, pips, events);
  return addRage(working, working.rules.combat.rage.gain_per_hit, events);
}

/** A Broken villain is staggered: it takes break damage and loses its next turn. */
export function isBroken(state: FightState): boolean {
  return state.villain.stagger_turns > 0;
}

function perkFor(rules: GameRules, heroId: string): Perk | undefined {
  return findHero(rules, heroId)?.s_rank_perk;
}

function applyHeroSelfEffects(
  state: FightState,
  heroId: string,
  ability: Ability,
  events: FightEvent[],
): FightState {
  let working = state;

  if (ability.shield_hp !== undefined) {
    const amount = ability.shield_hp;
    working = {
      ...working,
      heroes: working.heroes.map((hero) =>
        hero.id === heroId ? { ...hero, shield: hero.shield + amount } : hero,
      ),
    };
    events.push({ type: 'shield_gained', target_id: heroId, amount });
  }

  if (ability.heal_hp !== undefined) {
    const amount = ability.heal_hp;
    working = {
      ...working,
      heroes: working.heroes.map((hero) =>
        hero.id === heroId ? { ...hero, hp: Math.min(hero.max_hp, hero.hp + amount) } : hero,
      ),
    };
    events.push({ type: 'healed', target_id: heroId, amount });

    // A heal that carries break guard shaves armor pips off the enemy, buying the party
    // time before the next break.
    const caster = working.heroes.find((hero) => hero.id === heroId);
    const guard = caster === undefined ? 0 : (perkFor(working.rules, caster.hero_id)?.heal_break_guard_pips ?? 0);
    if (guard > 0 && working.villain.armor_pips > 0 && working.villain.stagger_turns === 0) {
      const total = Math.max(0, working.villain.armor_pips - guard);
      events.push({
        type: 'armor_pips_added',
        target_id: working.villain.id,
        amount: total - working.villain.armor_pips,
        total,
      });
      working = { ...working, villain: { ...working.villain, armor_pips: total } };
    }
  }

  return working;
}

function spendAbility(
  state: FightState,
  heroId: string,
  slot: AbilitySlot,
  ability: Ability,
): FightState {
  return {
    ...state,
    heroes: state.heroes.map((hero) =>
      hero.id === heroId
        ? {
            ...hero,
            energy: clampEnergy(hero.energy - ability.energy_cost + ability.energy_gain, state.rules),
            cooldowns: { ...hero.cooldowns, [slot]: ability.cooldown_turns },
          }
        : hero,
    ),
  };
}

function baronStrike(
  state: FightState,
  events: FightEvent[],
  lane: number,
  beam: boolean,
): FightState {
  const attack = state.rules.combat.villain_attack;
  const targets =
    attack.baron_target === 'all' ? state.heroes.filter(isAlive) : pickHeroTarget(state);
  let working = state;

  for (const target of targets) {
    working = villainHit(working, target, attack.baron_power_pct, events, false, lane, beam);
  }
  return working;
}

function phaseMove(
  state: FightState,
  events: FightEvent[],
  lane: number,
  beam: boolean,
): FightState {
  const move = currentVillainMove(state);
  const collapse = state.rules.combat.beyonder_collapse;

  if (move.id !== collapse.move_id) {
    const targets =
      move.target === 'all' ? state.heroes.filter(isAlive) : pickHeroTarget(state);
    let working = state;
    for (const target of targets) {
      working = villainHit(working, target, move.power_pct, events, false, lane, beam);
    }
    return {
      ...working,
      villain: { ...working.villain, move_index: working.villain.move_index + 1 },
    };
  }

  // BEYONDER COLLAPSE announces itself and counts down on Doom's own turns.
  if (state.villain.collapse_countdown === null) {
    events.push({ type: 'collapse_announced', turns: collapse.countdown_turns });
    return {
      ...state,
      villain: { ...state.villain, collapse_countdown: collapse.countdown_turns },
    };
  }

  if (state.villain.collapse_countdown > 1) {
    const left = state.villain.collapse_countdown - 1;
    events.push({ type: 'collapse_countdown', turns_left: left });
    return { ...state, villain: { ...state.villain, collapse_countdown: left } };
  }

  let working: FightState = { ...state, villain: { ...state.villain, collapse_countdown: null } };
  let total = 0;
  for (const target of working.heroes.filter(isAlive)) {
    // Unblockable: it bypasses shields entirely.
    working = villainHit(working, target, move.power_pct, events, true, lane, beam);
    total += lastDamageTo(target.id, events);
  }
  events.push({ type: 'collapse_resolved', damage: total });
  return working;
}

function lastDamageTo(targetId: string, events: readonly FightEvent[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'damage_dealt' && event.target_id === targetId) {
      return event.amount;
    }
  }
  return 0;
}

function pickHeroTarget(state: FightState): HeroCombatant[] {
  const alive = state.heroes.filter(isAlive);
  if (alive.length === 0) {
    return [];
  }
  const draw = nextInt(state.prng, alive.length);
  const target = alive[draw.index];
  return target === undefined ? [] : [target];
}

function villainHit(
  state: FightState,
  target: HeroCombatant,
  powerPct: number,
  events: FightEvent[],
  unblockable = false,
  lane = -1,
  beam = false,
): FightState {
  // A hero who has been placed in a lane and is standing somewhere else has dodged. A
  // hero who was never placed is outside the lane system and is hit exactly as before,
  // so a replay that records no defence resolves the way it always did.
  if (lane >= 0 && target.lane !== null && target.lane !== lane) {
    events.push({ type: 'dodged', target_id: target.id, lane: target.lane });
    return state;
  }

  const roll = nextPercent(state.prng, clampPercent(state.villain.crit));
  const crit = roll.hit;
  let working: FightState = { ...state, prng: roll.state };

  const overload = working.villain.overload_turns > 0;
  const effectivePower = overload
    ? Math.floor((powerPct * working.rules.combat.overload.power_pct) / 100)
    : powerPct;

  const damage = calcDamage({
    atk: working.villain.atk,
    power_pct: effectivePower,
    def: target.def,
    crit,
    target_broken: false,
    crit_mult_pct: working.rules.constants.crit_mult_pct,
    break_mult_pct: working.rules.constants.break_mult_pct,
    // Only hero attacks are aimed; a villain strike is never scaled by a body part.
    body_part_pct: 100,
  });

  // A guard cuts the strike before shields are consulted, so guarding a beam still costs
  // something but never as much as taking it clean.
  const defense = working.rules.combat.defense;
  const guarded = target.guarding;
  const afterGuard = guarded ? Math.floor((damage * (100 - defense.guard_mitigation_pct)) / 100) : damage;
  const blocked = unblockable ? 0 : Math.min(target.shield, afterGuard);
  const hpDamage = afterGuard - blocked;
  if (guarded) {
    events.push({ type: 'guarded', target_id: target.id, amount: damage - afterGuard });
  }
  if (beam) {
    events.push({ type: 'beam_fired', lane });
  }
  const hero: HeroCombatant = {
    ...target,
    hp: Math.max(0, target.hp - hpDamage),
    shield: target.shield - blocked,
  };

  events.push({
    type: 'damage_dealt',
    actor_id: working.villain.id,
    target_id: target.id,
    amount: hpDamage,
    crit,
    blocked_by_shield: blocked,
  });
  if (hero.hp === 0) {
    events.push({ type: 'combatant_down', target_id: hero.id });
  }

  let villain = working.villain;
  const perk = perkFor(working.rules, target.hero_id);
  // A guarded beam reflects from the same mitigated base as any other ward.
  const beamReflect = guarded && beam ? defense.beam_reflect_pct : 0;
  const reflectPct = (perk?.reflect_pct ?? 0) + target.reflect_pct + beamReflect;
  const reflectCap = Math.max(perk?.reflect_cap ?? 0, target.reflect_cap, beamReflect > 0 ? defense.beam_reflect_cap : 0);
  if (reflectPct > 0 && !villain.invulnerable) {
    const reflected = calcCapReflect(
      calcMitigated(damage, target.def),
      reflectPct,
      reflectCap,
    );
    if (reflected > 0) {
      villain = { ...villain, hp: Math.max(0, villain.hp - reflected) };
      events.push({ type: 'reflected', target_id: villain.id, amount: reflected });
      if (beamReflect > 0) {
        events.push({ type: 'beam_reflected', target_id: villain.id, amount: reflected });
      }
    }
  }

  working = {
    ...working,
    heroes: working.heroes.map((entry) => (entry.id === target.id ? hero : entry)),
    villain,
    damage_taken: working.damage_taken || hpDamage > 0,
  };

  if (hero.hp === 0) {
    working = addRage(working, working.rules.combat.rage.gain_per_ally_down, events);
  }
  return working;
}

// --- Gauges ----------------------------------------------------------------

function addArmorPips(state: FightState, amount: number, events: FightEvent[]): FightState {
  if (amount <= 0 || state.villain.hp <= 0) {
    return state;
  }

  const armor = state.rules.combat.armor_break;
  const total = state.villain.armor_pips + amount;
  events.push({
    type: 'armor_pips_added',
    target_id: state.villain.id,
    amount,
    total: Math.min(total, state.villain.break_pips),
  });

  if (total < state.villain.break_pips) {
    return { ...state, villain: { ...state.villain, armor_pips: total } };
  }

  // Armor shatters: Stagger covers the rest of this turn plus its own turns, and pips reset.
  events.push({ type: 'armor_broken', target_id: state.villain.id });

  let countdown = state.villain.collapse_countdown;
  if (countdown !== null && armor.delay_collapse_on_break > 0) {
    countdown += armor.delay_collapse_on_break;
    events.push({ type: 'collapse_delayed', turns_left: countdown });
  }

  return {
    ...state,
    villain: {
      ...state.villain,
      armor_pips: armor.pips_reset_on_break ? 0 : total,
      stagger_turns: armor.stagger_turns + 1,
      collapse_countdown: countdown,
    },
  };
}

function addRage(state: FightState, amount: number, events: FightEvent[]): FightState {
  const rageRules = state.rules.combat.rage;
  const total = Math.min(rageRules.max, state.villain.rage + amount);
  if (total === state.villain.rage) {
    return state;
  }
  events.push({ type: 'rage_changed', target_id: state.villain.id, amount, total });

  if (total < rageRules.max) {
    return { ...state, villain: { ...state.villain, rage: total } };
  }

  events.push({ type: 'overload_started', target_id: state.villain.id });
  return {
    ...state,
    villain: {
      ...state.villain,
      rage: total,
      overload_turns: state.rules.combat.overload.turns,
    },
  };
}

function addSynergy(state: FightState, amount: number, events: FightEvent[]): FightState {
  const gauge = state.rules.combat.synergy;
  const total = Math.min(gauge.max, Math.max(gauge.min, state.synergy_gauge + amount));
  if (total === state.synergy_gauge) {
    return state;
  }
  events.push({ type: 'synergy_changed', amount, total });
  return { ...state, synergy_gauge: total };
}

function endVillainTurn(state: FightState, events: FightEvent[]): FightState {
  if (state.villain.overload_turns === 0) {
    return state;
  }

  const remaining = state.villain.overload_turns - 1;
  let villain: VillainCombatant = { ...state.villain, overload_turns: remaining };

  if (remaining === 0) {
    events.push({ type: 'overload_ended', target_id: villain.id });
    if (state.rules.combat.overload.resets_rage) {
      villain = { ...villain, rage: state.rules.combat.rage.min };
    }
  }

  return { ...state, villain };
}

function clampEnergy(energy: number, rules: GameRules): number {
  return Math.max(0, Math.min(rules.game.energy_max, energy));
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

// --- Phase transitions and end of fight ------------------------------------

function settle(state: FightState, events: FightEvent[]): FightResult {
  let working = state;

  // A Doom phase transition runs before the win check, so a depleted phase rolls into the
  // next one instead of ending the fight.
  if (working.villain.hp === 0 && working.villain.phase < phaseCount(working)) {
    const villain = findVillain(working.rules, working.villain.villain_id);
    if (villain !== undefined && !villain.baron) {
      const nextPhase = working.villain.phase + 1;
      const stats = villainStats(villain, nextPhase);
      const invulnerable = working.rules.gates.doom_phase_transition.invulnerable_during_transition;
      events.push({ type: 'phase_transition_started', phase: nextPhase });
      working = {
        ...working,
        villain: {
          ...working.villain,
          phase: nextPhase,
          max_hp: stats.hp,
          hp: stats.hp,
          atk: stats.atk,
          def: stats.def,
          spd: stats.spd,
          crit: stats.crit,
          break_pips: stats.break_pips,
          weaknesses: stats.weaknesses,
          armor_pips: 0,
          stagger_turns: 0,
          move_index: 0,
          collapse_countdown: null,
          invulnerable,
        },
        pending_phase_transition: invulnerable,
      };
      events.push({ type: 'phase_changed', phase: nextPhase });
    }
  }

  if (working.villain.hp === 0) {
    events.push({ type: 'fight_ended', status: 'won' });
    return { state: { ...working, status: 'won' }, events };
  }

  if (working.heroes.every((hero) => hero.hp === 0)) {
    events.push({ type: 'fight_ended', status: 'lost' });
    return { state: { ...working, status: 'lost' }, events };
  }

  return { state: working, events };
}

function phaseCount(state: FightState): number {
  const villain = findVillain(state.rules, state.villain.villain_id);
  if (villain === undefined || villain.baron) {
    return 1;
  }
  return villain.phases.length;
}

/** Clear the invulnerability flag once a phase transition has finished presenting. */
export function completePhaseTransition(state: FightState): FightState {
  return {
    ...state,
    villain: { ...state.villain, invulnerable: false },
    pending_phase_transition: false,
  };
}

// --- Scoring ---------------------------------------------------------------

/** Score, assist score and rank for a won fight. */
export function scoreFight(state: FightState): {
  readonly score: number;
  readonly assist_score: number;
  readonly rank: Rank;
} {
  if (state.status !== 'won') {
    throw new Error('only a won fight can be scored');
  }
  const villain = findVillain(state.rules, state.villain.villain_id);
  if (villain === undefined) {
    throw new RangeError(`unknown villain ${state.villain.villain_id}`);
  }
  const difficulty = state.rules.difficulty.find((entry) => entry.id === state.difficulty_id);
  if (difficulty === undefined) {
    throw new RangeError(`unknown difficulty ${state.difficulty_id}`);
  }
  const scoring = state.rules.scoring;

  const score = calcScore({
    base_points: scoring.base_points,
    par_turns: villain.par_turns,
    turns_taken: turnsTaken(state),
    no_damage: !state.damage_taken,
    difficulty_pct: difficulty.multiplier_pct,
    points_per_turn_saved: scoring.points_per_turn_saved,
    par_bonus: scoring.par_bonus,
    no_damage_bonus: scoring.no_damage_bonus,
  });

  return {
    score,
    assist_score: calcAssistScore(score, scoring.assist_mult_pct),
    rank: rankForScore(score, scoring.rank_cutoffs),
  };
}
