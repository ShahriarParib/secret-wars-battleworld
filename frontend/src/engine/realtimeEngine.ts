/**
 * The continuous-combat simulation: one fixed tick of a real-time fight.
 *
 * This is the real-time successor to `combatEngine.ts`. The turn queue is gone: the
 * world advances one tick at a time at `game.tick_rate_hz`, the villain attacks on its
 * own timer, and the hero moves, dashes, guards and casts freely. The contract's
 * turn-based numbers keep their meaning through `combat.realtime.turn_ticks`: an ability
 * with `cooldown_turns` N is unavailable for `N * turn_ticks` ticks, and a fight's
 * `turns_taken` for scoring is how many whole turns it lasted, rounded up.
 *
 * Determinism rules, identical to the turn-based engine:
 * - no React, no DOM, no clock and no ambient random source
 * - all randomness comes from `prng.ts`, whose state lives inside the fight state
 * - every function is pure: it returns the next state and never mutates its input
 * - all arithmetic is integer; distances are compared squared so no float is ever used
 *
 * The order of operations inside one tick is fixed and is what the Python mirror
 * (`backend/app/services/rt_engine.py`) reproduces step for step:
 *
 * 1. apply this tick's recorded actions, in the order they were taken
 * 2. move the field hero (dash speed while dashing, walk speed otherwise)
 * 3. tick every cooldown and timer down by one
 * 4. advance hero projectiles; a projectile that lands resolves its ability
 * 5. advance the villain: its attack timer, its telegraph, its projectile
 * 6. settle phase transitions and the end of the fight
 * 7. tick += 1
 */

import type { PrngState } from './prng';
import { createPrng, nextPercent } from './prng';
import type {
  Ability,
  AbilitySlot,
  Baron,
  BodyPart,
  Doom,
  DoomPhase,
  GameRules,
  Hero,
  Perk,
  Rank,
  TierStats,
  VillainMove,
  VillainPattern,
} from './rules';
import { ABILITY_SLOTS, findBodyPart, findHero, findVillain, heroStatsAt } from './rules';
import {
  calcCapReflect,
  calcDamage,
  calcMitigated,
  calcScore,
  rankForScore,
  villainStats,
} from './combatEngine';

// --- State -----------------------------------------------------------------

export interface RtHero {
  readonly id: string;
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
  readonly reflect_pct: number;
  readonly reflect_cap: number;
  /** Ticks until each slot is usable again. */
  readonly cooldowns: Readonly<Record<AbilitySlot, number>>;
  readonly perk_id: string;
  readonly x: number;
  readonly y: number;
  /** The direction currently held, as -1, 0 or 1 on each axis. */
  readonly move_x: number;
  readonly move_y: number;
  readonly dash_ticks: number;
  readonly dash_x: number;
  readonly dash_y: number;
  /** Ticks of invulnerability left; a hit landing while this is above 0 is dodged. */
  readonly iframe_ticks: number;
  readonly guard_ticks: number;
  readonly guard_cooldown: number;
}

/** A villain attack that has been announced and has not landed yet. */
export interface RtTelegraph {
  readonly pattern_id: string;
  readonly kind: VillainPattern['kind'];
  readonly power_pct: number;
  readonly ticks_left: number;
  /** Where the attack is aimed: the hero's position when the telegraph began. */
  readonly x: number;
  readonly y: number;
  readonly half_width: number;
  readonly radius: number;
  /** Ticks a volley spends in flight after its telegraph ends. */
  readonly travel_ticks: number;
  readonly unblockable: boolean;
}

/** A hero ability travelling from the hero to the villain. */
export interface RtShot {
  readonly hero_id: string;
  readonly slot: AbilitySlot;
  readonly part_id: string;
  readonly ticks_left: number;
}

export interface RtVillain {
  readonly id: string;
  readonly villain_id: string;
  readonly name: string;
  readonly max_hp: number;
  readonly hp: number;
  readonly atk: number;
  readonly def: number;
  readonly spd: number;
  readonly crit: number;
  readonly shield: number;
  readonly armor_pips: number;
  readonly break_pips: number;
  readonly stagger_ticks: number;
  readonly rage: number;
  readonly overload_ticks: number;
  readonly weaknesses: readonly string[];
  readonly phase: number;
  readonly move_index: number;
  readonly collapse_countdown: number | null;
  readonly invulnerable: boolean;
  /** Ticks until the villain starts its next attack. */
  readonly attack_timer: number;
  readonly pattern_index: number;
}

export type RtStatus = 'ongoing' | 'won' | 'lost';

export interface RtState {
  readonly rules: GameRules;
  readonly seed: number;
  readonly prng: PrngState;
  readonly villain_id: string;
  readonly difficulty_id: string;
  readonly tick: number;
  readonly heroes: readonly RtHero[];
  /** Index into `heroes` of the hero on the field. */
  readonly field_index: number;
  readonly villain: RtVillain;
  readonly synergy_gauge: number;
  readonly team_up_cooldowns: Readonly<Record<string, number>>;
  readonly status: RtStatus;
  readonly damage_taken: boolean;
  readonly pending_phase_transition: boolean;
  readonly telegraph: RtTelegraph | null;
  readonly shots: readonly RtShot[];
  /** Ticks until another swap may be used. */
  readonly swap_cooldown: number;
  readonly dodges: number;
  readonly guards: number;
}

