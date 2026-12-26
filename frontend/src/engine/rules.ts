/**
 * Typed view of `contracts/game_rules.v1.json`.
 *
 * The contract is the single source of truth for balance, timing, gauges and scoring
 * (`puku.md` §3). Nothing in this module holds a gameplay number: every value is read from
 * the contract at load time, so editing the contract is the only way to change balance.
 *
 * The loader does not trust its input. `parseRules` validates the shapes the engine relies
 * on and throws on anything unexpected, so a malformed contract fails loudly at startup
 * instead of producing NaN damage deep inside a fight.
 */

import contractJson from '../../../contracts/game_rules.v1.json';

export type AbilitySlot = 'basic' | 'skill' | 'ult';
export const ABILITY_SLOTS: readonly AbilitySlot[] = ['basic', 'skill', 'ult'];

export type TargetKind = 'single' | 'all';

export type Rank = 'S+' | 'S' | 'A' | 'B' | 'C';
export const RANKS: readonly Rank[] = ['S+', 'S', 'A', 'B', 'C'];

export interface TierStats {
  readonly tier: number;
  readonly hp: number;
  readonly atk: number;
  readonly def: number;
  readonly spd: number;
  readonly crit: number;
}

/** How an ability reaches the villain. Each archetype resolves differently in the engine. */
export type AbilityArchetype =
  | 'blast'
  | 'beam'
  | 'charged_blast'
  | 'melee'
  | 'ricochet'
  | 'counter'
  | 'cleave'
  | 'lightning'
  | 'bifrost'
  | 'bolt'
  | 'portal'
  | 'time';

export const ABILITY_ARCHETYPES: readonly AbilityArchetype[] = [
  'blast',
  'beam',
  'charged_blast',
  'melee',
  'ricochet',
  'counter',
  'cleave',
  'lightning',
  'bifrost',
  'bolt',
  'portal',
  'time',
];

export interface Ability {
  readonly id: string;
  readonly name: string;
  readonly archetype: AbilityArchetype;
  /** Ticks the attack spends travelling from the hero to the villain. */
  readonly travel_ticks: number;
  readonly power_pct: number;
  readonly cooldown_turns: number;
  /** Uses available before the attack must reload. */
  readonly charges: number;
  /** Ticks the whole magazine takes to refill. */
  readonly reload_ticks: number;
  /** Power gained per level above one, in percent of the base power. */
  readonly level_power_bonus_pct: number;
  readonly max_level: number;
  /** Coin cost for each level after level one. */
  readonly level_costs: readonly number[];
  readonly energy_cost: number;
  readonly energy_gain: number;
  readonly break_pips: number;
  readonly target: TargetKind;
  /** A ricochet lands this many times, splitting its power between them. */
  readonly strikes?: number;
  /** A piercing attack ignores the villain's shield. */
  readonly pierce_shield?: boolean;
  readonly shield_hp?: number;
  readonly heal_hp?: number;
}

export interface Kit {
  readonly basic: Ability;
  readonly skill: Ability;
  readonly ult: Ability;
}

export interface Perk {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly crit_bonus_vs_broken?: number;
  readonly reflect_pct?: number;
  readonly reflect_cap?: number;
  readonly extra_break_pips?: number;
  readonly heal_break_guard_pips?: number;
}

export interface Hero {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly tiers: readonly TierStats[];
  readonly kit: Kit;
  readonly s_rank_perk: Perk;
}

export interface Synergy {
  readonly id: string;
  readonly name: string;
  readonly alt_name?: string;
  readonly heroes: readonly string[];
  readonly description: string;
  /** Absent on a synergy that only grants a ward. */
  readonly power_pct?: number;
  /** Absent on a synergy that only grants a ward. */
  readonly break_pips?: number;
  readonly shield_hp?: number;
  readonly reflect_pct?: number;
  readonly reflect_cap?: number;
  readonly energy_cost: number;
  readonly cooldown_turns: number;
}

export interface RankCutoffs {
  readonly 'S+': number;
  readonly S: number;
  readonly A: number;
  readonly B: number;
  readonly C: number;
}

/**
 * Rank cutoffs for a hero trial. Trials do not award `S+`, so that key is absent and is
 * treated as unreachable.
 */
export interface TrialRankCutoffs {
  readonly S: number;
  readonly A: number;
  readonly B: number;
  readonly C: number;
}

/** Ranks a hero trial can award. Trials never award `S+`. */
export type TrialRank = 'S' | 'A' | 'B' | 'C';
export const TRIAL_RANKS: readonly TrialRank[] = ['S', 'A', 'B', 'C'];

/**
 * Tuning for the Arc Calibration mini-game.
 *
 * Angles are whole degrees, durations milliseconds and shares percentages, all as
 * integers so the contract stays the only place a balance number lives.
 */
export interface ArcCalibration {
  readonly duration_ms: number;
  readonly arcs: number;
  readonly rearm_ms: number;
  readonly base_spin_deg_per_s: number;
  readonly spin_gain_deg_per_s: number;
  readonly max_spin_deg_per_s: number;
  readonly sweet_spot_deg: number;
  readonly perfect_fraction_pct: number;
  readonly overdrive_streak: number;
  readonly overdrive_sweet_spot_deg: number;
  readonly overdrive_mult_pct: number;
  readonly heat_per_miss_pct: number;
  readonly heat_cool_per_hit_pct: number;
  readonly heat_max_pct: number;
  readonly vent_ms: number;
  readonly points_per_perfect: number;
  readonly points_per_good: number;
  readonly streak_bonus_points: number;
}

export interface Trial {
  readonly id: string;
  readonly name: string;
  readonly hero_id: string;
  readonly par_turns: number;
  readonly min_clear_ms: number;
  readonly rank_cutoffs: TrialRankCutoffs;
  /** Present only on the trial that ships the Arc Calibration mini-game. */
  readonly arc?: ArcCalibration;
  /** Present only on Captain America's trial. */
  readonly ricochet?: VibraniumRicochet;
  /** Present only on Thor's trial. */
  readonly forge?: BifrostForgeSurge;
  /** Present only on Doctor Strange's trial. */
  readonly sigil?: SanctumSigilTrace;
}

/**
 * Tuning for the Vibranium Ricochet mini-game.
 *
 * The shield sweeps a track and a lock is graded by how far its marker is from the centre
 * of the gold band, so the band is a share of the track rather than an angle.
 */
export interface VibraniumRicochet {
  readonly duration_ms: number;
  readonly rearm_ms: number;
  readonly base_sweep_ms: number;
  readonly sweep_gain_ms: number;
  readonly min_sweep_ms: number;
  readonly sweet_spot_pct: number;
  readonly perfect_fraction_pct: number;
  readonly combo_streak: number;
  readonly combo_mult_pct: number;
  readonly combo_penalty_points: number;
  readonly points_per_perfect: number;
  readonly points_per_good: number;
  readonly streak_bonus_points: number;
}

/** Tuning for the Bifrost Forge Surge mini-game: a charge that rises to a peak and falls. */
export interface BifrostForgeSurge {
  readonly duration_ms: number;
  readonly rearm_ms: number;
  readonly base_cycle_ms: number;
  readonly cycle_gain_ms: number;
  readonly min_cycle_ms: number;
  readonly peak_band_pct: number;
  readonly perfect_fraction_pct: number;
  readonly charge_pct_per_hit: number;
  readonly instability_pct_per_miss: number;
  readonly instability_max_pct: number;
  readonly instability_cool_per_hit_pct: number;
  readonly stall_ms: number;
  readonly surge_target_pct: number;
  readonly surge_bonus_points: number;
  readonly points_per_perfect: number;
  readonly points_per_good: number;
  readonly streak_bonus_points: number;
}

/** Tuning for the Sanctum Sigil Trace mini-game: a turning mandala of nodes. */
export interface SanctumSigilTrace {
  readonly duration_ms: number;
  readonly nodes: number;
  readonly rearm_ms: number;
  readonly base_spin_deg_per_s: number;
  readonly spin_gain_deg_per_s: number;
  readonly max_spin_deg_per_s: number;
  readonly sweet_spot_deg: number;
  readonly perfect_fraction_pct: number;
  readonly wrong_seal_pct: number;
  readonly trace_target_pct: number;
  readonly completion_bonus_points: number;
  readonly points_per_perfect: number;
  readonly points_per_good: number;
  readonly streak_bonus_points: number;
}

export interface VillainMove {
  readonly id: string;
  readonly name: string;
  readonly power_pct: number;
  readonly target: TargetKind;
  /** The real-time attack shape that carries this move. */
  readonly pattern_id?: string;
  readonly unblockable?: boolean;
  readonly description?: string;
}

export interface CombatantStats {
  readonly hp: number;
  readonly atk: number;
  readonly def: number;
  readonly spd: number;
  readonly crit: number;
  readonly break_pips: number;
  readonly weaknesses: readonly string[];
}

export interface Baron extends CombatantStats {
  readonly id: string;
  readonly name: string;
  readonly baron: true;
  readonly score_value: number;
  readonly par_turns: number;
  readonly relics: readonly string[];
}

export interface DoomPhase extends CombatantStats {
  readonly id: number;
  readonly name: string;
  readonly moves: readonly VillainMove[];
}

export interface Doom {
  readonly id: string;
  readonly name: string;
  readonly baron: false;
  readonly hp: number;
  readonly score_value: number;
  readonly par_turns: number;
  readonly phases: readonly DoomPhase[];
}

