/**
 * The duel presenter: one hero in a fixed entry zone, one villain on its own clock, over
 * the fixed-tick engine.
 *
 * The engine decides everything. This module decides *when* a decision is offered and *how*
 * it looks:
 *
 * - The simulation advances in whole ticks of `game.tick_rate_hz`. A frame's real elapsed
 *   time is accumulated and consumed in whole ticks, so the same inputs always produce the
 *   same fight regardless of frame rate.
 * - Every decision is queued against the tick it will be applied on and recorded in the
 *   replay, so the server re-derives the same fight from the same ticks.
 * - A refused decision is never queued, so it never reaches the engine and never reaches the
 *   replay. Availability is read from the engine's own `can*` queries.
 * - Presentation — projectile travel, impacts, floating numbers, poses — is driven purely by
 *   the events a tick emitted. None of it feeds back into the fight.
 */

import type { RtAction, RtEvent, RtHeroSetup, RtState } from '../engine/realtimeEngine';
import {
  canCast,
  canCrouch,
  canJump,
  canUseTool,
  createRtFight,
  rtAbilityFor,
  rtAbilityPower,
  rtToolFor,
  rtTurnsTaken,
  scoreRtFight,
  stepRt,
} from '../engine/realtimeEngine';
import type { RtReplay } from '../engine/rtReplay';
import {
  appendRtAction,
  createRtReplay,
  encodeRtReplay,
  finishRtReplay,
  rtSetupFromState,
} from '../engine/rtReplay';
import type { AbilitySlot, EntrySide, GameRules, Rank, StoreItem } from '../engine/rules';
import { ABILITY_SLOTS, findBodyPart } from '../engine/rules';
import type { SoundEngine, SoundName } from '../audio/soundEngine';
import type { OnomatopoeiaWord, RigAction, RigPose } from './vfx/vectorRigs';
import { RIG_PALETTE, VfxDirector } from './vfx/vectorRigs';
import type { RtVisual } from './rtStage';
import {
  arenaToStage,
  heroEnergyColour,
  heroMuzzle,
  heroPlacement,
  partPoint,
  villainPlacement,
} from './rtStage';

/** What a duel needs before it can start. */
export interface RtSetup {
  readonly villainId: string;
  readonly difficultyId: string;
  /** Exactly one hero fights. */
  readonly heroId: string;
  readonly heroTier: number;
  /** Which side of the villain the hero enters from. */
  readonly side: EntrySide;
  /** Consumable tools carried into the fight. */
  readonly tools: readonly string[];
  /** Permanent upgrades the hero owns. */
  readonly upgrades: readonly string[];
  /** Authorized level of each attack slot. Omitted slots default to level one. */
  readonly attackLevels?: Readonly<Partial<Record<AbilitySlot, number>>>;
  readonly seed: number;
}

export interface RtSkillButton {
  readonly slot: AbilitySlot;
  readonly name: string;
  readonly archetype: string;
  readonly power_pct: number;
  readonly energy_cost: number;
  readonly energy_gain: number;
  readonly break_pips: number;
  readonly level: number;
  readonly charges: number;
  readonly max_charges: number;
  /** Ticks remaining on a whole-magazine reload. */
  readonly reload_ticks: number;
  readonly reload_total: number;
  readonly waiting_reason: string | null;
  readonly selected: boolean;
  readonly enabled: boolean;
}

/** A tool the hero carried in and can still spend. */
export interface RtToolButton {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
}

export interface RtAimPart {
  readonly id: string;
  readonly name: string;
  readonly damage_pct: number;
  readonly extra_break_pips: number;
  readonly selected: boolean;
}

