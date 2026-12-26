/**
 * The fixed-position duel simulation: one fixed tick of a real-time fight.
 *
 * Both fighters hold a fixed position for the whole fight. The hero stands in the entry
 * zone of the side it entered from; the villain stands at the contract's own coordinates
 * and faces that side. Entering is itself an attack: the contract's entry strike lands on
 * the villain a fixed number of ticks after the fight opens.
 *
 * The villain runs on its own clock. Its attack timer advances whatever the hero is doing,
 * so a hero that stands and casts still gets hit; the only defence is the posture the
 * contract names for the attack that is landing. Breaking the villain's armor buys extra
 * damage for a while but never stops its attacks.
 *
 * Determinism rules:
 * - no React, no DOM, no clock and no ambient random source
 * - all randomness comes from `prng.ts`, whose state lives inside the fight state
 * - every function is pure: it returns the next state and never mutates its input
 * - all arithmetic is integer; no float is ever compared
 *
 * The order of operations inside one tick is fixed and is what the Python mirror
 * (`backend/app/services/rt_engine.py`) reproduces step for step:
 *
 * 1. apply this tick's recorded actions, in the order they were taken
 * 2. tick every cooldown, posture and villain timer down by one
 * 3. resolve the entry strike, once the fight has been open long enough
 * 4. advance hero attacks; one that arrives resolves its ability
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
  EntrySide,
  GameRules,
  Hero,
  Perk,
  Rank,
  StoreItem,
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
  /** Ticks until each real-time attack reloads. The turn-based engine keeps cooldown turns. */
  readonly cooldowns: Readonly<Record<AbilitySlot, number>>;
  /** Charges left in each attack magazine. */
  readonly charges: Readonly<Record<AbilitySlot, number>>;
  /** Authorized level of each attack. Damage derives from this, never from the client view. */
  readonly attack_levels: Readonly<Record<AbilitySlot, number>>;
  readonly perk_id: string;
  /** The side of the villain the hero entered from. */
  readonly side: EntrySide;
  /** The fixed entry-zone position. */
  readonly x: number;
  readonly y: number;
  /** Ticks left in a jump. Above 0 the hero is airborne. */
  readonly jump_ticks: number;
  /** Ticks until the hero may start another cast. */
  readonly cast_lock: number;
  /** Whether the hero is holding a crouch. */
  readonly crouching: boolean;
  /** Tool ids the hero still carries into this fight. */
  readonly tools: readonly string[];
  /** Upgrade ids the hero owns. */
  readonly upgrades: readonly string[];
}

/** A villain attack that has been announced and has not landed yet. */
export interface RtTelegraph {
  readonly pattern_id: string;
  readonly kind: VillainPattern['kind'];
  readonly power_pct: number;
  readonly ticks_left: number;
  /** Ticks this warning or flight was created with. */
  readonly total_ticks: number;
  /** The entry zone the attack lands on. */
  readonly x: number;
  readonly y: number;
  readonly half_width: number;
  readonly radius: number;
  /** Ticks a volley spends in flight after its telegraph ends. */
  readonly travel_ticks: number;
  /** Whether a volley has already left the villain. */
  readonly launched: boolean;
  readonly unblockable: boolean;
}

/** A hero ability travelling from the hero to the villain. */
export interface RtShot {
  readonly hero_id: string;
  readonly slot: AbilitySlot;
  readonly part_id: string;
  readonly ticks_left: number;
  readonly total_ticks: number;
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
  /** Ticks of extra damage taken while Broken. The villain still attacks. */
  readonly stagger_ticks: number;
  /** Ticks the villain cannot start a new attack, from an EMP tool. */
  readonly stun_ticks: number;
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
  /** Exactly one hero fights. */
  readonly hero: RtHero;
  readonly villain: RtVillain;
  readonly status: RtStatus;
  readonly damage_taken: boolean;
  readonly pending_phase_transition: boolean;
  /** Whether the contract's entry strike has landed yet. */
  readonly entry_attack_pending: boolean;
  readonly telegraph: RtTelegraph | null;
  readonly shots: readonly RtShot[];
  readonly dodges: number;
  readonly jumps: number;
  readonly crouches: number;
  readonly casts: number;
}

// --- Events ----------------------------------------------------------------