export type Villain = Baron | Doom;

export interface Relic {
  readonly id: string;
  readonly name: string;
  readonly baron_id: string;
  readonly bonus: Readonly<Partial<Record<'hp' | 'atk' | 'def' | 'spd' | 'crit', number>>>;
}

export interface Difficulty {
  readonly id: string;
  readonly multiplier: number;
  readonly multiplier_pct: number;
}

export interface Scoring {
  readonly base_points: number;
  readonly points_per_turn_saved: number;
  readonly par_bonus: number;
  readonly no_damage_bonus: number;
  readonly assist_mult_pct: number;
  readonly rank_cutoffs: RankCutoffs;
}

export interface Constants {
  readonly crit_mult_pct: number;
  readonly break_mult_pct: number;
  readonly assist_mult_pct: number;
}

/** What a finished fight counts towards a hero's task. */
export type TaskMetric = 'task_games';

export const TASK_METRICS: readonly TaskMetric[] = ['task_games'];

/** One per-hero task: a metric to reach, and what reaching it pays once. */
export interface ProgressionTask {
  readonly id: string;
  readonly hero_id: string;
  readonly name: string;
  readonly description: string;
  readonly metric: TaskMetric;
  /** The dedicated mini-game this task opens. */
  readonly game_id: string;
  readonly goal: number;
  readonly reward_coins: number;
  readonly reward_points: number;
}

/** What a won fight pays, before any task reward. */
export interface ProgressionRewards {
  readonly coins_per_win: number;
  readonly coins_per_1000_score: number;
  readonly points_per_win: number;
  readonly points_per_dodge: number;
  readonly note: string;
}

/** How a round of tasks is dealt and what clearing one pays. */
export interface TaskRoundRules {
  readonly tasks_per_round: number;
  readonly round_clear_bonus_coins: number;
  readonly round_clear_bonus_points: number;
  readonly note: string;
}

/** How the verified hero task games are completed. */
export interface TaskGameRules {
  readonly completion_rank: TrialRank;
  readonly note: string;
}

/** What a store item does when it is bought or used. */
export type StoreEffect =
  | 'heal_pct'
  | 'strike_pct'
  | 'stun_ticks'
  | 'shield_hp'
  | 'hp_pct'
  | 'atk_pct'
  | 'def_pct'
  | 'crit_pct';

export const STORE_EFFECTS: readonly StoreEffect[] = [
  'heal_pct',
  'strike_pct',
  'stun_ticks',
  'shield_hp',
  'hp_pct',
  'atk_pct',
  'def_pct',
  'crit_pct',
];

/** One thing coins can buy. */
export interface StoreItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly effect: StoreEffect;
  readonly amount: number;
  readonly price: number;
}

/** The store: consumable tools and permanent per-hero upgrades. */
export interface StoreRules {
  readonly note: string;
  readonly tools: readonly StoreItem[];
  readonly tools_per_fight: number;
  readonly tools_note: string;
  readonly upgrades: readonly StoreItem[];
  readonly upgrades_note: string;
}

/** Coins, levels, points, task rounds and the store: everything a profile persists. */
export interface ProgressionRules {
  readonly note: string;
  readonly max_level: number;
  readonly starting_coins: number;
  /** `level_up_cost[i]` buys the move from level `i + 1` to `i + 2`. */
  readonly level_up_cost: readonly number[];
  readonly level_up_cost_note: string;
  readonly rewards: ProgressionRewards;
  readonly task_rounds: TaskRoundRules;
  readonly task_games: TaskGameRules;
  readonly tasks: readonly ProgressionTask[];
  readonly tasks_note: string;
  readonly store: StoreRules;
}

export interface TurnQueueRules {
  readonly ctb_threshold: number;
  readonly note: string;
}

export interface ArmorBreakRules {
  readonly stagger_turns: number;
  readonly pips_reset_on_break: boolean;
  readonly delay_collapse_on_break: number;
  readonly note: string;
}

export interface VillainAttackRules {
  readonly baron_power_pct: number;
  readonly baron_target: TargetKind;
  readonly note: string;
}

export interface RageRules {
  readonly min: number;
  readonly max: number;
  readonly gain_per_hit: number;
  readonly gain_per_ally_down: number;
  readonly note: string;
}

export interface OverloadRules {
  readonly power_pct: number;
  readonly turns: number;
  readonly resets_rage: boolean;
  readonly note: string;
}

export interface SynergyGaugeRules {
  readonly min: number;
  readonly max: number;
  readonly gain_by_slot: Readonly<Record<AbilitySlot, number>>;
  readonly note: string;
}

export interface TeamUpRules {
  readonly requires_full_gauge: boolean;
  readonly gauge_cost: number;
  readonly free_interrupt: boolean;
  readonly note: string;
}

export interface BeyonderCollapseRules {
  readonly move_id: string;
  readonly countdown_turns: number;
  readonly note: string;
}

/** Lanes, the guard, and the gold beam a guard reflects. */
export interface DefenseRules {
  readonly lanes: number;
  readonly guard_mitigation_pct: number;
  readonly beam_every_n_villain_turns: number;
  readonly beam_reflect_pct: number;
  readonly beam_reflect_cap: number;
  readonly note: string;
}

/** The free interrupt that raises a hero's charge so the queue picks them next. */
export interface HotSwapRules {
  readonly charge_grant: number;
  readonly cooldown_turns: number;
  readonly note: string;
}

/** The areas of a villain rig an aimed attack can land on. */
export const BODY_PART_REGIONS = ['head', 'chest', 'arm', 'leg'] as const;
export type BodyPartRegion = (typeof BODY_PART_REGIONS)[number];

/** One villain body part an aimed attack can strike. */
export interface BodyPart {
  readonly id: string;
  readonly name: string;
  readonly region: BodyPartRegion;
  readonly damage_pct: number;
  readonly extra_break_pips: number;
}

/** The parts an aimed attack may name, and the neutral part an unaimed attack resolves as. */
export interface BodyPartRules {
  readonly default_id: string;
  readonly parts: readonly BodyPart[];
  readonly note: string;
}

export interface CombatRules {
  readonly turn_queue: TurnQueueRules;
  readonly armor_break: ArmorBreakRules;
  readonly villain_attack: VillainAttackRules;
  readonly rage: RageRules;
  readonly overload: OverloadRules;
  readonly synergy: SynergyGaugeRules;
  readonly team_up: TeamUpRules;
  readonly beyonder_collapse: BeyonderCollapseRules;
  readonly defense: DefenseRules;
  readonly hot_swap: HotSwapRules;
  readonly body_parts: BodyPartRules;
  readonly realtime: RealtimeRules;
}

/** One villain attack shape: how it is telegraphed, where it lands and how hard it hits. */
export interface VillainPattern {
  readonly id: string;
  readonly kind: 'beam' | 'slam' | 'volley';
  readonly power_pct: number;
  readonly telegraph_ticks: number;
  /** A beam only: half the height of the band it sweeps. */
  readonly half_width?: number;
  /** A slam or a volley only: the radius of the circle it lands on. */
  readonly radius?: number;
  /** A volley only: how long its projectile is in flight. */
  readonly travel_ticks?: number;
}

/** The stage the two fixed positions are drawn in, and the hero's hit circle. */
export interface RealtimeHeroRules {
  readonly arena_width: number;
  readonly arena_height: number;
  readonly radius: number;
  readonly jump_ticks: number;
  /** The shortest gap between two of the hero's casts, in ticks. */
  readonly cast_interval_ticks: number;
  readonly note: string;
}

/** The side of the villain a hero enters from. */
export type EntrySide = 'left' | 'right';
export const ENTRY_SIDES: readonly EntrySide[] = ['left', 'right'];

/** Fixed entry zones, and the strike that entering performs. */
export interface EntryRules {
  readonly sides: readonly EntrySide[];
  readonly default_side: EntrySide;
  readonly hero_x: Readonly<Record<EntrySide, number>>;
  readonly hero_y: number;
  readonly entry_attack_power_pct: number;
  readonly entry_attack_break_pips: number;
  readonly entry_attack_ticks: number;
  readonly entry_attack_part: Readonly<Record<EntrySide, string>>;
  readonly note: string;
}

/** Which attack kinds each posture avoids. */
export interface PostureRules {
  readonly jump_avoids: readonly VillainPattern['kind'][];
  readonly crouch_avoids: readonly VillainPattern['kind'][];
  readonly note: string;
}

/** Where the villain stands and how its own timers run. */
export interface RealtimeVillainRules {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly attack_interval_ticks: number;
  readonly stagger_ticks: number;
  readonly overload_ticks: number;
  readonly collapse_countdown_ticks: number;
  readonly note: string;
}

/** How long a hero ability takes to arrive. */
export interface RealtimeProjectileRules {
  readonly hero_travel_ticks: number;
  readonly note: string;
}

/** Continuous-combat rules: everything the fixed-tick simulation reads. */
export interface RealtimeRules {
  readonly note: string;
  readonly turn_ticks: number;
  readonly turn_ticks_note: string;
  readonly hero: RealtimeHeroRules;
  readonly villain: RealtimeVillainRules;
  readonly entry: EntryRules;
  readonly projectile: RealtimeProjectileRules;
  readonly postures: PostureRules;
  readonly patterns: readonly VillainPattern[];
  readonly patterns_note: string;
}