export interface RtResult {
  readonly status: 'won' | 'lost';
  readonly score: number;
  readonly assistScore: number;
  readonly rank: Rank;
  readonly turns: number;
  readonly durationMs: number;
  readonly replay: string;
  readonly dodges: number;
  readonly jumps: number;
  readonly crouches: number;
  /** Abilities the hero fired during the fight, counted from the accepted replay actions. */
  readonly casts: number;
  /** Whether the hero won without taking any damage. */
  readonly perfect: boolean;
  /** Whether the contract's entry strike landed. */
  readonly entryAttack: boolean;
}

/** The immutable snapshot the screen renders. */
export interface RtView {
  readonly state: RtState;
  readonly buttons: readonly RtSkillButton[];
  readonly tools: readonly RtToolButton[];
  readonly parts: readonly RtAimPart[];
  readonly banner: string | null;
  /** What the villain is winding up, in the words the player should act on. */
  readonly incoming: {
    readonly kind: string;
    readonly posture: 'jump' | 'crouch' | 'none';
    readonly ticksLeft: number;
    readonly totalTicks: number;
  } | null;
  readonly aimedPartId: string | null;
  /** Consecutive hits the hero has landed without being hit. */
  readonly combo: number;
  readonly bestCombo: number;
  readonly visuals: readonly RtVisual[];
  readonly heroPose: RigPose;
  readonly villainPose: RigPose;
  readonly time: number;
  readonly status: 'ongoing' | 'won' | 'lost';
}

export interface RtCombatOptions {
  readonly rules: GameRules;
  readonly setup: RtSetup;
  readonly sound?: SoundEngine;
  /**
   * A recorded replay to play back instead of a live fight. The presenter then takes every
   * action from the replay at its recorded tick and accepts no input, so the same engine
   * code re-derives the fight the player actually fought.
   */
  readonly replay?: RtReplay;
}

interface LiveVisual {
  readonly visual: RtVisual;
  readonly startedTick: number;
}

/** How long a cast pressed during a lock stays armed, in ticks. */
const CAST_BUFFER_TICKS = 24;

/** Comic and audio treatment for every contract attack. */
const ATTACK_TREATMENTS: Readonly<
  Record<string, { readonly word: OnomatopoeiaWord; readonly sound: SoundName; readonly pitch: number }>