// --- Events ----------------------------------------------------------------

export type RtEvent =
  | { readonly type: 'cast'; readonly hero_id: string; readonly ability_id: string; readonly part_id: string }
  | { readonly type: 'projectile_launched'; readonly hero_id: string; readonly ticks: number }
  | { readonly type: 'ability_landed'; readonly hero_id: string; readonly ability_id: string }
  | {
      readonly type: 'damage_dealt';
      readonly actor_id: string;
      readonly target_id: string;
      readonly amount: number;
      readonly crit: boolean;
      readonly blocked_by_shield: number;
      readonly body_part?: string;
    }
  | { readonly type: 'reflected'; readonly target_id: string; readonly amount: number }
  | { readonly type: 'healed'; readonly target_id: string; readonly amount: number }
  | { readonly type: 'shield_gained'; readonly target_id: string; readonly amount: number }
  | { readonly type: 'armor_pips_added'; readonly target_id: string; readonly amount: number; readonly total: number }
  | { readonly type: 'armor_broken'; readonly target_id: string }
  | { readonly type: 'stagger_ended'; readonly target_id: string }
  | { readonly type: 'rage_changed'; readonly target_id: string; readonly amount: number; readonly total: number }
  | { readonly type: 'overload_started'; readonly target_id: string }
  | { readonly type: 'overload_ended'; readonly target_id: string }
  | { readonly type: 'synergy_changed'; readonly amount: number; readonly total: number }
  | { readonly type: 'team_up_used'; readonly synergy_id: string; readonly actor_id: string }
  | { readonly type: 'phase_transition_started'; readonly phase: number }
  | { readonly type: 'phase_changed'; readonly phase: number }
  | { readonly type: 'collapse_announced'; readonly ticks: number }
  | { readonly type: 'collapse_countdown'; readonly ticks_left: number }
  | { readonly type: 'collapse_delayed'; readonly ticks_left: number }
  | { readonly type: 'collapse_resolved'; readonly damage: number }
  | { readonly type: 'combatant_down'; readonly target_id: string }
  | { readonly type: 'dash_started'; readonly hero_id: string }
  | { readonly type: 'guard_raised'; readonly hero_id: string }
  | { readonly type: 'guard_ended'; readonly hero_id: string }
  | { readonly type: 'swapped'; readonly hero_id: string }
  | { readonly type: 'telegraph_started'; readonly pattern_id: string; readonly kind: string; readonly ticks: number }
  | { readonly type: 'villain_projectile_launched'; readonly ticks: number }
  | { readonly type: 'attack_landed'; readonly pattern_id: string; readonly kind: string }
  | { readonly type: 'dodged'; readonly target_id: string; readonly reason: 'zone' | 'iframe' }
  | { readonly type: 'guarded'; readonly target_id: string; readonly amount: number }
  | { readonly type: 'fight_ended'; readonly status: 'won' | 'lost' };

export interface RtResult {
  readonly state: RtState;
  readonly events: readonly RtEvent[];
}

// --- Actions ---------------------------------------------------------------

/** A hero ability in flight, already paid for. */
export interface RtCastAction {
  readonly kind: 'cast';
  readonly slot: AbilitySlot;
  readonly part?: string;
}
export interface RtMoveAction {
  readonly kind: 'move';
  readonly dx: -1 | 0 | 1;
  readonly dy: -1 | 0 | 1;
}
export interface RtDashAction {
  readonly kind: 'dash';
  readonly dx: -1 | 0 | 1;
  readonly dy: -1 | 0 | 1;
}
export interface RtGuardAction {
  readonly kind: 'guard';
}
export interface RtTeamUpAction {
  readonly kind: 'team_up';
  readonly synergy_id: string;
}
export interface RtSwapAction {
  readonly kind: 'swap';
  readonly hero: number;
}
export interface RtPhaseCompleteAction {
  readonly kind: 'phase_complete';
}

export type RtAction =
  | RtCastAction
  | RtMoveAction
  | RtDashAction
  | RtGuardAction
  | RtTeamUpAction
  | RtSwapAction
  | RtPhaseCompleteAction;

/** One recorded decision and the tick it was taken on. */
export interface RtRecordedAction {
  readonly tick: number;
  readonly action: RtAction;
}

export interface RtHeroSetup {
  readonly hero_id: string;
  readonly tier: number;
}

// --- Construction ----------------------------------------------------------