export type RtEvent =
  | { readonly type: 'cast'; readonly hero_id: string; readonly ability_id: string; readonly archetype: string; readonly part_id: string }
  | { readonly type: 'projectile_launched'; readonly hero_id: string; readonly ticks: number }
  | {
      readonly type: 'attack_reload_started';
      readonly hero_id: string;
      readonly slot: AbilitySlot;
      readonly ticks: number;
    }
  | { readonly type: 'attack_reloaded'; readonly hero_id: string; readonly slot: AbilitySlot }
  | { readonly type: 'ability_landed'; readonly hero_id: string; readonly ability_id: string; readonly strikes: number }
  | { readonly type: 'entry_attack_landed'; readonly hero_id: string; readonly side: EntrySide; readonly part_id: string }
  | { readonly type: 'tool_used'; readonly hero_id: string; readonly tool_id: string; readonly effect: string }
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
  | { readonly type: 'stun_ended'; readonly target_id: string }
  | { readonly type: 'rage_changed'; readonly target_id: string; readonly amount: number; readonly total: number }
  | { readonly type: 'overload_started'; readonly target_id: string }
  | { readonly type: 'overload_ended'; readonly target_id: string }
  | { readonly type: 'phase_transition_started'; readonly phase: number }
  | { readonly type: 'phase_changed'; readonly phase: number }
  | { readonly type: 'collapse_announced'; readonly ticks: number }
  | { readonly type: 'collapse_countdown'; readonly ticks_left: number }
  | { readonly type: 'collapse_delayed'; readonly ticks_left: number }
  | { readonly type: 'collapse_resolved'; readonly damage: number }
  | { readonly type: 'combatant_down'; readonly target_id: string }
  | { readonly type: 'jump_started'; readonly hero_id: string }
  | { readonly type: 'crouch_changed'; readonly hero_id: string; readonly active: boolean }
  | { readonly type: 'telegraph_started'; readonly pattern_id: string; readonly kind: string; readonly ticks: number }
  | { readonly type: 'villain_projectile_launched'; readonly ticks: number }
  | {
      readonly type: 'attack_landed';
      readonly pattern_id: string;
      readonly kind: string;
      readonly x: number;
      readonly y: number;
      readonly half_width: number;
      readonly radius: number;
    }
  | { readonly type: 'dodged'; readonly target_id: string; readonly reason: 'jump' | 'crouch' }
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
export interface RtJumpAction {
  readonly kind: 'jump';
}
export interface RtCrouchAction {
  readonly kind: 'crouch';
  readonly active: boolean;
}
/** Spend one carried tool. */
export interface RtToolAction {
  readonly kind: 'tool';
  readonly tool_id: string;
}
export interface RtPhaseCompleteAction {
  readonly kind: 'phase_complete';
}

export type RtAction =
  | RtCastAction
  | RtJumpAction
  | RtCrouchAction
  | RtToolAction
  | RtPhaseCompleteAction;

/** One recorded decision and the tick it was taken on. */
export interface RtRecordedAction {
  readonly tick: number;
  readonly action: RtAction;
}

export interface RtHeroSetup {
  readonly hero_id: string;
  readonly tier: number;
  /** Which side of the villain the hero enters from. Defaults to the contract's. */
  readonly side?: EntrySide;
  /** Consumable tools carried into the fight, at most `store.tools_per_fight`. */
  readonly tools?: readonly string[];
  /** Permanent upgrades the hero owns. */
  readonly upgrades?: readonly string[];
  /** Level of each attack slot. Omitted slots start at level one. */
  readonly attack_levels?: Readonly<Partial<Record<AbilitySlot, number>>>;
}

// --- Construction ----------------------------------------------------------