/** How long the stage's attack ring takes to close, and the windows it grades. */
export interface CombatRingRules {
  readonly shrink_ms: number;
  readonly perfect_window_ms: number;
  readonly good_window_ms: number;
}

/** The parry telegraph and the window in which a parry lands. */
export interface ParryRules {
  readonly telegraph_ms: number;
  readonly window_ms: number;
  readonly perfect_window_ms: number;
}

/** Hitstop, shake and floating-text lifetimes. */
export interface FeedbackRules {
  readonly hitstop_ms: number;
  readonly hitstop_crit_ms: number;
  readonly shake_px: number;
  readonly shake_decay_ms: number;
  readonly number_rise_ms: number;
  readonly onomatopoeia_ms: number;
}

/** How long the stage spends animating each kind of turn. */
export interface StageRules {
  readonly hero_strike_ms: number;
  readonly villain_strike_ms: number;
  readonly turn_gap_ms: number;
}

/** Presentation timing for live combat, in milliseconds. */
export interface LiveRules {
  readonly telegraph_ms: number;
  readonly auto_basic_ms: number;
  readonly hero_ready_gap_ms: number;
  readonly dash_ms: number;
  readonly iframe_ms: number;
  readonly note: string;
}

/**
 * Presentation timing. None of it feeds the engine's arithmetic: a turn resolves from
 * the combat rules alone, and these values only decide how the result is staged.
 */
export interface TimingRules {
  readonly combat_ring: CombatRingRules;
  readonly parry: ParryRules;
  readonly feedback: FeedbackRules;
  readonly stage: StageRules;
  readonly live: LiveRules;
}

export interface DoomstadtGate {
  readonly requires_all_barons_defeated: boolean;
  readonly baron_ids: readonly string[];
  readonly locked_message: string;
}

export interface DoomPhaseTransitionGate {
  readonly trigger: string;
  readonly transition_ms: number;
  readonly invulnerable_during_transition: boolean;
}

export interface Gates {
  readonly doomstadt: DoomstadtGate;
  readonly doom_phase_transition: DoomPhaseTransitionGate;
}

export interface GameInfo {
  readonly title: string;
  readonly tick_rate_hz: number;
  readonly max_heroes_per_run: number;
  readonly energy_max: number;
  readonly energy_start: number;
}

export interface GameRules {
  readonly contract_version: string;
  readonly game: GameInfo;
  readonly formulas: Readonly<Record<string, string>>;
  readonly constants: Constants;
  readonly combat: CombatRules;
  readonly timing: TimingRules;
  readonly heroes: readonly Hero[];
  readonly synergies: readonly Synergy[];
  readonly trials: readonly Trial[];
  readonly villains: readonly Villain[];
  readonly relics: readonly Relic[];
  readonly gates: Gates;
  readonly difficulty: readonly Difficulty[];
  readonly scoring: Scoring;
  readonly progression: ProgressionRules;
}

/** Thrown when a contract does not have the shape the engine depends on. */
export class RulesContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RulesContractError';
  }
}