/** Build the opening state of a real-time fight. */
export function createRtFight(
  rules: GameRules,
  villainId: string,
  heroes: readonly RtHeroSetup[],
  difficultyId: string,
  seed: number,
): RtState {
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
  const heroRules = rules.combat.realtime.hero;

  return {
    rules,
    seed,
    prng: createPrng(seed),
    villain_id: villainId,
    difficulty_id: difficultyId,
    tick: 0,
    heroes: heroes.map((setup, index) => {
      const hero = findHero(rules, setup.hero_id);
      if (hero === undefined) {
        throw new RangeError(`unknown hero ${setup.hero_id}`);
      }
      return toRtHero(hero, heroStatsAt(hero, setup.tier), index, rules, heroRules.start_x, heroRules.start_y);
    }),
    field_index: 0,
    villain: toRtVillain(villain, 1, rules),
    synergy_gauge: rules.combat.synergy.min,
    team_up_cooldowns: {},
    status: 'ongoing',
    damage_taken: false,
    pending_phase_transition: false,
    telegraph: null,
    shots: [],
    swap_cooldown: 0,
    dodges: 0,
    guards: 0,
  };
}

function toRtHero(
  hero: Hero,
  stats: TierStats,
  index: number,
  rules: GameRules,
  x: number,
  y: number,
): RtHero {
  return {
    id: `hero_${index}`,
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
    reflect_pct: 0,
    reflect_cap: 0,
    cooldowns: { basic: 0, skill: 0, ult: 0 },
    perk_id: hero.s_rank_perk.id,
    x,
    y,
    move_x: 0,
    move_y: 0,
    dash_ticks: 0,
    dash_x: 0,
    dash_y: 0,
    iframe_ticks: 0,
    guard_ticks: 0,
    guard_cooldown: 0,
  };
}

function toRtVillain(villain: Baron | Doom, phase: number, rules: GameRules): RtVillain {
  const stats = villainStats(villain, phase);
  const maxHp = villain.baron ? villain.hp : (stats as DoomPhase).hp;
  return {
    id: 'villain',
    villain_id: villain.id,
    name: villain.name,
    max_hp: maxHp,
    hp: maxHp,
    atk: stats.atk,
    def: stats.def,
    spd: stats.spd,
    crit: stats.crit,
    shield: 0,
    armor_pips: 0,
    break_pips: stats.break_pips,
    stagger_ticks: 0,
    rage: 0,
    overload_ticks: 0,
    weaknesses: stats.weaknesses,
    phase,
    move_index: 0,
    collapse_countdown: null,
    invulnerable: false,
    attack_timer: rules.combat.realtime.villain.attack_interval_ticks,
    pattern_index: 0,
  };
}

// --- Queries ---------------------------------------------------------------

/** The hero currently on the field. */
export function fieldHero(state: RtState): RtHero {
  const hero = state.heroes[state.field_index];
  if (hero === undefined) {
    throw new Error('no hero on the field');
  }
  return hero;
}

/** The ability a hero has in a slot. */
export function rtAbilityFor(hero: RtHero, slot: AbilitySlot, rules: GameRules): Ability {
  const definition = findHero(rules, hero.hero_id);
  if (definition === undefined) {
    throw new RangeError(`unknown hero ${hero.hero_id}`);
  }
  return definition.kit[slot];
}

/** Whether the field hero may cast this slot right now. */
export function canCast(state: RtState, slot: AbilitySlot): boolean {
  if (state.status !== 'ongoing' || state.pending_phase_transition) {
    return false;
  }
  const hero = fieldHero(state);
  if (hero.hp <= 0 || hero.cooldowns[slot] > 0) {
    return false;
  }
  return hero.energy >= rtAbilityFor(hero, slot, state.rules).energy_cost;
}

/** Whether the field hero may dash right now. */
export function canDash(state: RtState): boolean {
  const hero = fieldHero(state);
  return state.status === 'ongoing' && hero.hp > 0 && hero.dash_ticks === 0 && hero.iframe_ticks === 0;
}

/** Whether the field hero may raise a guard right now. */
export function canGuard(state: RtState): boolean {
  const hero = fieldHero(state);
  return state.status === 'ongoing' && hero.hp > 0 && hero.guard_cooldown === 0;
}