/** Build the opening state of a duel. */
export function createRtFight(
  rules: GameRules,
  villainId: string,
  heroes: readonly RtHeroSetup[],
  difficultyId: string,
  seed: number,
): RtState {
  if (heroes.length !== 1) {
    throw new RangeError(`a duel takes exactly 1 hero, got ${String(heroes.length)}`);
  }
  if (!rules.difficulty.some((entry) => entry.id === difficultyId)) {
    throw new RangeError(`unknown difficulty ${difficultyId}`);
  }
  const villain = findVillain(rules, villainId);
  if (villain === undefined) {
    throw new RangeError(`unknown villain ${villainId}`);
  }
  const setup = heroes[0];
  if (setup === undefined) {
    throw new RangeError('a duel takes exactly 1 hero, got 0');
  }
  const hero = findHero(rules, setup.hero_id);
  if (hero === undefined) {
    throw new RangeError(`unknown hero ${setup.hero_id}`);
  }
  const tools = setup.tools ?? [];
  if (tools.length > rules.progression.store.tools_per_fight) {
    throw new RangeError(
      `a hero carries at most ${String(rules.progression.store.tools_per_fight)} tools`,
    );
  }
  for (const toolId of tools) {
    if (!rules.progression.store.tools.some((tool) => tool.id === toolId)) {
      throw new RangeError(`unknown tool ${toolId}`);
    }
  }
  const upgrades = setup.upgrades ?? [];
  for (const upgradeId of upgrades) {
    if (!rules.progression.store.upgrades.some((upgrade) => upgrade.id === upgradeId)) {
      throw new RangeError(`unknown upgrade ${upgradeId}`);
    }
  }

  const attackLevels = validateAttackLevels(hero, setup.attack_levels);

  const entry = rules.combat.realtime.entry;
  const side = setup.side ?? entry.default_side;
  if (!entry.sides.includes(side)) {
    throw new RangeError(`unknown entry side ${side}`);
  }

  return {
    rules,
    seed,
    prng: createPrng(seed),
    villain_id: villainId,
    difficulty_id: difficultyId,
    tick: 0,
    hero: toRtHero(
      hero,
      heroStatsAt(hero, setup.tier),
      side,
      entry.hero_x[side],
      entry.hero_y,
      tools,
      upgrades,
      attackLevels,
      rules,
    ),
    villain: toRtVillain(villain, 1, rules),
    status: 'ongoing',
    damage_taken: false,
    pending_phase_transition: false,
    entry_attack_pending: true,
    telegraph: null,
    shots: [],
    dodges: 0,
    jumps: 0,
    crouches: 0,
    casts: 0,
  };
}

/** The sum of every owned upgrade with this effect. */
function upgradeTotal(rules: GameRules, owned: readonly string[], effect: StoreItem['effect']): number {
  let total = 0;
  for (const id of owned) {
    const upgrade = rules.progression.store.upgrades.find((entry) => entry.id === id);
    if (upgrade !== undefined && upgrade.effect === effect) {
      total += upgrade.amount;
    }
  }
  return total;
}

function toRtHero(
  hero: Hero,
  stats: TierStats,
  side: EntrySide,
  x: number,
  y: number,
  tools: readonly string[],
  upgrades: readonly string[],
  attackLevels: Readonly<Record<AbilitySlot, number>>,
  rules: GameRules,
): RtHero {
  const maxHp = Math.floor((stats.hp * (100 + upgradeTotal(rules, upgrades, 'hp_pct'))) / 100);
  return {
    id: 'hero_0',
    hero_id: hero.id,
    name: hero.name,
    tier: stats.tier,
    max_hp: maxHp,
    hp: maxHp,
    atk: Math.floor((stats.atk * (100 + upgradeTotal(rules, upgrades, 'atk_pct'))) / 100),
    def: Math.floor((stats.def * (100 + upgradeTotal(rules, upgrades, 'def_pct'))) / 100),
    spd: stats.spd,
    crit: stats.crit + upgradeTotal(rules, upgrades, 'crit_pct'),
    energy: rules.game.energy_start,
    shield: 0,
    reflect_pct: 0,
    reflect_cap: 0,
    cooldowns: { basic: 0, skill: 0, ult: 0 },
    charges: {
      basic: hero.kit.basic.charges,
      skill: hero.kit.skill.charges,
      ult: hero.kit.ult.charges,
    },
    attack_levels: attackLevels,
    perk_id: hero.s_rank_perk.id,
    side,
    x,
    y,
    jump_ticks: 0,
    cast_lock: 0,
    crouching: false,
    tools,
    upgrades,
  };
}