> = {
  repulsor_burst: { word: 'ZAP-POW!', sound: 'repulsor', pitch: 0 },
  unibeam: { word: 'BZZZAM!', sound: 'repulsor', pitch: -5 },
  charged_repulsor: { word: 'KRA-KOOM!', sound: 'explosion', pitch: 4 },
  shield_bash: { word: 'CLANG!', sound: 'impact', pitch: 2 },
  vibranium_ricochet: { word: 'RIK-RIK-RIK!', sound: 'perfect', pitch: 5 },
  aegis_counter: { word: 'KA-CHUNK!', sound: 'impact', pitch: -3 },
  stormbreaker_cleave: { word: 'KRA-KOOM!', sound: 'explosion', pitch: -2 },
  thunder_caller: { word: 'KRAK-AK-AK!', sound: 'explosion', pitch: 7 },
  bifrost_forge_surge: { word: 'BIFROST-BOOM!', sound: 'explosion', pitch: 12 },
  bolt_of_balthakk: { word: 'FZZT!', sound: 'repulsor', pitch: 9 },
  astral_portals: { word: 'WHORL!', sound: 'good', pitch: -7 },
  eye_of_agamotto: { word: 'TICK-TOCK!', sound: 'perfect', pitch: -12 },
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export class RtCombat {
  readonly rules: GameRules;
  readonly setup: RtSetup;
  readonly vfx: VfxDirector;

  private readonly sound: SoundEngine | null;
  private readonly heroSetup: readonly RtHeroSetup[];
  private readonly playback: boolean;
  private readonly playbackActions: ReadonlyMap<number, readonly RtAction[]>;
  private readonly tickMs: number;
  private state: RtState;
  private replay: RtReplay;
  private pending: RtAction[] = [];
  private ticks = 0;
  private casts = 0;
  private carryMs = 0;
  private visuals: LiveVisual[] = [];
  private aimedPartId: string | null = null;
  private selectedSlot: AbilitySlot = 'basic';
  private banner: string | null;
  private heroAction: RigAction = 'idle';
  private heroActionTicks = 0;
  private villainAction: RigAction = 'idle';
  private villainActionTicks = 0;
  private heroFlash = 0;
  private villainFlash = 0;
  private transitionTicks = 0;
  private combo = 0;
  private bestCombo = 0;
  private bufferedCast: { readonly slot: AbilitySlot; readonly expiresTick: number } | null = null;
  /** The attack that most recently landed, so its damage popup keeps its treatment. */
  private landedAbilityId: string | null = null;
  private result: RtResult | null = null;
  private readonly listeners = new Set<(view: RtView) => void>();

  constructor(options: RtCombatOptions) {
    this.rules = options.rules;
    this.setup = options.setup;
    this.sound = options.sound ?? null;
    this.vfx = new VfxDirector(options.rules.timing.feedback);

    const replay = options.replay;
    this.playback = replay !== undefined;
    if (replay !== undefined) {
      this.heroSetup = replay.setup.heroes;
      this.replay = replay;
      this.playbackActions = RtCombat.indexActions(replay);
      this.state = createRtFight(
        options.rules,
        replay.setup.villain_id,
        replay.setup.heroes,
        replay.setup.difficulty_id,
        replay.setup.seed,
      );
    } else {
      this.heroSetup = [
        {
          hero_id: options.setup.heroId,
          tier: options.setup.heroTier,
          side: options.setup.side,
          tools: [...options.setup.tools],
          upgrades: [...options.setup.upgrades],
          ...(options.setup.attackLevels === undefined
            ? {}
            : { attack_levels: { ...options.setup.attackLevels } }),
        },
      ];
      this.playbackActions = new Map();
      this.state = createRtFight(
        options.rules,
        options.setup.villainId,
        this.heroSetup,
        options.setup.difficultyId,
        options.setup.seed,
      );
      this.replay = createRtReplay(rtSetupFromState(options.rules, this.state, this.heroSetup));
    }
    this.tickMs = 1000 / options.rules.game.tick_rate_hz;
    this.banner = `Entering from the ${this.state.hero.side}`;
  }

  /** Group a replay's actions by the tick they were taken on. */
  private static indexActions(replay: RtReplay): ReadonlyMap<number, readonly RtAction[]> {
    const byTick = new Map<number, RtAction[]>();
    for (const recorded of replay.actions) {
      const bucket = byTick.get(recorded.tick);
      if (bucket === undefined) {
        byTick.set(recorded.tick, [recorded.action]);
      } else {
        bucket.push(recorded.action);
      }
    }
    return byTick;
  }

  // --- Subscription --------------------------------------------------------

  subscribe(listener: (view: RtView) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const view = this.view();
    for (const listener of this.listeners) {
      listener(view);
    }
  }

  // --- Timing --------------------------------------------------------------

  /** Milliseconds in one simulation tick. */
  get stepMs(): number {
    return this.tickMs;
  }

  /** Ticks since the fight began. */
  get tick(): number {
    return this.ticks;
  }

  private ticksOf(ms: number): number {
    return Math.max(1, Math.round(ms / this.tickMs));
  }

  // --- Player input --------------------------------------------------------

  /** Jump. Being airborne is what avoids a slam or a volley. */
  jump(): boolean {
    if (this.playback || this.result !== null || !canJump(this.state)) {
      return false;
    }
    this.pending.push({ kind: 'jump' });
    this.sound?.play('ui', { pitch: 9 });
    return true;
  }

  /** Hold or release a crouch. Crouching is what goes under a beam. */
  crouch(active: boolean): boolean {
    if (this.playback || this.result !== null || !canCrouch(this.state, active)) {
      return false;
    }
    this.pending.push({ kind: 'crouch', active });
    return true;
  }

  /** Aim the next ability at a villain body part, or clear the aim with null. */
  aim(partId: string | null): boolean {
    if (this.playback || this.result !== null) {
      return false;
    }
    if (partId !== null) {
      try {
        findBodyPart(this.rules, partId);
      } catch {
        return false;
      }
    }
    this.aimedPartId = partId;
    this.emit();
    return true;
  }

  /** Choose which attack Enter will fire. Selection never queues an engine action. */
  select(slot: AbilitySlot): boolean {
    if (this.playback || this.result !== null) {
      return false;
    }
    this.selectedSlot = slot;
    this.emit();
    return true;
  }

  /** The attack currently selected in the bottom bar. */
  get selected(): AbilitySlot {
    return this.selectedSlot;
  }

  /** Fire the hero's ability in a slot. */
  cast(slot: AbilitySlot): boolean {
    if (this.playback || this.result !== null || this.state.status !== 'ongoing') {
      return false;
    }
    if (!canCast(this.state, slot)) {
      // A press that lands during a lock is remembered briefly, so the hero fires the
      // instant the lock opens instead of dropping the player's input.
      this.bufferedCast = { slot, expiresTick: this.ticks + CAST_BUFFER_TICKS };
      this.sound?.play('ui', { pitch: 2, intensity: 0.5 });
      return true;
    }
    this.queueCast(slot);
    return true;
  }

  private queueCast(slot: AbilitySlot): void {
    this.pending.push(
      this.aimedPartId === null
        ? { kind: 'cast', slot }
        : { kind: 'cast', slot, part: this.aimedPartId },
    );
  }

  /** Spend one of the tools the hero carried in. */
  useTool(toolId: string): boolean {
    if (this.playback || this.result !== null || !canUseTool(this.state, toolId)) {
      return false;
    }
    this.pending.push({ kind: 'tool', tool_id: toolId });
    this.sound?.play('perfect', { intensity: 0.6 });
    return true;
  }

  // --- Clock ---------------------------------------------------------------

  /**
   * Advance by real elapsed milliseconds.
   *
   * Time is consumed in whole fixed ticks and the remainder is carried, so a slow frame
   * does not change the fight and a fast one does not skip a tick.
   */
  update(dtMs: number): void {
    if (dtMs <= 0) {
      return;
    }
    this.vfx.update(dtMs);
    this.carryMs += dtMs;
    let stepped = false;
    while (this.carryMs >= this.tickMs - 1e-6) {
      this.carryMs = Math.max(0, this.carryMs - this.tickMs);
      this.step();
      stepped = true;
    }
    if (stepped) {
      this.emit();
    }
  }

  /** One fixed simulation tick. */
  private step(): void {
    if (this.result !== null) {
      return;
    }

    const tick = this.state.tick;
    const buffered = this.bufferedCast;
    if (buffered !== null) {
      this.bufferedCast = null;
      if (tick <= buffered.expiresTick && canCast(this.state, buffered.slot)) {
        this.queueCast(buffered.slot);
      }
    }
    let actions: readonly RtAction[];
    if (this.playback) {
      actions = this.playbackActions.get(tick) ?? [];
    } else {
      const queued = this.pending;
      this.pending = [];
      actions = queued;
      for (const action of queued) {
        this.replay = appendRtAction(this.replay, tick, action);
      }
    }
    for (const action of actions) {
      if (action.kind === 'cast') {
        this.casts += 1;
      }
    }

    const result = stepRt(this.state, actions);
    this.state = result.state;
    this.ticks += 1;
    this.heroActionTicks += 1;
    this.villainActionTicks += 1;
    if (this.heroActionTicks * this.tickMs >= this.rules.timing.stage.hero_strike_ms) {
      this.heroAction = 'idle';
    }
    if (this.villainActionTicks * this.tickMs >= this.rules.timing.stage.villain_strike_ms) {
      this.villainAction = 'idle';
    }
    this.heroFlash = Math.max(0, this.heroFlash - this.tickMs / 260);
    this.villainFlash = Math.max(0, this.villainFlash - this.tickMs / 260);

    this.present(result.events);
    this.queuePhaseCompletion();

    if (this.state.status !== 'ongoing') {
      this.finish();
    }
  }

  /**
   * A Doom phase transition is a pause the engine waits out: it holds the villain
   * invulnerable until a `phase_complete` action arrives, so the presenter sends one once
   * the contract's transition has been staged.
   */
  private queuePhaseCompletion(): void {
    if (this.playback) {
      return;
    }
    if (!this.state.pending_phase_transition) {
      this.transitionTicks = 0;
      return;
    }
    this.transitionTicks += 1;
    const needed = this.ticksOf(this.rules.gates.doom_phase_transition.transition_ms);
    if (this.transitionTicks >= needed) {
      this.pending.push({ kind: 'phase_complete' });
      this.transitionTicks = 0;
    }
  }

  private finish(): void {
    if (this.result !== null) {
      return;
    }
    const won = this.state.status === 'won';
    const scored = won ? scoreRtFight(this.state) : { score: 0, assist_score: 0, rank: 'C' as Rank };
    if (!this.playback) {
      this.replay = finishRtReplay(this.replay, this.state.tick);
    }
    this.result = {
      status: won ? 'won' : 'lost',
      score: scored.score,
      assistScore: scored.assist_score,
      rank: scored.rank,
      turns: rtTurnsTaken(this.state),
      durationMs: Math.round(this.ticks * this.tickMs),
      replay: encodeRtReplay(this.replay),
      dodges: this.state.dodges,
      jumps: this.state.jumps,
      crouches: this.state.crouches,
      casts: this.casts,
      perfect: won && !this.state.damage_taken,
      entryAttack: !this.state.entry_attack_pending,
    };
    this.banner = won ? 'VICTORY' : 'DEFEATED';
    this.heroAction = won ? 'charge' : 'ko';
    this.villainAction = won ? 'ko' : 'charge';
    this.heroActionTicks = 0;
    this.villainActionTicks = 0;
    if (won) {
      this.sound?.play('explosion', { intensity: 1 });
      this.vfx.shake(1.5);
    }
    this.emit();
  }

  /** The finished run, or null while the fight is still going. */
  getResult(): RtResult | null {
    return this.result;
  }

  /** The engine state behind the presentation. Read-only by convention. */
  get fight(): RtState {
    return this.state;
  }

  // --- Presentation --------------------------------------------------------

  private pushVisual(visual: RtVisual): void {
    this.visuals = [...this.visuals, { visual, startedTick: this.ticks }];
  }

  private present(events: readonly RtEvent[]): void {
    for (const event of events) {
      switch (event.type) {
        case 'cast': {
          const hero = this.state.hero;
          const slot = this.slotOfAbility(event.ability_id);
          const ability = rtAbilityFor(hero, slot, this.rules);
          const treatment = ATTACK_TREATMENTS[ability.id];
          const level = hero.attack_levels[slot];
          this.landedAbilityId = ability.id;
          this.sound?.play(treatment?.sound ?? 'repulsor', {
            intensity: Math.min(1, 0.65 + level * 0.07),
            pitch: (treatment?.pitch ?? 0) + level - 1,
          });
          this.pushVisual({
            kind: 'hero_shot',
            from: heroMuzzle(this.state),
            to: partPoint(this.state, this.villainPose(), event.part_id),
            elapsed: 0,
            total: ability.travel_ticks,
            colour: heroEnergyColour(hero.hero_id),
            archetype: event.archetype,
            heroId: hero.hero_id,
            abilityId: ability.id,
            level,
          });
          this.heroAction = 'strike';
          this.heroActionTicks = 0;
          this.banner = ability.name;
          break;
        }
        case 'entry_attack_landed': {
          this.heroAction = 'strike';
          this.heroActionTicks = 0;
          this.banner = `Entry strike — ${event.side} side`;
          break;
        }
        case 'tool_used': {
          this.heroAction = 'charge';
          this.heroActionTicks = 0;
          this.banner = rtToolFor(this.state, event.tool_id)?.name ?? 'Tool';
          break;
        }
        case 'ability_landed': {
          const hero = this.state.hero;
          const target = villainPlacement(this.state);
          const slot = this.slotOfAbility(event.ability_id);
          this.pushVisual({
            kind: 'impact',
            from: { x: target.x, y: target.y - 160 },
            to: { x: target.x, y: target.y - 160 },
            elapsed: 0,
            total: 18,
            colour: heroEnergyColour(hero.hero_id),
            heroId: hero.hero_id,
            abilityId: event.ability_id,
            level: hero.attack_levels[slot],
          });
          break;
        }
        case 'damage_dealt': {
          this.presentDamage(event);
          break;
        }
        case 'telegraph_started': {
          this.villainAction = 'charge';
          this.villainActionTicks = 0;
          this.banner = this.incomingWord(event.kind);
          break;
        }
        case 'villain_projectile_launched': {
          const telegraph = this.state.telegraph;
          if (telegraph !== null) {
            this.pushVisual({
              kind: 'villain_shot',
              from: villainPlacement(this.state),
              to: arenaToStage(telegraph.x, telegraph.y),
              elapsed: 0,
              total: event.ticks,
              colour: RIG_PALETTE.ultronCrimson,
            });
          }
          break;
        }
        case 'attack_landed': {
          this.villainAction = 'strike';
          this.villainActionTicks = 0;
          this.sound?.play('impact', { intensity: 0.9 });
          const target = arenaToStage(event.x, event.y);
          this.pushVisual({
            kind: event.kind === 'beam' ? 'slash' : 'impact',
            from: villainPlacement(this.state),
            to: heroPlacement(this.state),
            elapsed: 0,
            total: 20,
            colour: RIG_PALETTE.ultronCrimson,
          });
          if (event.kind !== 'beam') {
            this.pushVisual({
              kind: 'impact',
              from: target,
              to: target,
              elapsed: 0,
              total: 20,
              colour: RIG_PALETTE.ultronCrimson,
            });
          }
          this.vfx.shake(1.1);
          break;
        }
        case 'dodged': {
          const placement = heroPlacement(this.state);
          this.vfx.word(placement.x, placement.y - 240, 'CLANG!');
          this.vfx.hitstop(false);
          this.vfx.shake(0.45);
          this.sound?.play('perfect', { intensity: 0.7, pitch: Math.min(12, this.combo) });
          this.banner = event.reason === 'jump' ? 'JUMPED IT' : 'DUCKED IT';
          break;
        }
        case 'armor_broken': {
          const placement = villainPlacement(this.state);
          const clearSide = this.state.hero.x <= placement.x ? -1 : 1;
          this.vfx.word(placement.x + clearSide * 190, placement.y - 40, 'CRAAACK!');
          this.vfx.shake(1.6);
          this.banner = 'ARMOR BROKEN — IT STILL ATTACKS';
          break;
        }
        case 'overload_started': {
          this.banner = `${this.state.villain.name} OVERLOADS`;
          break;
        }
        case 'phase_transition_started': {
          this.banner = `${this.state.villain.name} reforms`;
          break;
        }
        case 'healed': {
          const placement = heroPlacement(this.state);
          this.vfx.damage(placement.x, placement.y - 180, event.amount, { heal: true });
          break;
        }
        case 'jump_started': {
          this.heroAction = 'jump';
          this.heroActionTicks = 0;
          break;
        }
        default:
          break;
      }
    }
  }

  /** The posture the contract names for an attack kind, in the words the screen shows. */
  private incomingWord(kind: string): string {
    const postures = this.rules.combat.realtime.postures;
    if (postures.jump_avoids.includes(kind as never)) {
      return 'JUMP!';
    }
    if (postures.crouch_avoids.includes(kind as never)) {
      return 'CROUCH!';
    }
    return 'INCOMING!';
  }

  private presentDamage(event: Extract<RtEvent, { readonly type: 'damage_dealt' }>): void {
    const toVillain = event.target_id === this.state.villain.id;
    const point = toVillain
      ? event.body_part === undefined
        ? villainPlacement(this.state)
        : partPoint(this.state, this.villainPose(), event.body_part)
      : heroPlacement(this.state);
    const y = point.y - 20;

    if (event.amount > 0) {
      if (toVillain) {
        this.combo += 1;
        this.bestCombo = Math.max(this.bestCombo, this.combo);
        this.sound?.play('impact', { intensity: 0.75, pitch: Math.min(12, this.combo - 1) });
      } else {
        this.combo = 0;
      }
      this.vfx.damage(point.x, y, event.amount, { crit: event.crit });
      this.vfx.hitstop(event.crit);
      this.vfx.shake(event.crit ? 1.4 : 0.8);
      const treatment =
        toVillain && this.landedAbilityId !== null
          ? ATTACK_TREATMENTS[this.landedAbilityId]
          : undefined;
      const word: OnomatopoeiaWord = event.crit ? 'CRAAACK!' : (treatment?.word ?? 'ZAP-POW!');
      // Keep impact text beside the target instead of stacking it over the villain's face.
      const clearSide = toVillain ? (this.state.hero.x <= point.x ? -1 : 1) : 1;
      this.vfx.word(point.x + clearSide * 190, y - 50, word);
      if (toVillain) {
        this.villainFlash = 1;
        this.villainAction = 'hit';
        this.villainActionTicks = 0;
      } else {
        this.heroFlash = 1;
        this.heroAction = 'hit';
        this.heroActionTicks = 0;
      }
    }
    if (event.blocked_by_shield > 0) {
      this.vfx.damage(point.x, y - 40, event.blocked_by_shield, { blocked: true });
    }
  }

  /** The slot an ability id came from, for the banner. Falls back to the basic slot. */
  private slotOfAbility(abilityId: string): AbilitySlot {
    const hero = this.state.hero;
    for (const slot of ABILITY_SLOTS) {
      if (rtAbilityFor(hero, slot, this.rules).id === abilityId) {
        return slot;
      }
    }
    return 'basic';
  }

  // --- Views ---------------------------------------------------------------

  private heroPose(): RigPose {
    const hero = this.state.hero;
    const jumping = hero.jump_ticks > 0;
    const jumpTicks = this.rules.combat.realtime.hero.jump_ticks;
    return {
      action: hero.hp <= 0 ? 'ko' : jumping ? 'jump' : hero.crouching ? 'crouch' : this.heroAction,
      progress: jumping
        ? clamp01(1 - hero.jump_ticks / jumpTicks)
        : clamp01((this.heroActionTicks * this.tickMs) / this.rules.timing.stage.hero_strike_ms),
      time: (this.ticks * this.tickMs) / 1000,
      tier: hero.tier,
      flash: this.heroFlash,
    };
  }

  private villainPose(): RigPose {
    return {
      action: this.villainAction,
      progress: clamp01(
        (this.villainActionTicks * this.tickMs) / this.rules.timing.stage.villain_strike_ms,
      ),
      time: (this.ticks * this.tickMs) / 1000 + 0.7,
      tier: 3,
      flash: this.villainFlash,
    };
  }

  /** The visuals still on screen, with their age in ticks. Expired ones are dropped. */
  private liveVisuals(): RtVisual[] {
    const live = this.visuals
      .map((entry) => ({ ...entry.visual, elapsed: this.ticks - entry.startedTick }))
      .filter((visual) => visual.elapsed < visual.total);
    if (live.length !== this.visuals.length) {
      this.visuals = live.map((visual) => ({ visual, startedTick: this.ticks - visual.elapsed }));
    }
    return live;
  }

  /** What the villain is winding up right now, and the posture that avoids it. */
  private incoming(): RtView['incoming'] {
    const telegraph = this.state.telegraph;
    if (telegraph === null) {
      return null;
    }
    const timing = {
      kind: telegraph.kind,
      ticksLeft: telegraph.ticks_left,
      totalTicks: telegraph.total_ticks,
    };
    if (telegraph.unblockable) {
      return { ...timing, posture: 'none' };
    }
    const postures = this.rules.combat.realtime.postures;
    if (postures.jump_avoids.includes(telegraph.kind)) {
      return { ...timing, posture: 'jump' };
    }
    if (postures.crouch_avoids.includes(telegraph.kind)) {
      return { ...timing, posture: 'crouch' };
    }
    return { ...timing, posture: 'none' };
  }

  /** Why Enter cannot fire this slot now, in the words the attack card should show. */
  private waitingReason(slot: AbilitySlot): string | null {
    const hero = this.state.hero;
    const ability = rtAbilityFor(hero, slot, this.rules);
    if (this.state.status !== 'ongoing') {
      return 'Fight over';
    }
    if (hero.cooldowns[slot] > 0) {
      return `Reloading · ${String(hero.cooldowns[slot])} ticks`;
    }
    if (hero.charges[slot] <= 0) {
      return 'Empty';
    }
    if (hero.cast_lock > 0) {
      return `Cast lock · ${String(hero.cast_lock)} ticks`;
    }
    if (hero.energy < ability.energy_cost) {
      return `Needs ${String(ability.energy_cost)} energy`;
    }
    return null;
  }

  /** The immutable snapshot the UI renders. */
  view(): RtView {
    const hero = this.state.hero;
    const buttons: RtSkillButton[] = ABILITY_SLOTS.map((slot) => {
      const ability = rtAbilityFor(hero, slot, this.rules);
      return {
        slot,
        name: ability.name,
        archetype: ability.archetype,
        power_pct: rtAbilityPower(hero, ability, slot),
        energy_cost: ability.energy_cost,
        energy_gain: ability.energy_gain,
        break_pips: ability.break_pips,
        level: hero.attack_levels[slot],
        charges: hero.charges[slot],
        max_charges: ability.charges,
        reload_ticks: hero.cooldowns[slot],
        reload_total: ability.reload_ticks,
        waiting_reason: this.waitingReason(slot),
        selected: slot === this.selectedSlot,
        enabled: canCast(this.state, slot),
      };
    });

    // A spent tool is gone from the hero's carried list, so the screen only ever offers
    // what is still in hand.
    const tools: RtToolButton[] = this.state.hero.tools
      .map((toolId) => this.rules.progression.store.tools.find((tool) => tool.id === toolId))
      .filter((tool): tool is StoreItem => tool !== undefined)
      .map((tool) => ({
        id: tool.id,
        name: tool.name,
        description: tool.description,
        enabled: canUseTool(this.state, tool.id),
      }));

    return {
      state: this.state,
      buttons,
      tools,
      parts: this.rules.combat.body_parts.parts.map((part) => ({
        id: part.id,
        name: part.name,
        damage_pct: part.damage_pct,
        extra_break_pips: part.extra_break_pips,
        selected: part.id === this.aimedPartId,
      })),
      banner: this.banner,
      incoming: this.incoming(),
      aimedPartId: this.aimedPartId,
      combo: this.combo,
      bestCombo: this.bestCombo,
      visuals: this.liveVisuals(),
      heroPose: this.heroPose(),
      villainPose: this.villainPose(),
      time: (this.ticks * this.tickMs) / 1000,
      status: this.state.status,
    };
  }
}