/** Whether a Team-Up may be fired right now. */
export function canRtTeamUp(state: RtState, synergyId: string): boolean {
  const teamUp = state.rules.combat.team_up;
  const synergy = state.rules.synergies.find((entry) => entry.id === synergyId);
  if (synergy === undefined || state.status !== 'ongoing' || state.pending_phase_transition) {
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
  const present = new Set(state.heroes.filter((hero) => hero.hp > 0).map((hero) => hero.hero_id));
  return synergy.heroes.every((id) => present.has(id));
}

/** Whether the hero at this party index may be swapped in right now. */
export function canRtSwap(state: RtState, index: number): boolean {
  if (state.status !== 'ongoing' || state.pending_phase_transition || state.swap_cooldown > 0) {
    return false;
  }
  const hero = state.heroes[index];
  return hero !== undefined && hero.hp > 0 && index !== state.field_index;
}

/** The villain's current move, for a Doom phase; barons have none. */
export function rtVillainMove(state: RtState): VillainMove | null {
  const villain = findVillain(state.rules, state.villain.villain_id);
  if (villain === undefined || villain.baron) {
    return null;
  }
  const phase = villain.phases.find((entry) => entry.id === state.villain.phase);
  if (phase === undefined || phase.moves.length === 0) {
    return null;
  }
  return phase.moves[state.villain.move_index % phase.moves.length] ?? null;
}

/** Whether the villain is Broken: it takes break damage and cannot start an attack. */
export function isRtBroken(state: RtState): boolean {
  return state.villain.stagger_ticks > 0;
}

/** How many whole turns the fight has lasted, rounded up. This is what scoring reads. */
export function rtTurnsTaken(state: RtState): number {
  const turnTicks = state.rules.combat.realtime.turn_ticks;
  return Math.ceil(state.tick / turnTicks);
}

// --- The tick --------------------------------------------------------------

/**
 * Advance the fight by one tick.
 *
 * `actions` are the decisions taken on this tick, in the order they were taken. An
 * action the rules forbid throws: a replay that contains one did not come from this
 * engine, so it must fail loudly rather than drift.
 */
export function stepRt(state: RtState, actions: readonly RtAction[]): RtResult {
  if (state.status !== 'ongoing') {
    throw new Error('the fight is over');
  }

  const events: RtEvent[] = [];
  let working = state;

  for (const action of actions) {
    working = applyAction(working, action, events);
  }
  working = moveHero(working);
  working = tickTimers(working, events);
  working = advanceShots(working, events);
  working = advanceVillain(working, events);
  working = settleRt(working, events);

  return { state: { ...working, tick: working.tick + 1 }, events };
}

// --- Actions ---------------------------------------------------------------

function applyAction(state: RtState, action: RtAction, events: RtEvent[]): RtState {
  switch (action.kind) {
    case 'phase_complete':
      return { ...state, villain: { ...state.villain, invulnerable: false }, pending_phase_transition: false };

    case 'move':
      return withHero(state, fieldHero(state).id, { move_x: action.dx, move_y: action.dy });

    case 'dash': {
      if (!canDash(state)) {
        throw new Error('dash is not available');
      }
      const hero = fieldHero(state);
      const rules = state.rules.combat.realtime.hero;
      events.push({ type: 'dash_started', hero_id: hero.id });
      return withHero(state, hero.id, {
        dash_ticks: rules.dash_ticks,
        dash_x: action.dx,
        dash_y: action.dy,
        iframe_ticks: rules.iframe_ticks,
      });
    }

    case 'guard': {
      if (!canGuard(state)) {
        throw new Error('guard is not available');
      }
      const hero = fieldHero(state);
      const rules = state.rules.combat.realtime.hero;
      events.push({ type: 'guard_raised', hero_id: hero.id });
      return {
        ...withHero(state, hero.id, {
          guard_ticks: rules.guard_ticks,
          guard_cooldown: rules.guard_cooldown_ticks,
        }),
        guards: state.guards + 1,
      };
    }

    case 'swap': {
      if (!canRtSwap(state, action.hero)) {
        throw new Error(`swap to ${String(action.hero)} is not available`);
      }
      const next = state.heroes[action.hero];
      if (next === undefined) {
        throw new RangeError(`no hero at index ${String(action.hero)}`);
      }
      const cooldown = state.rules.combat.hot_swap.cooldown_turns * state.rules.combat.realtime.turn_ticks;
      events.push({ type: 'swapped', hero_id: next.id });
      return {
        ...state,
        field_index: action.hero,
        swap_cooldown: cooldown,
        // The incoming hero arrives where the outgoing one stood.
        heroes: state.heroes.map((hero) =>
          hero.id === next.id ? { ...hero, x: fieldHero(state).x, y: fieldHero(state).y } : hero,
        ),
      };
    }

    case 'cast': {
      if (!canCast(state, action.slot)) {
        throw new Error(`cannot cast ${action.slot}`);
      }
      const hero = fieldHero(state);
      const ability = rtAbilityFor(hero, action.slot, state.rules);
      const part = findBodyPart(state.rules, action.part);
      const turnTicks = state.rules.combat.realtime.turn_ticks;
      events.push({ type: 'cast', hero_id: hero.id, ability_id: ability.id, part_id: part.id });
      events.push({
        type: 'projectile_launched',
        hero_id: hero.id,
        ticks: state.rules.combat.realtime.projectile.hero_travel_ticks,
      });
      return {
        ...withHero(state, hero.id, {
          energy: clampEnergy(hero.energy - ability.energy_cost + ability.energy_gain, state.rules),
          cooldowns: { ...hero.cooldowns, [action.slot]: ability.cooldown_turns * turnTicks },
        }),
        shots: [
          ...state.shots,
          {
            hero_id: hero.id,
            slot: action.slot,
            part_id: part.id,
            ticks_left: state.rules.combat.realtime.projectile.hero_travel_ticks,
          },
        ],
      };
    }

    case 'team_up':
      return performRtTeamUp(state, action.synergy_id, events);
  }
}

function withHero(state: RtState, heroId: string, patch: Partial<RtHero>): RtState {
  return {
    ...state,
    heroes: state.heroes.map((hero) => (hero.id === heroId ? { ...hero, ...patch } : hero)),
  };
}

function clampEnergy(energy: number, rules: GameRules): number {
  return Math.max(0, Math.min(rules.game.energy_max, energy));
}

function performRtTeamUp(state: RtState, synergyId: string, events: RtEvent[]): RtState {
  if (!canRtTeamUp(state, synergyId)) {
    throw new Error(`team-up ${synergyId} is not available`);
  }
  const synergy = state.rules.synergies.find((entry) => entry.id === synergyId);
  if (synergy === undefined) {
    throw new RangeError(`unknown synergy ${synergyId}`);
  }
  const actor = fieldHero(state);
  events.push({ type: 'team_up_used', synergy_id: synergy.id, actor_id: actor.id });
  let working = state;

  if ((synergy.power_pct ?? 0) > 0) {
    working = strikeVillainRt(
      working,
      actor,
      {
        id: synergy.id,
        name: synergy.name,
        power_pct: synergy.power_pct ?? 0,
        cooldown_turns: synergy.cooldown_turns,
        energy_cost: 0,
        energy_gain: 0,
        break_pips: synergy.break_pips ?? 0,
        target: 'all',
      },
      findBodyPart(state.rules),
      events,
    );
  }

  if (synergy.shield_hp !== undefined) {
    const amount = synergy.shield_hp;
    working = {
      ...working,
      heroes: working.heroes.map((hero) =>
        hero.hp > 0 ? { ...hero, shield: hero.shield + amount } : hero,
      ),
    };
    for (const hero of working.heroes) {
      if (hero.hp > 0) {
        events.push({ type: 'shield_gained', target_id: hero.id, amount });
      }
    }
  }

  if (synergy.reflect_pct !== undefined && synergy.reflect_cap !== undefined) {
    const { reflect_pct: pct, reflect_cap: cap } = synergy;
    working = {
      ...working,
      heroes: working.heroes.map((hero) =>
        hero.hp > 0 && pct > hero.reflect_pct ? { ...hero, reflect_pct: pct, reflect_cap: cap } : hero,
      ),
    };
  }

  const cost = state.rules.combat.team_up.gauge_cost;
  const turnTicks = state.rules.combat.realtime.turn_ticks;
  working = {
    ...working,
    synergy_gauge: working.synergy_gauge - cost,
    team_up_cooldowns: {
      ...working.team_up_cooldowns,
      [synergyId]: synergy.cooldown_turns * turnTicks,
    },
  };
  events.push({ type: 'synergy_changed', amount: -cost, total: working.synergy_gauge });
  return working;
}

// --- Movement and timers ---------------------------------------------------

function moveHero(state: RtState): RtState {
  const hero = fieldHero(state);
  const rules = state.rules.combat.realtime.hero;
  const dashing = hero.dash_ticks > 0;
  const speed = dashing ? rules.dash_speed : rules.move_speed;
  const dx = dashing ? hero.dash_x : hero.move_x;
  const dy = dashing ? hero.dash_y : hero.move_y;

  const x = clamp(hero.x + dx * speed, rules.radius, rules.arena_width - rules.radius);
  const y = clamp(hero.y + dy * speed, rules.radius, rules.arena_height - rules.radius);
  if (x === hero.x && y === hero.y) {
    return state;
  }
  return withHero(state, hero.id, { x, y });
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function tickTimers(state: RtState, events: RtEvent[]): RtState {
  const heroes = state.heroes.map((hero) => {
    const guardEnded = hero.guard_ticks === 1;
    if (guardEnded) {
      events.push({ type: 'guard_ended', hero_id: hero.id });
    }
    return {
      ...hero,
      cooldowns: tickDownCooldowns(hero.cooldowns),
      dash_ticks: Math.max(0, hero.dash_ticks - 1),
      iframe_ticks: Math.max(0, hero.iframe_ticks - 1),
      guard_ticks: Math.max(0, hero.guard_ticks - 1),
      guard_cooldown: Math.max(0, hero.guard_cooldown - 1),
    };
  });

  const teamUpCooldowns: Record<string, number> = {};
  for (const [id, ticks] of Object.entries(state.team_up_cooldowns)) {
    teamUpCooldowns[id] = Math.max(0, ticks - 1);
  }

  return {
    ...state,
    heroes,
    team_up_cooldowns: teamUpCooldowns,
    swap_cooldown: Math.max(0, state.swap_cooldown - 1),
  };
}

function tickDownCooldowns(
  cooldowns: Readonly<Record<AbilitySlot, number>>,
): Record<AbilitySlot, number> {
  const next: Record<AbilitySlot, number> = { basic: 0, skill: 0, ult: 0 };
  for (const slot of ABILITY_SLOTS) {
    next[slot] = Math.max(0, cooldowns[slot] - 1);
  }
  return next;
}

// --- Hero projectiles ------------------------------------------------------

function advanceShots(state: RtState, events: RtEvent[]): RtState {
  if (state.shots.length === 0) {
    return state;
  }

  let working = state;
  const remaining: RtShot[] = [];

  for (const shot of state.shots) {
    if (shot.ticks_left > 1) {
      remaining.push({ ...shot, ticks_left: shot.ticks_left - 1 });
      continue;
    }
    const hero = working.heroes.find((entry) => entry.id === shot.hero_id);
    if (hero === undefined) {
      continue;
    }
    const ability = rtAbilityFor(hero, shot.slot, working.rules);
    events.push({ type: 'ability_landed', hero_id: hero.id, ability_id: ability.id });
    working = strikeVillainRt(working, hero, ability, findBodyPart(working.rules, shot.part_id), events);
    working = applyHeroSelfEffects(working, hero.id, ability, events);
    working = addSynergy(
      working,
      working.rules.combat.synergy.gain_by_slot[shot.slot],
      events,
    );
  }

  return { ...working, shots: remaining };
}

function strikeVillainRt(
  state: RtState,
  actor: RtHero,
  ability: Ability,
  part: BodyPart,
  events: RtEvent[],
): RtState {
  const perk = rtPerkFor(state.rules, actor.hero_id);
  const critChance = actor.crit + (isRtBroken(state) ? (perk?.crit_bonus_vs_broken ?? 0) : 0);
  const roll = nextPercent(state.prng, clampPercent(critChance));
  const crit = roll.hit;
  let working: RtState = { ...state, prng: roll.state };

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
    target_broken: isRtBroken(working),
    crit_mult_pct: working.rules.constants.crit_mult_pct,
    break_mult_pct: working.rules.constants.break_mult_pct,
    body_part_pct: part.damage_pct,
  });

  const blocked = Math.min(working.villain.shield, damage);
  const hpDamage = damage - blocked;
  const villain: RtVillain = {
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

function rtPerkFor(rules: GameRules, heroId: string): Perk | undefined {
  return findHero(rules, heroId)?.s_rank_perk;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function applyHeroSelfEffects(
  state: RtState,
  heroId: string,
  ability: Ability,
  events: RtEvent[],
): RtState {
  let working = state;

  if (ability.shield_hp !== undefined) {
    const amount = ability.shield_hp;
    working = withHero(working, heroId, {
      shield: (working.heroes.find((hero) => hero.id === heroId)?.shield ?? 0) + amount,
    });
    events.push({ type: 'shield_gained', target_id: heroId, amount });
  }

  if (ability.heal_hp !== undefined) {
    const caster = working.heroes.find((hero) => hero.id === heroId);
    if (caster !== undefined) {
      const healed = Math.min(caster.max_hp, caster.hp + ability.heal_hp);
      working = withHero(working, heroId, { hp: healed });
      events.push({ type: 'healed', target_id: heroId, amount: ability.heal_hp });
    }
  }

  return working;
}

// --- The villain -----------------------------------------------------------

function advanceVillain(state: RtState, events: RtEvent[]): RtState {
  let working = state;

  // Overload runs on its own clock whether or not the villain is staggered.
  if (working.villain.overload_ticks > 0) {
    const remaining = working.villain.overload_ticks - 1;
    let villain: RtVillain = { ...working.villain, overload_ticks: remaining };
    if (remaining === 0) {
      events.push({ type: 'overload_ended', target_id: villain.id });
      if (working.rules.combat.overload.resets_rage) {
        villain = { ...villain, rage: working.rules.combat.rage.min };
      }
    }
    working = { ...working, villain };
  }

  // A telegraph already in the air resolves before a new one can start.
  if (working.telegraph !== null) {
    return advanceTelegraph(working, events);
  }

  // A Broken villain cannot attack: its timer stands still while the stagger runs down.
  if (working.villain.stagger_ticks > 0) {
    const remaining = working.villain.stagger_ticks - 1;
    if (remaining === 0) {
      events.push({ type: 'stagger_ended', target_id: working.villain.id });
    }
    return {
      ...working,
      villain: { ...working.villain, stagger_ticks: remaining },
    };
  }

  if (working.pending_phase_transition) {
    return working;
  }

  const timer = working.villain.attack_timer - 1;
  if (timer > 0) {
    return { ...working, villain: { ...working.villain, attack_timer: timer } };
  }

  return startTelegraph(working, events);
}

function startTelegraph(state: RtState, events: RtEvent[]): RtState {
  const hero = fieldHero(state);
  const patterns = state.rules.combat.realtime.patterns;
  const pattern = patterns[state.villain.pattern_index % patterns.length];
  if (pattern === undefined) {
    throw new Error('the contract has no villain pattern');
  }

  const move = rtVillainMove(state);
  const collapse = state.rules.combat.beyonder_collapse;
  const isCollapse = move !== null && move.id === collapse.move_id;
  const power = move === null ? state.rules.combat.villain_attack.baron_power_pct : move.power_pct;
  const villainRules = state.rules.combat.realtime.villain;

  const villain: RtVillain = {
    ...state.villain,
    attack_timer: villainRules.attack_interval_ticks,
    pattern_index: state.villain.pattern_index + 1,
    move_index: move === null ? state.villain.move_index : state.villain.move_index + 1,
  };

  if (isCollapse) {
    return startCollapse({ ...state, villain }, events);
  }

  const telegraph: RtTelegraph = {
    pattern_id: pattern.id,
    kind: pattern.kind,
    power_pct: power,
    ticks_left: pattern.telegraph_ticks,
    x: hero.x,
    y: hero.y,
    half_width: pattern.half_width ?? 0,
    radius: pattern.radius ?? 0,
    travel_ticks: pattern.travel_ticks ?? 0,
    unblockable: false,
  };
  events.push({
    type: 'telegraph_started',
    pattern_id: telegraph.pattern_id,
    kind: telegraph.kind,
    ticks: telegraph.ticks_left,
  });
  return { ...state, villain, telegraph };
}

function startCollapse(state: RtState, events: RtEvent[]): RtState {
  const hero = fieldHero(state);
  const villainRules = state.rules.combat.realtime.villain;
  const patterns = state.rules.combat.realtime.patterns;
  const widest = patterns.reduce((best, pattern) => Math.max(best, pattern.radius ?? 0), 0);

  if (state.villain.collapse_countdown === null) {
    events.push({ type: 'collapse_announced', ticks: villainRules.collapse_countdown_ticks });
    return {
      ...state,
      villain: { ...state.villain, collapse_countdown: villainRules.collapse_countdown_ticks },
    };
  }

  const telegraph: RtTelegraph = {
    pattern_id: state.rules.combat.beyonder_collapse.move_id,
    kind: 'slam',
    power_pct: rtVillainMove(state)?.power_pct ?? state.rules.combat.villain_attack.baron_power_pct,
    ticks_left: state.villain.collapse_countdown,
    x: hero.x,
    y: hero.y,
    half_width: 0,
    radius: widest,
    travel_ticks: 0,
    unblockable: true,
  };
  events.push({
    type: 'telegraph_started',
    pattern_id: telegraph.pattern_id,
    kind: telegraph.kind,
    ticks: telegraph.ticks_left,
  });
  return {
    ...state,
    villain: { ...state.villain, collapse_countdown: null },
    telegraph,
  };
}

function advanceTelegraph(state: RtState, events: RtEvent[]): RtState {
  const telegraph = state.telegraph;
  if (telegraph === null) {
    return state;
  }

  if (telegraph.ticks_left > 1) {
    const ticksLeft = telegraph.ticks_left - 1;
    if (telegraph.pattern_id === state.rules.combat.beyonder_collapse.move_id) {
      events.push({ type: 'collapse_countdown', ticks_left: ticksLeft });
    }
    return { ...state, telegraph: { ...telegraph, ticks_left: ticksLeft } };
  }

  // The telegraph is over. A volley leaves the villain and lands travel_ticks later;
  // every other shape lands now.
  if (telegraph.kind === 'volley' && telegraph.travel_ticks > 0) {
    events.push({ type: 'villain_projectile_launched', ticks: telegraph.travel_ticks });
    return {
      ...state,
      telegraph: { ...telegraph, ticks_left: telegraph.travel_ticks },
    };
  }

  return resolveAttack(state, telegraph, events);
}

function resolveAttack(state: RtState, telegraph: RtTelegraph, events: RtEvent[]): RtState {
  const hero = fieldHero(state);
  events.push({ type: 'attack_landed', pattern_id: telegraph.pattern_id, kind: telegraph.kind });

  const inZone =
    telegraph.kind === 'beam'
      ? Math.abs(hero.y - telegraph.y) <= telegraph.half_width
      : withinRadius(hero.x, hero.y, telegraph.x, telegraph.y, telegraph.radius);

  if (!inZone) {
    events.push({ type: 'dodged', target_id: hero.id, reason: 'zone' });
    return { ...state, telegraph: null, dodges: state.dodges + 1 };
  }
  if (hero.iframe_ticks > 0) {
    events.push({ type: 'dodged', target_id: hero.id, reason: 'iframe' });
    return { ...state, telegraph: null, dodges: state.dodges + 1 };
  }

  const total = telegraph.unblockable
    ? villainHit(state, hero, telegraph.power_pct, true, false, events)
    : villainHit(state, hero, telegraph.power_pct, false, telegraph.kind === 'beam', events);

  if (telegraph.pattern_id === state.rules.combat.beyonder_collapse.move_id) {
    events.push({ type: 'collapse_resolved', damage: lastDamageTo(hero.id, events) });
  }

  return { ...total, telegraph: null };
}

/** Squared distance, so the comparison never touches a float. */
function withinRadius(x: number, y: number, cx: number, cy: number, radius: number): boolean {
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function lastDamageTo(targetId: string, events: readonly RtEvent[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'damage_dealt' && event.target_id === targetId) {
      return event.amount;
    }
  }
  return 0;
}

function villainHit(
  state: RtState,
  target: RtHero,
  powerPct: number,
  unblockable: boolean,
  beam: boolean,
  events: RtEvent[],
): RtState {
  const roll = nextPercent(state.prng, clampPercent(state.villain.crit));
  const crit = roll.hit;
  let working: RtState = { ...state, prng: roll.state };

  const overload = working.villain.overload_ticks > 0;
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
    body_part_pct: 100,
  });

  const guarded = target.guard_ticks > 0;
  const mitigation = working.rules.combat.realtime.hero.guard_mitigation_pct;
  const afterGuard = guarded ? Math.floor((damage * (100 - mitigation)) / 100) : damage;
  const blocked = unblockable ? 0 : Math.min(target.shield, afterGuard);
  const hpDamage = afterGuard - blocked;
  if (guarded) {
    events.push({ type: 'guarded', target_id: target.id, amount: damage - afterGuard });
  }

  const hero: RtHero = {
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
  const perk = rtPerkFor(working.rules, target.hero_id);
  const beamReflect = guarded && beam ? working.rules.combat.defense.beam_reflect_pct : 0;
  const reflectPct =
    (perk?.reflect_pct ?? 0) +
    target.reflect_pct +
    beamReflect +
    (guarded ? working.rules.combat.realtime.hero.guard_reflect_pct : 0);
  const reflectCap = Math.max(
    perk?.reflect_cap ?? 0,
    target.reflect_cap,
    beamReflect > 0 ? working.rules.combat.defense.beam_reflect_cap : 0,
  );
  if (reflectPct > 0 && !villain.invulnerable) {
    const reflected = calcCapReflect(calcMitigated(damage, target.def), reflectPct, reflectCap);
    if (reflected > 0) {
      villain = { ...villain, hp: Math.max(0, villain.hp - reflected) };
      events.push({ type: 'reflected', target_id: villain.id, amount: reflected });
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

function addArmorPips(state: RtState, amount: number, events: RtEvent[]): RtState {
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

  events.push({ type: 'armor_broken', target_id: state.villain.id });

  const delay = armor.delay_collapse_on_break * state.rules.combat.realtime.turn_ticks;
  let countdown = state.villain.collapse_countdown;
  if (countdown !== null && delay > 0) {
    countdown += delay;
    events.push({ type: 'collapse_delayed', ticks_left: countdown });
  }

  return {
    ...state,
    villain: {
      ...state.villain,
      armor_pips: armor.pips_reset_on_break ? 0 : total,
      stagger_ticks: state.rules.combat.realtime.villain.stagger_ticks,
      collapse_countdown: countdown,
    },
    // A break cancels whatever the villain was winding up.
    telegraph: null,
  };
}

function addRage(state: RtState, amount: number, events: RtEvent[]): RtState {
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
      overload_ticks: state.rules.combat.realtime.villain.overload_ticks,
    },
  };
}

function addSynergy(state: RtState, amount: number, events: RtEvent[]): RtState {
  const gauge = state.rules.combat.synergy;
  const total = Math.min(gauge.max, Math.max(gauge.min, state.synergy_gauge + amount));
  if (total === state.synergy_gauge) {
    return state;
  }
  events.push({ type: 'synergy_changed', amount, total });
  return { ...state, synergy_gauge: total };
}

// --- End of fight ----------------------------------------------------------

function settleRt(state: RtState, events: RtEvent[]): RtState {
  let working = state;

  if (working.villain.hp === 0 && working.villain.phase < rtPhaseCount(working)) {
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
          stagger_ticks: 0,
          move_index: 0,
          collapse_countdown: null,
          invulnerable,
          attack_timer: working.rules.combat.realtime.villain.attack_interval_ticks,
        },
        pending_phase_transition: invulnerable,
        telegraph: null,
      };
      events.push({ type: 'phase_changed', phase: nextPhase });
    }
  }

  if (working.villain.hp === 0) {
    events.push({ type: 'fight_ended', status: 'won' });
    return { ...working, status: 'won' };
  }

  if (working.heroes.every((hero) => hero.hp === 0)) {
    events.push({ type: 'fight_ended', status: 'lost' });
    return { ...working, status: 'lost' };
  }

  return working;
}

function rtPhaseCount(state: RtState): number {
  const villain = findVillain(state.rules, state.villain.villain_id);
  if (villain === undefined || villain.baron) {
    return 1;
  }
  return villain.phases.length;
}

// --- Scoring ---------------------------------------------------------------

/** Score, assist score and rank for a won real-time fight. */
export function scoreRtFight(state: RtState): {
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
    turns_taken: rtTurnsTaken(state),
    no_damage: !state.damage_taken,
    difficulty_pct: difficulty.multiplier_pct,
    points_per_turn_saved: scoring.points_per_turn_saved,
    par_bonus: scoring.par_bonus,
    no_damage_bonus: scoring.no_damage_bonus,
  });

  return {
    score,
    assist_score: Math.floor((score * scoring.assist_mult_pct) / 100),
    rank: rankForScore(score, scoring.rank_cutoffs),
  };
}