function validateAttackLevels(
  hero: Hero,
  supplied: Readonly<Partial<Record<AbilitySlot, number>>> | undefined,
): Record<AbilitySlot, number> {
  const levels: Record<AbilitySlot, number> = { basic: 1, skill: 1, ult: 1 };
  for (const slot of ABILITY_SLOTS) {
    const level = supplied?.[slot] ?? 1;
    const ability = hero.kit[slot];
    if (!Number.isInteger(level) || level < 1 || level > ability.max_level) {
      throw new RangeError(
        `attack level ${String(level)} is outside ${slot}'s 1..${String(ability.max_level)}`,
      );
    }
    levels[slot] = level;
  }
  return levels;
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
    stun_ticks: 0,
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

/** The ability the hero has in a slot. */
export function rtAbilityFor(hero: RtHero, slot: AbilitySlot, rules: GameRules): Ability {
  const definition = findHero(rules, hero.hero_id);
  if (definition === undefined) {
    throw new RangeError(`unknown hero ${hero.hero_id}`);
  }
  return definition.kit[slot];
}

/** Base power increased by the attack's authorized level using the contract integer formula. */
export function rtAbilityPower(hero: RtHero, ability: Ability, slot: AbilitySlot): number {
  const level = hero.attack_levels[slot];
  return Math.floor((ability.power_pct * (100 + (level - 1) * ability.level_power_bonus_pct)) / 100);
}

/** The tool definition the hero carries, or undefined when it does not carry it. */
export function rtToolFor(state: RtState, toolId: string): StoreItem | undefined {
  if (!state.hero.tools.includes(toolId)) {
    return undefined;
  }
  return state.rules.progression.store.tools.find((tool) => tool.id === toolId);
}

/** Whether the hero may cast this slot right now. */
export function canCast(state: RtState, slot: AbilitySlot): boolean {
  if (state.status !== 'ongoing' || state.pending_phase_transition) {
    return false;
  }
  const hero = state.hero;
  if (hero.hp <= 0 || hero.cast_lock > 0 || hero.cooldowns[slot] > 0 || hero.charges[slot] <= 0) {
    return false;
  }
  return hero.energy >= rtAbilityFor(hero, slot, state.rules).energy_cost;
}

/** Whether the hero may jump right now. */
export function canJump(state: RtState): boolean {
  return state.status === 'ongoing' && state.hero.hp > 0 && state.hero.jump_ticks === 0;
}

/** Whether the hero may take or leave a crouch right now. */
export function canCrouch(state: RtState, active: boolean): boolean {
  return (
    state.status === 'ongoing' &&
    state.hero.hp > 0 &&
    state.hero.jump_ticks === 0 &&
    state.hero.crouching !== active
  );
}

/** Whether the hero may spend this tool right now. */
export function canUseTool(state: RtState, toolId: string): boolean {
  return state.status === 'ongoing' && state.hero.hp > 0 && rtToolFor(state, toolId) !== undefined;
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

/** Whether the villain is Broken: it takes break damage. It still attacks. */
export function isRtBroken(state: RtState): boolean {
  return state.villain.stagger_ticks > 0;
}

/** How many whole turns the fight has lasted, rounded up. This is what scoring reads. */
export function rtTurnsTaken(state: RtState): number {
  const turnTicks = state.rules.combat.realtime.turn_ticks;
  return Math.ceil(state.tick / turnTicks);
}

/** Whether the posture the hero is holding avoids an attack of this kind. */
export function postureAvoids(
  rules: GameRules,
  hero: RtHero,
  kind: VillainPattern['kind'],
): 'jump' | 'crouch' | null {
  const postures = rules.combat.realtime.postures;
  if (hero.jump_ticks > 0 && postures.jump_avoids.includes(kind)) {
    return 'jump';
  }
  if (hero.crouching && postures.crouch_avoids.includes(kind)) {
    return 'crouch';
  }
  return null;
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
  working = tickTimers(working, events);
  working = resolveEntryAttack(working, events);
  working = advanceShots(working, events);
  working = advanceVillain(working, events);
  working = settleRt(working, events);

  return { state: { ...working, tick: working.tick + 1 }, events };
}

// --- Actions ---------------------------------------------------------------

function applyAction(state: RtState, action: RtAction, events: RtEvent[]): RtState {
  switch (action.kind) {
    case 'phase_complete':
      return {
        ...state,
        villain: { ...state.villain, invulnerable: false },
        pending_phase_transition: false,
      };

    case 'jump': {
      if (!canJump(state)) {
        throw new Error('jump is not available');
      }
      events.push({ type: 'jump_started', hero_id: state.hero.id });
      return {
        ...state,
        hero: {
          ...state.hero,
          jump_ticks: state.rules.combat.realtime.hero.jump_ticks,
          crouching: false,
        },
        jumps: state.jumps + 1,
      };
    }

    case 'crouch': {
      if (!canCrouch(state, action.active)) {
        throw new Error('crouch is not available');
      }
      events.push({ type: 'crouch_changed', hero_id: state.hero.id, active: action.active });
      return {
        ...state,
        hero: { ...state.hero, crouching: action.active },
        crouches: state.crouches + (action.active ? 1 : 0),
      };
    }

    case 'cast': {
      if (!canCast(state, action.slot)) {
        throw new Error(`cannot cast ${action.slot}`);
      }
      const hero = state.hero;
      const ability = rtAbilityFor(hero, action.slot, state.rules);
      const part = findBodyPart(state.rules, action.part);
      events.push({
        type: 'cast',
        hero_id: hero.id,
        ability_id: ability.id,
        archetype: ability.archetype,
        part_id: part.id,
      });
      events.push({ type: 'projectile_launched', hero_id: hero.id, ticks: ability.travel_ticks });
      const charges = hero.charges[action.slot] - 1;
      if (charges === 0) {
        events.push({
          type: 'attack_reload_started',
          hero_id: hero.id,
          slot: action.slot,
          ticks: ability.reload_ticks,
        });
      }
      return {
        ...state,
        hero: {
          ...hero,
          energy: clampEnergy(hero.energy - ability.energy_cost + ability.energy_gain, state.rules),
          charges: { ...hero.charges, [action.slot]: charges },
          // The magazine refills as one unit, so the whole reload starts on the last charge.
          cooldowns: { ...hero.cooldowns, [action.slot]: charges === 0 ? ability.reload_ticks : 0 },
          // Every cast starts the same lock, so no slot can be chained into a stream.
          cast_lock: state.rules.combat.realtime.hero.cast_interval_ticks,
        },
        shots: [
          ...state.shots,
          {
            hero_id: hero.id,
            slot: action.slot,
            part_id: part.id,
            ticks_left: ability.travel_ticks,
            total_ticks: ability.travel_ticks,
          },
        ],
        casts: state.casts + 1,
      };
    }

    case 'tool':
      return spendTool(state, action.tool_id, events);
  }
}

function clampEnergy(energy: number, rules: GameRules): number {
  return Math.max(0, Math.min(rules.game.energy_max, energy));
}

function spendTool(state: RtState, toolId: string, events: RtEvent[]): RtState {
  const tool = rtToolFor(state, toolId);
  if (!canUseTool(state, toolId) || tool === undefined) {
    throw new Error(`tool ${toolId} is not available`);
  }
  const hero = state.hero;
  events.push({ type: 'tool_used', hero_id: hero.id, tool_id: tool.id, effect: tool.effect });
  const spent: RtState = {
    ...state,
    hero: { ...hero, tools: hero.tools.filter((id) => id !== tool.id) },
  };

  switch (tool.effect) {
    case 'heal_pct': {
      const healed = Math.min(hero.max_hp, hero.hp + Math.floor((hero.max_hp * tool.amount) / 100));
      events.push({ type: 'healed', target_id: hero.id, amount: healed - hero.hp });
      return { ...spent, hero: { ...spent.hero, hp: healed } };
    }
    case 'shield_hp':
      events.push({ type: 'shield_gained', target_id: hero.id, amount: tool.amount });
      return { ...spent, hero: { ...spent.hero, shield: hero.shield + tool.amount } };
    case 'stun_ticks':
      return {
        ...spent,
        villain: { ...spent.villain, stun_ticks: tool.amount },
        // A stun cancels whatever the villain was winding up.
        telegraph: null,
      };
    case 'strike_pct':
      return strikeVillainRt(
        spent,
        hero,
        {
          id: tool.id,
          name: tool.name,
          archetype: 'blast',
          travel_ticks: 0,
          power_pct: tool.amount,
          cooldown_turns: 0,
          // A tool strike is immediate, one-use and independent of attack levels.
          charges: 1,
          reload_ticks: 1,
          level_power_bonus_pct: 0,
          max_level: 1,
          level_costs: [],
          energy_cost: 0,
          energy_gain: 0,
          break_pips: 0,
          target: 'single',
          pierce_shield: true,
        },
        findBodyPart(state.rules),
        events,
      );
    default:
      throw new Error(`tool ${toolId} has no fight effect`);
  }
}

// --- Timers ----------------------------------------------------------------

function tickTimers(state: RtState, events: RtEvent[]): RtState {
  const hero = state.hero;
  const cooldowns = tickDownCooldowns(hero.cooldowns);
  const charges = { ...hero.charges };
  for (const slot of ABILITY_SLOTS) {
    if (hero.cooldowns[slot] > 0 && cooldowns[slot] === 0) {
      charges[slot] = rtAbilityFor(hero, slot, state.rules).charges;
      events.push({ type: 'attack_reloaded', hero_id: hero.id, slot });
    }
  }
  const nextHero: RtHero = {
    ...hero,
    cooldowns,
    charges,
    jump_ticks: Math.max(0, hero.jump_ticks - 1),
    cast_lock: Math.max(0, hero.cast_lock - 1),
  };

  let villain = state.villain;
  if (villain.stagger_ticks > 0) {
    const remaining = villain.stagger_ticks - 1;
    if (remaining === 0) {
      events.push({ type: 'stagger_ended', target_id: villain.id });
    }
    villain = { ...villain, stagger_ticks: remaining };
  }
  if (villain.stun_ticks > 0) {
    const remaining = villain.stun_ticks - 1;
    if (remaining === 0) {
      events.push({ type: 'stun_ended', target_id: villain.id });
    }
    villain = { ...villain, stun_ticks: remaining };
  }

  return { ...state, hero: nextHero, villain };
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

// --- The entry strike ------------------------------------------------------

/**
 * Entering the villain's side is an attack. It lands on the contract's entry part for
 * that side, a fixed number of ticks after the fight opens, so it is part of the replay
 * without being a decision.
 */
function resolveEntryAttack(state: RtState, events: RtEvent[]): RtState {
  if (!state.entry_attack_pending || state.tick < state.rules.combat.realtime.entry.entry_attack_ticks) {
    return state;
  }
  const entry = state.rules.combat.realtime.entry;
  const partId = entry.entry_attack_part[state.hero.side];
  const part = findBodyPart(state.rules, partId);
  events.push({
    type: 'entry_attack_landed',
    hero_id: state.hero.id,
    side: state.hero.side,
    part_id: part.id,
  });
  const working: RtState = { ...state, entry_attack_pending: false };
  return strikeVillainRt(
    working,
    working.hero,
    {
      id: 'entry_strike',
      name: 'Entry Strike',
      archetype: 'melee',
      travel_ticks: 0,
      power_pct: entry.entry_attack_power_pct,
      cooldown_turns: 0,
      // The entry strike is automatic and independent of the hero's attack magazines.
      charges: 1,
      reload_ticks: 1,
      level_power_bonus_pct: 0,
      max_level: 1,
      level_costs: [],
      energy_cost: 0,
      energy_gain: 0,
      break_pips: entry.entry_attack_break_pips,
      target: 'single',
    },
    part,
    events,
  );
}

// --- Hero attacks ----------------------------------------------------------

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
    const baseAbility = rtAbilityFor(working.hero, shot.slot, working.rules);
    const ability = {
      ...baseAbility,
      power_pct: rtAbilityPower(working.hero, baseAbility, shot.slot),
    };
    const part = findBodyPart(working.rules, shot.part_id);
    const strikes = ability.strikes ?? 1;
    events.push({
      type: 'ability_landed',
      hero_id: working.hero.id,
      ability_id: ability.id,
      strikes,
    });
    // A multi-strike ability splits its power between its strikes, and only the first
    // one carries the armor damage, so a ricochet wears the armor down once.
    const strikePower = Math.floor(ability.power_pct / strikes);
    for (let index = 0; index < strikes; index += 1) {
      working = strikeVillainRt(
        working,
        working.hero,
        index === 0 ? ability : { ...ability, power_pct: strikePower, break_pips: 0 },
        part,
        events,
      );
    }
    working = applyHeroSelfEffects(working, ability, events);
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

  const blocked = ability.pierce_shield === true ? 0 : Math.min(working.villain.shield, damage);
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

function applyHeroSelfEffects(state: RtState, ability: Ability, events: RtEvent[]): RtState {
  let working = state;

  if (ability.shield_hp !== undefined) {
    const amount = ability.shield_hp;
    working = { ...working, hero: { ...working.hero, shield: working.hero.shield + amount } };
    events.push({ type: 'shield_gained', target_id: working.hero.id, amount });
  }

  if (ability.heal_hp !== undefined) {
    const healed = Math.min(working.hero.max_hp, working.hero.hp + ability.heal_hp);
    working = { ...working, hero: { ...working.hero, hp: healed } };
    events.push({ type: 'healed', target_id: working.hero.id, amount: ability.heal_hp });
  }

  return working;
}

// --- The villain -----------------------------------------------------------

/**
 * The villain's own clock. Nothing the hero does pauses it: a cast, a jump and a broken
 * armor all leave the attack timer running. Only an EMP stun holds the next attack back.
 */
function advanceVillain(state: RtState, events: RtEvent[]): RtState {
  let working = state;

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

  if (working.villain.stun_ticks > 0 || working.pending_phase_transition) {
    return working;
  }

  const timer = working.villain.attack_timer - 1;
  if (timer > 0) {
    return { ...working, villain: { ...working.villain, attack_timer: timer } };
  }

  return startTelegraph(working, events);
}

function startTelegraph(state: RtState, events: RtEvent[]): RtState {
  const hero = state.hero;
  const patterns = state.rules.combat.realtime.patterns;
  const move = rtVillainMove(state);
  const named = move?.pattern_id === undefined
    ? undefined
    : patterns.find((entry) => entry.id === move.pattern_id);
  const pattern = named ?? patterns[state.villain.pattern_index % patterns.length];
  if (pattern === undefined) {
    throw new Error('the contract has no villain pattern');
  }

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
    total_ticks: pattern.telegraph_ticks,
    x: hero.x,
    y: hero.y,
    half_width: pattern.half_width ?? 0,
    radius: pattern.radius ?? 0,
    travel_ticks: pattern.travel_ticks ?? 0,
    launched: false,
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
  const hero = state.hero;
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
    total_ticks: state.villain.collapse_countdown,
    x: hero.x,
    y: hero.y,
    half_width: 0,
    radius: widest,
    travel_ticks: 0,
    launched: false,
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
  if (telegraph.kind === 'volley' && telegraph.travel_ticks > 0 && !telegraph.launched) {
    events.push({ type: 'villain_projectile_launched', ticks: telegraph.travel_ticks });
    return {
      ...state,
      telegraph: {
        ...telegraph,
        ticks_left: telegraph.travel_ticks,
        total_ticks: telegraph.travel_ticks,
        launched: true,
      },
    };
  }

  return resolveAttack(state, telegraph, events);
}

/**
 * The attack lands on the hero's entry zone. The hero cannot leave it, so the only
 * question is whether the posture it is holding is the one the contract names for this
 * attack's kind.
 */
function resolveAttack(state: RtState, telegraph: RtTelegraph, events: RtEvent[]): RtState {
  const hero = state.hero;
  events.push({
    type: 'attack_landed',
    pattern_id: telegraph.pattern_id,
    kind: telegraph.kind,
    x: telegraph.x,
    y: telegraph.y,
    half_width: telegraph.half_width,
    radius: telegraph.radius,
  });

  const avoided = telegraph.unblockable ? null : postureAvoids(state.rules, hero, telegraph.kind);
  if (avoided !== null) {
    events.push({ type: 'dodged', target_id: hero.id, reason: avoided });
    return { ...state, telegraph: null, dodges: state.dodges + 1 };
  }

  const hit = villainHit(state, hero, telegraph.power_pct, telegraph.unblockable, events);

  if (telegraph.pattern_id === state.rules.combat.beyonder_collapse.move_id) {
    events.push({ type: 'collapse_resolved', damage: lastDamageTo(hero.id, events) });
  }

  return { ...hit, telegraph: null };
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

  const blocked = unblockable ? 0 : Math.min(target.shield, damage);
  const hpDamage = damage - blocked;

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
  const reflectPct = (perk?.reflect_pct ?? 0) + target.reflect_pct;
  const reflectCap = Math.max(perk?.reflect_cap ?? 0, target.reflect_cap);
  if (reflectPct > 0 && !villain.invulnerable) {
    const reflected = calcCapReflect(calcMitigated(damage, target.def), reflectPct, reflectCap);
    if (reflected > 0) {
      villain = { ...villain, hp: Math.max(0, villain.hp - reflected) };
      events.push({ type: 'reflected', target_id: villain.id, amount: reflected });
    }
  }

  working = {
    ...working,
    hero,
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
      // Broken is a damage window, not a pause: the villain's attack timer keeps running.
      stagger_ticks: state.rules.combat.realtime.villain.stagger_ticks,
      collapse_countdown: countdown,
    },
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
          stun_ticks: 0,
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

  if (working.hero.hp === 0) {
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

/** Score, assist score and rank for a won duel. */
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