function fail(path: string, expected: string): never {
  throw new RulesContractError(`${path}: expected ${expected}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'an object');
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    fail(path, 'an array');
  }
  return value;
}

function str(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(path, 'a non-empty string');
  }
  return value;
}

function int(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(path, 'an integer');
  }
  return value;
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    fail(path, 'a boolean');
  }
  return value;
}

function strArray(value: unknown, path: string): string[] {
  return array(value, path).map((entry, index) => str(entry, `${path}[${index}]`));
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  const text = str(value, path);
  if (!(allowed as readonly string[]).includes(text)) {
    fail(path, `one of ${allowed.join(', ')}`);
  }
  return text as T;
}

function parseAbility(raw: unknown, path: string): Ability {
  const source = record(raw, path);
  const ability: Ability = {
    id: str(source['id'], `${path}.id`),
    name: str(source['name'], `${path}.name`),
    archetype: oneOf(source['archetype'], ABILITY_ARCHETYPES, `${path}.archetype`),
    travel_ticks: int(source['travel_ticks'], `${path}.travel_ticks`),
    power_pct: int(source['power_pct'], `${path}.power_pct`),
    cooldown_turns: int(source['cooldown_turns'], `${path}.cooldown_turns`),
    charges: int(source['charges'], `${path}.charges`),
    reload_ticks: int(source['reload_ticks'], `${path}.reload_ticks`),
    level_power_bonus_pct: int(source['level_power_bonus_pct'], `${path}.level_power_bonus_pct`),
    max_level: int(source['max_level'], `${path}.max_level`),
    level_costs: array(source['level_costs'], `${path}.level_costs`).map((entry, index) =>
      int(entry, `${path}.level_costs[${index}]`),
    ),
    energy_cost: int(source['energy_cost'], `${path}.energy_cost`),
    energy_gain: int(source['energy_gain'], `${path}.energy_gain`),
    break_pips: int(source['break_pips'], `${path}.break_pips`),
    target: oneOf(source['target'], ['single', 'all'] as const, `${path}.target`),
    ...(source['strikes'] === undefined
      ? {}
      : { strikes: int(source['strikes'], `${path}.strikes`) }),
    ...(source['pierce_shield'] === undefined
      ? {}
      : { pierce_shield: bool(source['pierce_shield'], `${path}.pierce_shield`) }),
    ...(source['shield_hp'] === undefined
      ? {}
      : { shield_hp: int(source['shield_hp'], `${path}.shield_hp`) }),
    ...(source['heal_hp'] === undefined ? {} : { heal_hp: int(source['heal_hp'], `${path}.heal_hp`) }),
  };
  return ability;
}

function parseKit(raw: unknown, path: string): Kit {
  const source = record(raw, path);
  return {
    basic: parseAbility(source['basic'], `${path}.basic`),
    skill: parseAbility(source['skill'], `${path}.skill`),
    ult: parseAbility(source['ult'], `${path}.ult`),
  };
}

function parsePerk(raw: unknown, path: string): Perk {
  const source = record(raw, path);
  const numeric = ['crit_bonus_vs_broken', 'reflect_pct', 'reflect_cap', 'extra_break_pips', 'heal_break_guard_pips'] as const;
  const perk: Record<string, unknown> = {
    id: str(source['id'], `${path}.id`),
    name: str(source['name'], `${path}.name`),
    description: str(source['description'], `${path}.description`),
  };
  for (const key of numeric) {
    if (source[key] !== undefined) {
      perk[key] = int(source[key], `${path}.${key}`);
    }
  }
  return perk as unknown as Perk;
}

function parseTiers(raw: unknown, path: string): TierStats[] {
  const tiers = array(raw, path).map((entry, index) => {
    const source = record(entry, `${path}[${index}]`);
    return {
      tier: int(source['tier'], `${path}[${index}].tier`),
      hp: int(source['hp'], `${path}[${index}].hp`),
      atk: int(source['atk'], `${path}[${index}].atk`),
      def: int(source['def'], `${path}[${index}].def`),
      spd: int(source['spd'], `${path}[${index}].spd`),
      crit: int(source['crit'], `${path}[${index}].crit`),
    } satisfies TierStats;
  });

  const expected = [0, 1, 2, 3];
  if (tiers.map((tier) => tier.tier).join(',') !== expected.join(',')) {
    fail(path, 'tiers 0,1,2,3 in ascending order');
  }
  return tiers;
}

function parseHero(raw: unknown, path: string): Hero {
  const source = record(raw, path);
  return {
    id: str(source['id'], `${path}.id`),
    name: str(source['name'], `${path}.name`),
    title: str(source['title'], `${path}.title`),
    tags: strArray(source['tags'], `${path}.tags`),
    tiers: parseTiers(source['tiers'], `${path}.tiers`),
    kit: parseKit(source['kit'], `${path}.kit`),
    s_rank_perk: parsePerk(source['s_rank_perk'], `${path}.s_rank_perk`),
  };
}

function parseSynergy(raw: unknown, path: string): Synergy {
  const source = record(raw, path);
  const synergy: Record<string, unknown> = {
    id: str(source['id'], `${path}.id`),
    name: str(source['name'], `${path}.name`),
    heroes: strArray(source['heroes'], `${path}.heroes`),
    description: str(source['description'], `${path}.description`),
    energy_cost: int(source['energy_cost'], `${path}.energy_cost`),
    cooldown_turns: int(source['cooldown_turns'], `${path}.cooldown_turns`),
  };
  if (source['alt_name'] !== undefined) {
    synergy['alt_name'] = str(source['alt_name'], `${path}.alt_name`);
  }
  for (const key of ['power_pct', 'break_pips', 'shield_hp', 'reflect_pct', 'reflect_cap'] as const) {
    if (source[key] !== undefined) {
      synergy[key] = int(source[key], `${path}.${key}`);
    }
  }
  return synergy as unknown as Synergy;
}

function parseCutoffs(raw: unknown, path: string): RankCutoffs {
  const source = record(raw, path);
  return {
    'S+': int(source['S+'], `${path}.S+`),
    S: int(source['S'], `${path}.S`),
    A: int(source['A'], `${path}.A`),
    B: int(source['B'], `${path}.B`),
    C: int(source['C'], `${path}.C`),
  };
}

function parseTrialCutoffs(raw: unknown, path: string): TrialRankCutoffs {
  const source = record(raw, path);
  if (source['S+'] !== undefined) {
    fail(`${path}.S+`, 'no trial rank above S');
  }
  return {
    S: int(source['S'], `${path}.S`),
    A: int(source['A'], `${path}.A`),
    B: int(source['B'], `${path}.B`),
    C: int(source['C'], `${path}.C`),
  };
}

function parseArcCalibration(raw: unknown, path: string): ArcCalibration {
  const source = record(raw, path);
  return {
    duration_ms: int(source['duration_ms'], `${path}.duration_ms`),
    arcs: int(source['arcs'], `${path}.arcs`),
    rearm_ms: int(source['rearm_ms'], `${path}.rearm_ms`),
    base_spin_deg_per_s: int(source['base_spin_deg_per_s'], `${path}.base_spin_deg_per_s`),
    spin_gain_deg_per_s: int(source['spin_gain_deg_per_s'], `${path}.spin_gain_deg_per_s`),
    max_spin_deg_per_s: int(source['max_spin_deg_per_s'], `${path}.max_spin_deg_per_s`),
    sweet_spot_deg: int(source['sweet_spot_deg'], `${path}.sweet_spot_deg`),
    perfect_fraction_pct: int(source['perfect_fraction_pct'], `${path}.perfect_fraction_pct`),
    overdrive_streak: int(source['overdrive_streak'], `${path}.overdrive_streak`),
    overdrive_sweet_spot_deg: int(
      source['overdrive_sweet_spot_deg'],
      `${path}.overdrive_sweet_spot_deg`,
    ),
    overdrive_mult_pct: int(source['overdrive_mult_pct'], `${path}.overdrive_mult_pct`),
    heat_per_miss_pct: int(source['heat_per_miss_pct'], `${path}.heat_per_miss_pct`),
    heat_cool_per_hit_pct: int(source['heat_cool_per_hit_pct'], `${path}.heat_cool_per_hit_pct`),
    heat_max_pct: int(source['heat_max_pct'], `${path}.heat_max_pct`),
    vent_ms: int(source['vent_ms'], `${path}.vent_ms`),
    points_per_perfect: int(source['points_per_perfect'], `${path}.points_per_perfect`),
    points_per_good: int(source['points_per_good'], `${path}.points_per_good`),
    streak_bonus_points: int(source['streak_bonus_points'], `${path}.streak_bonus_points`),
  };
}

function parseTrial(raw: unknown, path: string): Trial {
  const source = record(raw, path);
  const trial: Trial = {
    id: str(source['id'], `${path}.id`),
    name: str(source['name'], `${path}.name`),
    hero_id: str(source['hero_id'], `${path}.hero_id`),
    par_turns: int(source['par_turns'], `${path}.par_turns`),
    min_clear_ms: int(source['min_clear_ms'], `${path}.min_clear_ms`),
    rank_cutoffs: parseTrialCutoffs(source['rank_cutoffs'], `${path}.rank_cutoffs`),
  };
  if (source['arc'] === undefined) {
    return withMiniGame(trial, source, path);
  }
  return withMiniGame(
    { ...trial, arc: parseArcCalibration(source['arc'], `${path}.arc`) },
    source,
    path,
  );
}

/** Attach whichever mini-game block a trial carries, if any. */
function withMiniGame(trial: Trial, source: Record<string, unknown>, path: string): Trial {
  if (source['ricochet'] !== undefined) {
    return { ...trial, ricochet: parseRicochet(source['ricochet'], `${path}.ricochet`) };
  }
  if (source['forge'] !== undefined) {
    return { ...trial, forge: parseForge(source['forge'], `${path}.forge`) };
  }
  if (source['sigil'] !== undefined) {
    return { ...trial, sigil: parseSigil(source['sigil'], `${path}.sigil`) };
  }
  return trial;
}

function parseRicochet(raw: unknown, path: string): VibraniumRicochet {
  const source = record(raw, path);
  return {
    duration_ms: int(source['duration_ms'], `${path}.duration_ms`),
    rearm_ms: int(source['rearm_ms'], `${path}.rearm_ms`),
    base_sweep_ms: int(source['base_sweep_ms'], `${path}.base_sweep_ms`),
    sweep_gain_ms: int(source['sweep_gain_ms'], `${path}.sweep_gain_ms`),
    min_sweep_ms: int(source['min_sweep_ms'], `${path}.min_sweep_ms`),
    sweet_spot_pct: int(source['sweet_spot_pct'], `${path}.sweet_spot_pct`),
    perfect_fraction_pct: int(source['perfect_fraction_pct'], `${path}.perfect_fraction_pct`),
    combo_streak: int(source['combo_streak'], `${path}.combo_streak`),
    combo_mult_pct: int(source['combo_mult_pct'], `${path}.combo_mult_pct`),
    combo_penalty_points: int(source['combo_penalty_points'], `${path}.combo_penalty_points`),
    points_per_perfect: int(source['points_per_perfect'], `${path}.points_per_perfect`),
    points_per_good: int(source['points_per_good'], `${path}.points_per_good`),
    streak_bonus_points: int(source['streak_bonus_points'], `${path}.streak_bonus_points`),
  };
}

function parseForge(raw: unknown, path: string): BifrostForgeSurge {
  const source = record(raw, path);
  return {
    duration_ms: int(source['duration_ms'], `${path}.duration_ms`),
    rearm_ms: int(source['rearm_ms'], `${path}.rearm_ms`),
    base_cycle_ms: int(source['base_cycle_ms'], `${path}.base_cycle_ms`),
    cycle_gain_ms: int(source['cycle_gain_ms'], `${path}.cycle_gain_ms`),
    min_cycle_ms: int(source['min_cycle_ms'], `${path}.min_cycle_ms`),
    peak_band_pct: int(source['peak_band_pct'], `${path}.peak_band_pct`),
    perfect_fraction_pct: int(source['perfect_fraction_pct'], `${path}.perfect_fraction_pct`),
    charge_pct_per_hit: int(source['charge_pct_per_hit'], `${path}.charge_pct_per_hit`),
    instability_pct_per_miss: int(
      source['instability_pct_per_miss'],
      `${path}.instability_pct_per_miss`,
    ),
    instability_max_pct: int(source['instability_max_pct'], `${path}.instability_max_pct`),
    instability_cool_per_hit_pct: int(
      source['instability_cool_per_hit_pct'],
      `${path}.instability_cool_per_hit_pct`,
    ),
    stall_ms: int(source['stall_ms'], `${path}.stall_ms`),
    surge_target_pct: int(source['surge_target_pct'], `${path}.surge_target_pct`),
    surge_bonus_points: int(source['surge_bonus_points'], `${path}.surge_bonus_points`),
    points_per_perfect: int(source['points_per_perfect'], `${path}.points_per_perfect`),
    points_per_good: int(source['points_per_good'], `${path}.points_per_good`),
    streak_bonus_points: int(source['streak_bonus_points'], `${path}.streak_bonus_points`),
  };
}

function parseSigil(raw: unknown, path: string): SanctumSigilTrace {
  const source = record(raw, path);
  return {
    duration_ms: int(source['duration_ms'], `${path}.duration_ms`),
    nodes: int(source['nodes'], `${path}.nodes`),
    rearm_ms: int(source['rearm_ms'], `${path}.rearm_ms`),
    base_spin_deg_per_s: int(source['base_spin_deg_per_s'], `${path}.base_spin_deg_per_s`),
    spin_gain_deg_per_s: int(source['spin_gain_deg_per_s'], `${path}.spin_gain_deg_per_s`),
    max_spin_deg_per_s: int(source['max_spin_deg_per_s'], `${path}.max_spin_deg_per_s`),
    sweet_spot_deg: int(source['sweet_spot_deg'], `${path}.sweet_spot_deg`),
    perfect_fraction_pct: int(source['perfect_fraction_pct'], `${path}.perfect_fraction_pct`),
    wrong_seal_pct: int(source['wrong_seal_pct'], `${path}.wrong_seal_pct`),
    trace_target_pct: int(source['trace_target_pct'], `${path}.trace_target_pct`),
    completion_bonus_points: int(
      source['completion_bonus_points'],
      `${path}.completion_bonus_points`,
    ),
    points_per_perfect: int(source['points_per_perfect'], `${path}.points_per_perfect`),
    points_per_good: int(source['points_per_good'], `${path}.points_per_good`),
    streak_bonus_points: int(source['streak_bonus_points'], `${path}.streak_bonus_points`),
  };
}

function parseTiming(raw: unknown, path: string): TimingRules {
  const source = record(raw, path);
  const ring = record(source['combat_ring'], `${path}.combat_ring`);
  const parry = record(source['parry'], `${path}.parry`);
  const feedback = record(source['feedback'], `${path}.feedback`);
  const stage = record(source['stage'], `${path}.stage`);
  const live = record(source['live'], `${path}.live`);
  return {
    combat_ring: {
      shrink_ms: int(ring['shrink_ms'], `${path}.combat_ring.shrink_ms`),
      perfect_window_ms: int(ring['perfect_window_ms'], `${path}.combat_ring.perfect_window_ms`),
      good_window_ms: int(ring['good_window_ms'], `${path}.combat_ring.good_window_ms`),
    },
    parry: {
      telegraph_ms: int(parry['telegraph_ms'], `${path}.parry.telegraph_ms`),
      window_ms: int(parry['window_ms'], `${path}.parry.window_ms`),
      perfect_window_ms: int(parry['perfect_window_ms'], `${path}.parry.perfect_window_ms`),
    },
    feedback: {
      hitstop_ms: int(feedback['hitstop_ms'], `${path}.feedback.hitstop_ms`),
      hitstop_crit_ms: int(feedback['hitstop_crit_ms'], `${path}.feedback.hitstop_crit_ms`),
      shake_px: int(feedback['shake_px'], `${path}.feedback.shake_px`),
      shake_decay_ms: int(feedback['shake_decay_ms'], `${path}.feedback.shake_decay_ms`),
      number_rise_ms: int(feedback['number_rise_ms'], `${path}.feedback.number_rise_ms`),
      onomatopoeia_ms: int(feedback['onomatopoeia_ms'], `${path}.feedback.onomatopoeia_ms`),
    },
    stage: {
      hero_strike_ms: int(stage['hero_strike_ms'], `${path}.stage.hero_strike_ms`),
      villain_strike_ms: int(stage['villain_strike_ms'], `${path}.stage.villain_strike_ms`),
      turn_gap_ms: int(stage['turn_gap_ms'], `${path}.stage.turn_gap_ms`),
    },
    live: {
      telegraph_ms: int(live['telegraph_ms'], `${path}.live.telegraph_ms`),
      auto_basic_ms: int(live['auto_basic_ms'], `${path}.live.auto_basic_ms`),
      hero_ready_gap_ms: int(live['hero_ready_gap_ms'], `${path}.live.hero_ready_gap_ms`),
      dash_ms: int(live['dash_ms'], `${path}.live.dash_ms`),
      iframe_ms: int(live['iframe_ms'], `${path}.live.iframe_ms`),
      note: str(live['note'], `${path}.live.note`),
    },
  };
}

function parseCombatantStats(source: Record<string, unknown>, path: string): CombatantStats {
  return {
    hp: int(source['hp'], `${path}.hp`),
    atk: int(source['atk'], `${path}.atk`),
    def: int(source['def'], `${path}.def`),
    spd: int(source['spd'], `${path}.spd`),
    crit: int(source['crit'], `${path}.crit`),
    break_pips: int(source['break_pips'], `${path}.break_pips`),
    weaknesses: strArray(source['weaknesses'], `${path}.weaknesses`),
  };
}

function parseMove(raw: unknown, path: string): VillainMove {
  const source = record(raw, path);
  const move: Record<string, unknown> = {
    id: str(source['id'], `${path}.id`),
    name: str(source['name'], `${path}.name`),
    power_pct: int(source['power_pct'], `${path}.power_pct`),
    target: oneOf(source['target'], ['single', 'all'] as const, `${path}.target`),
  };
  if (source['unblockable'] !== undefined) {
    move['unblockable'] = bool(source['unblockable'], `${path}.unblockable`);
  }
  if (source['pattern_id'] !== undefined) {
    move['pattern_id'] = str(source['pattern_id'], `${path}.pattern_id`);
  }
  if (source['description'] !== undefined) {
    move['description'] = str(source['description'], `${path}.description`);
  }
  return move as unknown as VillainMove;
}

function parseVillain(raw: unknown, path: string): Villain {
  const source = record(raw, path);
  const isBaron = bool(source['baron'], `${path}.baron`);
  const id = str(source['id'], `${path}.id`);
  const name = str(source['name'], `${path}.name`);
  const scoreValue = int(source['score_value'], `${path}.score_value`);
  const parTurns = int(source['par_turns'], `${path}.par_turns`);

  if (isBaron) {
    return {
      ...parseCombatantStats(source, path),
      id,
      name,
      baron: true,
      score_value: scoreValue,
      par_turns: parTurns,
      relics: strArray(source['relics'], `${path}.relics`),
    };
  }

  const phases = array(source['phases'], `${path}.phases`).map((entry, index) => {
    const phase = record(entry, `${path}.phases[${index}]`);
    return {
      ...parseCombatantStats(phase, `${path}.phases[${index}]`),
      id: int(phase['id'], `${path}.phases[${index}].id`),
      name: str(phase['name'], `${path}.phases[${index}].name`),
      moves: array(phase['moves'], `${path}.phases[${index}].moves`).map((move, moveIndex) =>
        parseMove(move, `${path}.phases[${index}].moves[${moveIndex}]`),
      ),
    } satisfies DoomPhase;
  });

  if (phases.length !== 3) {
    fail(`${path}.phases`, 'exactly 3 phases');
  }
  if (phases.reduce((total, phase) => total + phase.hp, 0) !== int(source['hp'], `${path}.hp`)) {
    fail(`${path}.hp`, 'the sum of its phase hp');
  }

  return {
    id,
    name,
    baron: false,
    hp: int(source['hp'], `${path}.hp`),
    score_value: scoreValue,
    par_turns: parTurns,
    phases,
  };
}

function parseRelic(raw: unknown, path: string): Relic {
  const source = record(raw, path);
  const bonusSource = record(source['bonus'], `${path}.bonus`);
  const bonus: Record<string, number> = {};
  for (const key of ['hp', 'atk', 'def', 'spd', 'crit'] as const) {
    if (bonusSource[key] !== undefined) {
      bonus[key] = int(bonusSource[key], `${path}.bonus.${key}`);
    }
  }
  return {
    id: str(source['id'], `${path}.id`),
    name: str(source['name'], `${path}.name`),
    baron_id: str(source['baron_id'], `${path}.baron_id`),
    bonus,
  };
}

function parseNote(source: Record<string, unknown>, path: string): string {
  return str(source['note'], `${path}.note`);
}

function parseCombat(raw: unknown, path: string): CombatRules {
  const source = record(raw, path);

  const turnQueue = record(source['turn_queue'], `${path}.turn_queue`);
  const armorBreak = record(source['armor_break'], `${path}.armor_break`);
  const villainAttack = record(source['villain_attack'], `${path}.villain_attack`);
  const rage = record(source['rage'], `${path}.rage`);
  const overload = record(source['overload'], `${path}.overload`);
  const synergy = record(source['synergy'], `${path}.synergy`);
  const teamUp = record(source['team_up'], `${path}.team_up`);
  const collapse = record(source['beyonder_collapse'], `${path}.beyonder_collapse`);
  const defense = record(source['defense'], `${path}.defense`);
  const hotSwap = record(source['hot_swap'], `${path}.hot_swap`);
  const bodyParts = record(source['body_parts'], `${path}.body_parts`);
  const realtime = parseRealtime(source['realtime'], `${path}.realtime`);
  const gainBySlot = record(synergy['gain_by_slot'], `${path}.synergy.gain_by_slot`);

  return {
    turn_queue: {
      ctb_threshold: int(turnQueue['ctb_threshold'], `${path}.turn_queue.ctb_threshold`),
      note: parseNote(turnQueue, `${path}.turn_queue`),
    },
    armor_break: {
      stagger_turns: int(armorBreak['stagger_turns'], `${path}.armor_break.stagger_turns`),
      pips_reset_on_break: bool(
        armorBreak['pips_reset_on_break'],
        `${path}.armor_break.pips_reset_on_break`,
      ),
      delay_collapse_on_break: int(
        armorBreak['delay_collapse_on_break'],
        `${path}.armor_break.delay_collapse_on_break`,
      ),
      note: parseNote(armorBreak, `${path}.armor_break`),
    },
    villain_attack: {
      baron_power_pct: int(villainAttack['baron_power_pct'], `${path}.villain_attack.baron_power_pct`),
      baron_target: oneOf(
        villainAttack['baron_target'],
        ['single', 'all'] as const,
        `${path}.villain_attack.baron_target`,
      ),
      note: parseNote(villainAttack, `${path}.villain_attack`),
    },
    rage: {
      min: int(rage['min'], `${path}.rage.min`),
      max: int(rage['max'], `${path}.rage.max`),
      gain_per_hit: int(rage['gain_per_hit'], `${path}.rage.gain_per_hit`),
      gain_per_ally_down: int(rage['gain_per_ally_down'], `${path}.rage.gain_per_ally_down`),
      note: parseNote(rage, `${path}.rage`),
    },
    overload: {
      power_pct: int(overload['power_pct'], `${path}.overload.power_pct`),
      turns: int(overload['turns'], `${path}.overload.turns`),
      resets_rage: bool(overload['resets_rage'], `${path}.overload.resets_rage`),
      note: parseNote(overload, `${path}.overload`),
    },
    synergy: {
      min: int(synergy['min'], `${path}.synergy.min`),
      max: int(synergy['max'], `${path}.synergy.max`),
      gain_by_slot: {
        basic: int(gainBySlot['basic'], `${path}.synergy.gain_by_slot.basic`),
        skill: int(gainBySlot['skill'], `${path}.synergy.gain_by_slot.skill`),
        ult: int(gainBySlot['ult'], `${path}.synergy.gain_by_slot.ult`),
      },
      note: parseNote(synergy, `${path}.synergy`),
    },
    team_up: {
      requires_full_gauge: bool(teamUp['requires_full_gauge'], `${path}.team_up.requires_full_gauge`),
      gauge_cost: int(teamUp['gauge_cost'], `${path}.team_up.gauge_cost`),
      free_interrupt: bool(teamUp['free_interrupt'], `${path}.team_up.free_interrupt`),
      note: parseNote(teamUp, `${path}.team_up`),
    },
    beyonder_collapse: {
      move_id: str(collapse['move_id'], `${path}.beyonder_collapse.move_id`),
      countdown_turns: int(collapse['countdown_turns'], `${path}.beyonder_collapse.countdown_turns`),
      note: parseNote(collapse, `${path}.beyonder_collapse`),
    },
    defense: {
      lanes: int(defense['lanes'], `${path}.defense.lanes`),
      guard_mitigation_pct: int(
        defense['guard_mitigation_pct'],
        `${path}.defense.guard_mitigation_pct`,
      ),
      beam_every_n_villain_turns: int(
        defense['beam_every_n_villain_turns'],
        `${path}.defense.beam_every_n_villain_turns`,
      ),
      beam_reflect_pct: int(defense['beam_reflect_pct'], `${path}.defense.beam_reflect_pct`),
      beam_reflect_cap: int(defense['beam_reflect_cap'], `${path}.defense.beam_reflect_cap`),
      note: parseNote(defense, `${path}.defense`),
    },
    hot_swap: {
      charge_grant: int(hotSwap['charge_grant'], `${path}.hot_swap.charge_grant`),
      cooldown_turns: int(hotSwap['cooldown_turns'], `${path}.hot_swap.cooldown_turns`),
      note: parseNote(hotSwap, `${path}.hot_swap`),
    },
    body_parts: {
      default_id: str(bodyParts['default_id'], `${path}.body_parts.default_id`),
      parts: array(bodyParts['parts'], `${path}.body_parts.parts`).map((entry, index) => {
        const part = record(entry, `${path}.body_parts.parts[${index}]`);
        return {
          id: str(part['id'], `${path}.body_parts.parts[${index}].id`),
          name: str(part['name'], `${path}.body_parts.parts[${index}].name`),
          region: oneOf(
            part['region'],
            BODY_PART_REGIONS,
            `${path}.body_parts.parts[${index}].region`,
          ),
          damage_pct: int(part['damage_pct'], `${path}.body_parts.parts[${index}].damage_pct`),
          extra_break_pips: int(
            part['extra_break_pips'],
            `${path}.body_parts.parts[${index}].extra_break_pips`,
          ),
        };
      }),
      note: parseNote(bodyParts, `${path}.body_parts`),
    },
    realtime,
  };
}

/** A field that is absent when the pattern does not use it, and an integer when present. */
function optionalInt(source: Record<string, unknown>, key: string, path: string): number | undefined {
  const value = source[key];
  return value === undefined ? undefined : int(value, `${path}.${key}`);
}

function parseRealtime(raw: unknown, path: string): RealtimeRules {
  const source = record(raw, path);
  const hero = record(source['hero'], `${path}.hero`);
  const villain = record(source['villain'], `${path}.villain`);
  const projectile = record(source['projectile'], `${path}.projectile`);
  const entry = record(source['entry'], `${path}.entry`);
  const postures = record(source['postures'], `${path}.postures`);
  const heroX = record(entry['hero_x'], `${path}.entry.hero_x`);
  const entryPart = record(entry['entry_attack_part'], `${path}.entry.entry_attack_part`);
  const patternKinds = ['beam', 'slam', 'volley'] as const;

  return {
    note: parseNote(source, path),
    turn_ticks: int(source['turn_ticks'], `${path}.turn_ticks`),
    turn_ticks_note: str(source['turn_ticks_note'], `${path}.turn_ticks_note`),
    hero: {
      arena_width: int(hero['arena_width'], `${path}.hero.arena_width`),
      arena_height: int(hero['arena_height'], `${path}.hero.arena_height`),
      radius: int(hero['radius'], `${path}.hero.radius`),
      jump_ticks: int(hero['jump_ticks'], `${path}.hero.jump_ticks`),
      cast_interval_ticks: int(hero['cast_interval_ticks'], `${path}.hero.cast_interval_ticks`),
      note: parseNote(hero, `${path}.hero`),
    },
    villain: {
      x: int(villain['x'], `${path}.villain.x`),
      y: int(villain['y'], `${path}.villain.y`),
      radius: int(villain['radius'], `${path}.villain.radius`),
      attack_interval_ticks: int(
        villain['attack_interval_ticks'],
        `${path}.villain.attack_interval_ticks`,
      ),
      stagger_ticks: int(villain['stagger_ticks'], `${path}.villain.stagger_ticks`),
      overload_ticks: int(villain['overload_ticks'], `${path}.villain.overload_ticks`),
      collapse_countdown_ticks: int(
        villain['collapse_countdown_ticks'],
        `${path}.villain.collapse_countdown_ticks`,
      ),
      note: parseNote(villain, `${path}.villain`),
    },
    entry: {
      sides: array(entry['sides'], `${path}.entry.sides`).map((side, index) =>
        oneOf(side, ENTRY_SIDES, `${path}.entry.sides[${index}]`),
      ),
      default_side: oneOf(entry['default_side'], ENTRY_SIDES, `${path}.entry.default_side`),
      hero_x: {
        left: int(heroX['left'], `${path}.entry.hero_x.left`),
        right: int(heroX['right'], `${path}.entry.hero_x.right`),
      },
      hero_y: int(entry['hero_y'], `${path}.entry.hero_y`),
      entry_attack_power_pct: int(
        entry['entry_attack_power_pct'],
        `${path}.entry.entry_attack_power_pct`,
      ),
      entry_attack_break_pips: int(
        entry['entry_attack_break_pips'],
        `${path}.entry.entry_attack_break_pips`,
      ),
      entry_attack_ticks: int(entry['entry_attack_ticks'], `${path}.entry.entry_attack_ticks`),
      entry_attack_part: {
        left: str(entryPart['left'], `${path}.entry.entry_attack_part.left`),
        right: str(entryPart['right'], `${path}.entry.entry_attack_part.right`),
      },
      note: parseNote(entry, `${path}.entry`),
    },
    projectile: {
      hero_travel_ticks: int(projectile['hero_travel_ticks'], `${path}.projectile.hero_travel_ticks`),
      note: parseNote(projectile, `${path}.projectile`),
    },
    postures: {
      jump_avoids: array(postures['jump_avoids'], `${path}.postures.jump_avoids`).map(
        (kind, index) =>
          oneOf(kind, patternKinds, `${path}.postures.jump_avoids[${index}]`),
      ),
      crouch_avoids: array(postures['crouch_avoids'], `${path}.postures.crouch_avoids`).map(
        (kind, index) =>
          oneOf(kind, patternKinds, `${path}.postures.crouch_avoids[${index}]`),
      ),
      note: parseNote(postures, `${path}.postures`),
    },
    patterns: array(source['patterns'], `${path}.patterns`).map((entry, index) => {
      const patternPath = `${path}.patterns[${index}]`;
      const pattern = record(entry, patternPath);
      const halfWidth = optionalInt(pattern, 'half_width', patternPath);
      const radius = optionalInt(pattern, 'radius', patternPath);
      const travelTicks = optionalInt(pattern, 'travel_ticks', patternPath);
      return {
        id: str(pattern['id'], `${patternPath}.id`),
        kind: oneOf(pattern['kind'], patternKinds, `${patternPath}.kind`),
        power_pct: int(pattern['power_pct'], `${patternPath}.power_pct`),
        telegraph_ticks: int(pattern['telegraph_ticks'], `${patternPath}.telegraph_ticks`),
        ...(halfWidth === undefined ? {} : { half_width: halfWidth }),
        ...(radius === undefined ? {} : { radius }),
        ...(travelTicks === undefined ? {} : { travel_ticks: travelTicks }),
      };
    }),
    patterns_note: str(source['patterns_note'], `${path}.patterns_note`),
  };
}

function parseScoring(raw: unknown, path: string): Scoring {
  const source = record(raw, path);
  return {
    base_points: int(source['base_points'], `${path}.base_points`),
    points_per_turn_saved: int(source['points_per_turn_saved'], `${path}.points_per_turn_saved`),
    par_bonus: int(source['par_bonus'], `${path}.par_bonus`),
    no_damage_bonus: int(source['no_damage_bonus'], `${path}.no_damage_bonus`),
    assist_mult_pct: int(source['assist_mult_pct'], `${path}.assist_mult_pct`),
    rank_cutoffs: parseCutoffs(source['rank_cutoffs'], `${path}.rank_cutoffs`),
  };
}

function parseProgressionTask(raw: unknown, path: string): ProgressionTask {
  const source = record(raw, path);
  return {
    id: str(source['id'], `${path}.id`),
    hero_id: str(source['hero_id'], `${path}.hero_id`),
    name: str(source['name'], `${path}.name`),
    description: str(source['description'], `${path}.description`),
    metric: oneOf(source['metric'], TASK_METRICS, `${path}.metric`),
    game_id: str(source['game_id'], `${path}.game_id`),
    goal: int(source['goal'], `${path}.goal`),
    reward_coins: int(source['reward_coins'], `${path}.reward_coins`),
    reward_points: int(source['reward_points'], `${path}.reward_points`),
  };
}

function parseStoreItem(raw: unknown, path: string): StoreItem {
  const source = record(raw, path);
  return {
    id: str(source['id'], `${path}.id`),
    name: str(source['name'], `${path}.name`),
    description: str(source['description'], `${path}.description`),
    effect: oneOf(source['effect'], STORE_EFFECTS, `${path}.effect`),
    amount: int(source['amount'], `${path}.amount`),
    price: int(source['price'], `${path}.price`),
  };
}

function parseProgression(raw: unknown, path: string): ProgressionRules {
  const source = record(raw, path);
  const rewards = record(source['rewards'], `${path}.rewards`);
  const rounds = record(source['task_rounds'], `${path}.task_rounds`);
  const taskGames = record(source['task_games'], `${path}.task_games`);
  const store = record(source['store'], `${path}.store`);
  return {
    note: str(source['note'], `${path}.note`),
    max_level: int(source['max_level'], `${path}.max_level`),
    starting_coins: int(source['starting_coins'], `${path}.starting_coins`),
    level_up_cost: array(source['level_up_cost'], `${path}.level_up_cost`).map((entry, index) =>
      int(entry, `${path}.level_up_cost[${index}]`),
    ),
    level_up_cost_note: str(source['level_up_cost_note'], `${path}.level_up_cost_note`),
    rewards: {
      coins_per_win: int(rewards['coins_per_win'], `${path}.rewards.coins_per_win`),
      coins_per_1000_score: int(rewards['coins_per_1000_score'], `${path}.rewards.coins_per_1000_score`),
      points_per_win: int(rewards['points_per_win'], `${path}.rewards.points_per_win`),
      points_per_dodge: int(rewards['points_per_dodge'], `${path}.rewards.points_per_dodge`),
      note: str(rewards['note'], `${path}.rewards.note`),
    },
    task_rounds: {
      tasks_per_round: int(rounds['tasks_per_round'], `${path}.task_rounds.tasks_per_round`),
      round_clear_bonus_coins: int(
        rounds['round_clear_bonus_coins'],
        `${path}.task_rounds.round_clear_bonus_coins`,
      ),
      round_clear_bonus_points: int(
        rounds['round_clear_bonus_points'],
        `${path}.task_rounds.round_clear_bonus_points`,
      ),
      note: str(rounds['note'], `${path}.task_rounds.note`),
    },
    task_games: {
      completion_rank: oneOf(
        taskGames['completion_rank'],
        TRIAL_RANKS,
        `${path}.task_games.completion_rank`,
      ),
      note: str(taskGames['note'], `${path}.task_games.note`),
    },
    tasks: array(source['tasks'], `${path}.tasks`).map((task, index) =>
      parseProgressionTask(task, `${path}.tasks[${index}]`),
    ),
    tasks_note: str(source['tasks_note'], `${path}.tasks_note`),
    store: {
      note: str(store['note'], `${path}.store.note`),
      tools: array(store['tools'], `${path}.store.tools`).map((tool, index) =>
        parseStoreItem(tool, `${path}.store.tools[${index}]`),
      ),
      tools_per_fight: int(store['tools_per_fight'], `${path}.store.tools_per_fight`),
      tools_note: str(store['tools_note'], `${path}.store.tools_note`),
      upgrades: array(store['upgrades'], `${path}.store.upgrades`).map((upgrade, index) =>
        parseStoreItem(upgrade, `${path}.store.upgrades[${index}]`),
      ),
      upgrades_note: str(store['upgrades_note'], `${path}.store.upgrades_note`),
    },
  };
}

function parseDifficulty(raw: unknown, path: string): Difficulty {
  const source = record(raw, path);
  const multiplier = source['multiplier'];
  if (typeof multiplier !== 'number' || multiplier <= 0) {
    fail(`${path}.multiplier`, 'a positive number');
  }
  return {
    id: oneOf(source['id'], ['STANDARD', 'HEROIC', 'INCURSION'] as const, `${path}.id`),
    multiplier,
    multiplier_pct: int(source['multiplier_pct'], `${path}.multiplier_pct`),
  };
}

function parseGates(raw: unknown, path: string): Gates {
  const source = record(raw, path);
  const doomstadt = record(source['doomstadt'], `${path}.doomstadt`);
  const transition = record(source['doom_phase_transition'], `${path}.doom_phase_transition`);
  return {
    doomstadt: {
      requires_all_barons_defeated: bool(
        doomstadt['requires_all_barons_defeated'],
        `${path}.doomstadt.requires_all_barons_defeated`,
      ),
      baron_ids: strArray(doomstadt['baron_ids'], `${path}.doomstadt.baron_ids`),
      locked_message: str(doomstadt['locked_message'], `${path}.doomstadt.locked_message`),
    },
    doom_phase_transition: {
      trigger: str(transition['trigger'], `${path}.doom_phase_transition.trigger`),
      transition_ms: int(transition['transition_ms'], `${path}.doom_phase_transition.transition_ms`),
      invulnerable_during_transition: bool(
        transition['invulnerable_during_transition'],
        `${path}.doom_phase_transition.invulnerable_during_transition`,
      ),
    },
  };
}

function parseConstants(raw: unknown, path: string): Constants {
  const source = record(raw, path);
  return {
    crit_mult_pct: int(source['crit_mult_pct'], `${path}.crit_mult_pct`),
    break_mult_pct: int(source['break_mult_pct'], `${path}.break_mult_pct`),
    assist_mult_pct: int(source['assist_mult_pct'], `${path}.assist_mult_pct`),
  };
}

function parseGameInfo(raw: unknown, path: string): GameInfo {
  const source = record(raw, path);
  return {
    title: str(source['title'], `${path}.title`),
    tick_rate_hz: int(source['tick_rate_hz'], `${path}.tick_rate_hz`),
    max_heroes_per_run: int(source['max_heroes_per_run'], `${path}.max_heroes_per_run`),
    energy_max: int(source['energy_max'], `${path}.energy_max`),
    energy_start: int(source['energy_start'], `${path}.energy_start`),
  };
}

function parseFormulas(raw: unknown, path: string): Record<string, string> {
  const source = record(raw, path);
  const formulas: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    formulas[key] = str(value, `${path}.${key}`);
  }
  return formulas;
}

/**
 * Validate an already-parsed contract and return a typed view.
 *
 * @throws {RulesContractError} when any field the engine reads is missing or mistyped.
 */
export function parseRules(raw: unknown): GameRules {
  const source = record(raw, 'rules');

  const rules: GameRules = {
    contract_version: str(source['contract_version'], 'rules.contract_version'),
    game: parseGameInfo(source['game'], 'rules.game'),
    formulas: parseFormulas(source['formulas'], 'rules.formulas'),
    constants: parseConstants(source['constants'], 'rules.constants'),
    combat: parseCombat(source['combat'], 'rules.combat'),
    timing: parseTiming(source['timing'], 'rules.timing'),
    heroes: array(source['heroes'], 'rules.heroes').map((hero, index) =>
      parseHero(hero, `rules.heroes[${index}]`),
    ),
    synergies: array(source['synergies'], 'rules.synergies').map((synergy, index) =>
      parseSynergy(synergy, `rules.synergies[${index}]`),
    ),
    trials: array(source['trials'], 'rules.trials').map((trial, index) =>
      parseTrial(trial, `rules.trials[${index}]`),
    ),
    villains: array(source['villains'], 'rules.villains').map((villain, index) =>
      parseVillain(villain, `rules.villains[${index}]`),
    ),
    relics: array(source['relics'], 'rules.relics').map((relic, index) =>
      parseRelic(relic, `rules.relics[${index}]`),
    ),
    gates: parseGates(source['gates'], 'rules.gates'),
    difficulty: array(source['difficulty'], 'rules.difficulty').map((difficulty, index) =>
      parseDifficulty(difficulty, `rules.difficulty[${index}]`),
    ),
    scoring: parseScoring(source['scoring'], 'rules.scoring'),
    progression: parseProgression(source['progression'], 'rules.progression'),
  };

  assertCrossReferences(rules);
  return rules;
}

/**
 * Validate the relationships the engine assumes between sections.
 *
 * These are the invariants that would otherwise surface as a wrong fight rather than a
 * load failure: a gate naming a baron that does not exist, a Doom move referenced by the
 * collapse countdown, a synergy naming a hero that is not in the roster.
 */
function assertCrossReferences(rules: GameRules): void {
  const heroIds = new Set(rules.heroes.map((hero) => hero.id));
  const baronIds = new Set(rules.villains.filter((v) => v.baron).map((v) => v.id));

  for (const baronId of rules.gates.doomstadt.baron_ids) {
    if (!baronIds.has(baronId)) {
      throw new RulesContractError(`rules.gates.doomstadt.baron_ids: unknown baron ${baronId}`);
    }
  }

  for (const synergy of rules.synergies) {
    for (const heroId of synergy.heroes) {
      if (!heroIds.has(heroId)) {
        throw new RulesContractError(`rules.synergies.${synergy.id}: unknown hero ${heroId}`);
      }
    }
  }

  for (const trial of rules.trials) {
    if (!heroIds.has(trial.hero_id)) {
      throw new RulesContractError(`rules.trials.${trial.id}: unknown hero ${trial.hero_id}`);
    }
  }

  for (const relic of rules.relics) {
    if (!baronIds.has(relic.baron_id)) {
      throw new RulesContractError(`rules.relics.${relic.id}: unknown baron ${relic.baron_id}`);
    }
  }

  const doom = rules.villains.find((villain) => !villain.baron);
  if (doom === undefined) {
    throw new RulesContractError('rules.villains: expected a non-baron boss');
  }
  const finalPhase = doom.phases[doom.phases.length - 1];
  const collapseId = rules.combat.beyonder_collapse.move_id;
  if (finalPhase === undefined || !finalPhase.moves.some((move) => move.id === collapseId)) {
    throw new RulesContractError(
      `rules.combat.beyonder_collapse.move_id: ${collapseId} is not a move on the final phase`,
    );
  }

  const synergyRules = rules.combat.synergy;
  if (rules.combat.team_up.gauge_cost > synergyRules.max) {
    throw new RulesContractError('rules.combat.team_up.gauge_cost must not exceed synergy.max');
  }

  // A window wider than the animation it belongs to is either unwinnable or free, and a
  // client cannot repair that at runtime, so it is rejected at load.
  const ring = rules.timing.combat_ring;
  if (!(ring.perfect_window_ms <= ring.good_window_ms && ring.good_window_ms <= ring.shrink_ms)) {
    throw new RulesContractError('rules.timing.combat_ring: windows must be nested inside shrink_ms');
  }
  const parry = rules.timing.parry;
  if (!(parry.perfect_window_ms <= parry.window_ms && parry.window_ms <= parry.telegraph_ms)) {
    throw new RulesContractError('rules.timing.parry: windows must be nested inside telegraph_ms');
  }

  for (const trial of rules.trials) {
    const arc = trial.arc;
    if (arc === undefined) {
      continue;
    }
    if (arc.overdrive_sweet_spot_deg < arc.sweet_spot_deg) {
      throw new RulesContractError(`rules.trials.${trial.id}.arc: Overdrive must not narrow the sweet spot`);
    }
    if (arc.vent_ms >= arc.duration_ms) {
      throw new RulesContractError(`rules.trials.${trial.id}.arc: vent_ms must be shorter than duration_ms`);
    }
  }

  const partIds = new Set(rules.combat.body_parts.parts.map((part) => part.id));
  if (partIds.size !== rules.combat.body_parts.parts.length) {
    throw new RulesContractError('rules.combat.body_parts: part ids must be unique');
  }
  // Two parts sharing a region would make a click on that region ambiguous.
  const regions = new Set(rules.combat.body_parts.parts.map((part) => part.region));
  if (regions.size !== rules.combat.body_parts.parts.length) {
    throw new RulesContractError('rules.combat.body_parts: part regions must be unique');
  }
  const defaultPart = rules.combat.body_parts.parts.find(
    (part) => part.id === rules.combat.body_parts.default_id,
  );
  if (defaultPart === undefined) {
    throw new RulesContractError(
      `rules.combat.body_parts.default_id: ${rules.combat.body_parts.default_id} is not a listed part`,
    );
  }
  // An unaimed action resolves as the default part, so anything but a neutral default
  // would silently re-price every replay recorded before aiming existed.
  if (defaultPart.damage_pct !== 100 || defaultPart.extra_break_pips !== 0) {
    throw new RulesContractError(
      'rules.combat.body_parts.default_id must name a neutral part (damage_pct 100, extra_break_pips 0)',
    );
  }

  const progression = rules.progression;
  if (progression.max_level < 1) {
    throw new RulesContractError('rules.progression.max_level must be at least 1');
  }
  if (progression.level_up_cost.length !== progression.max_level - 1) {
    throw new RulesContractError(
      `rules.progression.level_up_cost must hold max_level - 1 entries, got ${String(progression.level_up_cost.length)} for max_level ${String(progression.max_level)}`,
    );
  }
  // A level buys a tier, so the top level has to be the top tier or a maxed hero would
  // fight at a tier the contract does not define.
  const topTier = rules.heroes[0]?.tiers.reduce((best, entry) => Math.max(best, entry.tier), 0) ?? 0;
  if (progression.max_level - 1 !== topTier) {
    throw new RulesContractError(
      `rules.progression.max_level must be one above the top tier (${String(topTier)}), got ${String(progression.max_level)}`,
    );
  }
  const taskIds = new Set<string>();
  for (const task of progression.tasks) {
    if (taskIds.has(task.id)) {
      throw new RulesContractError(`rules.progression.tasks: duplicate task id ${task.id}`);
    }
    taskIds.add(task.id);
    if (!heroIds.has(task.hero_id)) {
      throw new RulesContractError(`rules.progression.tasks.${task.id}: unknown hero ${task.hero_id}`);
    }
    if (task.goal < 1) {
      throw new RulesContractError(`rules.progression.tasks.${task.id}: goal must be positive`);
    }
  }

  const realtime = rules.combat.realtime;
  if (realtime.turn_ticks <= 0) {
    throw new RulesContractError('rules.combat.realtime.turn_ticks must be positive');
  }
  if (realtime.hero.jump_ticks <= 0) {
    throw new RulesContractError('rules.combat.realtime.hero.jump_ticks must be positive');
  }
  // Every entry side needs a zone inside the stage, or a hero would stand off-screen.
  for (const side of realtime.entry.sides) {
    const x = realtime.entry.hero_x[side];
    if (x <= 0 || x >= realtime.hero.arena_width) {
      throw new RulesContractError(
        `rules.combat.realtime.entry.hero_x.${side} must sit inside the arena`,
      );
    }
    if (!rules.combat.body_parts.parts.some((part) => part.id === realtime.entry.entry_attack_part[side])) {
      throw new RulesContractError(
        `rules.combat.realtime.entry.entry_attack_part.${side} is not a body part`,
      );
    }
  }
  // A posture that avoids nothing, or a kind that never appears, would make the duel
  // unwinnable or trivially safe, so both lists must name real pattern kinds.
  const patternKinds = new Set(realtime.patterns.map((pattern) => pattern.kind));
  for (const kind of [...realtime.postures.jump_avoids, ...realtime.postures.crouch_avoids]) {
    if (!patternKinds.has(kind)) {
      throw new RulesContractError(
        `rules.combat.realtime.postures names ${kind}, which no pattern uses`,
      );
    }
  }
  if (realtime.patterns.length === 0) {
    throw new RulesContractError('rules.combat.realtime.patterns must not be empty');
  }
  const patternIds = new Set(realtime.patterns.map((pattern) => pattern.id));
  if (patternIds.size !== realtime.patterns.length) {
    throw new RulesContractError('rules.combat.realtime.patterns: ids must be unique');
  }
  for (const pattern of realtime.patterns) {
    const where = `rules.combat.realtime.patterns.${pattern.id}`;
    if (pattern.telegraph_ticks <= 0) {
      throw new RulesContractError(`${where}: telegraph_ticks must be positive`);
    }
    if (pattern.kind === 'beam' && (pattern.half_width ?? 0) <= 0) {
      throw new RulesContractError(`${where}: a beam needs a positive half_width`);
    }
    if (pattern.kind !== 'beam' && (pattern.radius ?? 0) <= 0) {
      throw new RulesContractError(`${where}: a ${pattern.kind} needs a positive radius`);
    }
    if (pattern.kind === 'volley' && (pattern.travel_ticks ?? 0) <= 0) {
      throw new RulesContractError(`${where}: a volley needs positive travel_ticks`);
    }
  }
}

/** Find a hero by id, or undefined. */
export function findHero(rules: GameRules, heroId: string): Hero | undefined {
  return rules.heroes.find((hero) => hero.id === heroId);
}

/** Find a villain by id, or undefined. */
export function findVillain(rules: GameRules, villainId: string): Villain | undefined {
  return rules.villains.find((villain) => villain.id === villainId);
}

/** Stats for a hero at a given tier (0-3). Throws when the tier is absent. */
export function heroStatsAt(hero: Hero, tier: number): TierStats {
  const stats = hero.tiers.find((entry) => entry.tier === tier);
  if (stats === undefined) {
    throw new RulesContractError(`${hero.id}: no stats for tier ${tier}`);
  }
  return stats;
}

/** The body part an aimed attack names, or the neutral default when it names none. */
export function findBodyPart(rules: GameRules, partId?: string): BodyPart {
  const { parts, default_id: defaultId } = rules.combat.body_parts;
  const wanted = partId ?? defaultId;
  const part = parts.find((entry) => entry.id === wanted);
  if (part === undefined) {
    throw new RulesContractError(`rules.combat.body_parts: unknown part ${wanted}`);
  }
  return part;
}

/** The body part whose region covers a click, or undefined when no part does. */
export function findBodyPartByRegion(rules: GameRules, region: string): BodyPart | undefined {
  return rules.combat.body_parts.parts.find((part) => part.region === region);
}

/** All synergies whose participating heroes are present in `heroIds`. */
export function availableSynergies(rules: GameRules, heroIds: readonly string[]): Synergy[] {
  const present = new Set(heroIds);
  return rules.synergies.filter((synergy) => synergy.heroes.every((id) => present.has(id)));
}

/**
 * The barons still standing between the player and Doomstadt.
 *
 * Doomstadt is gated on every baron in `gates.doomstadt.baron_ids`, not on a count, so a
 * contract that names four barons can never be opened by defeating three of them.
 */
export function missingBarons(rules: GameRules, defeatedBaronIds: readonly string[]): string[] {
  const defeated = new Set(defeatedBaronIds);
  return rules.gates.doomstadt.baron_ids.filter((baronId) => !defeated.has(baronId));
}

/** Whether Doomstadt may be entered with the given defeated barons. */
export function isDoomstadtUnlocked(rules: GameRules, defeatedBaronIds: readonly string[]): boolean {
  if (!rules.gates.doomstadt.requires_all_barons_defeated) {
    return true;
  }
  return missingBarons(rules, defeatedBaronIds).length === 0;
}

/**
 * The contract, imported as JSON and validated once at module load.
 *
 * A bad contract fails here, at import, rather than mid-fight.
 */
export const rules: GameRules = parseRules(contractJson);

/** The Arc Calibration mini-game tuning, or undefined when the contract does not ship it. */
export function arcCalibrationTuning(rules: GameRules): ArcCalibration | undefined {
  return rules.trials.find((trial) => trial.arc !== undefined)?.arc;
}
