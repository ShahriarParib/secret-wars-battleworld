/**
 * The real-time combat presenter: free movement, dash, guard and cooldown abilities over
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
  canDash,
  canGuard,
  createRtFight,
  fieldHero,
  rtAbilityFor,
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
import type { AbilitySlot, GameRules, Rank } from '../engine/rules';
import { ABILITY_SLOTS, findBodyPart } from '../engine/rules';
import type { SoundEngine } from '../audio/soundEngine';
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

/** What a real-time fight needs before it can start. */
export interface RtSetup {
  readonly villainId: string;
  readonly difficultyId: string;
  /** Exactly one hero fights; the flow never offers more. */
  readonly heroId: string;
  readonly heroTier: number;
  readonly seed: number;
}

export interface RtSkillButton {
  readonly slot: AbilitySlot;
  readonly name: string;
  readonly power_pct: number;
  readonly energy_cost: number;
  readonly energy_gain: number;
  readonly break_pips: number;
  /** Ticks until the slot is usable again. */
  readonly cooldown: number;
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
  readonly guards: number;
  /** Abilities the hero fired during the fight, counted from the accepted replay actions. */
  readonly casts: number;
}

/** The immutable snapshot the screen renders. */
export interface RtView {
  readonly state: RtState;
  readonly buttons: readonly RtSkillButton[];
  readonly parts: readonly RtAimPart[];
  readonly banner: string | null;
  readonly aimedPartId: string | null;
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
  private banner: string | null;
  private heroAction: RigAction = 'idle';
  private heroActionTicks = 0;
  private villainAction: RigAction = 'idle';
  private villainActionTicks = 0;
  private heroFlash = 0;
  private villainFlash = 0;
  private transitionTicks = 0;
  private held: { readonly dx: -1 | 0 | 1; readonly dy: -1 | 0 | 1 } = { dx: 0, dy: 0 };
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
      this.heroSetup = [{ hero_id: options.setup.heroId, tier: options.setup.heroTier }];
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
    this.banner = `${this.state.villain.name} blocks the way`;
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

  /**
   * Hold a movement direction. Only a change is recorded: the engine keeps the direction
   * until the next `move` action, so a held key costs one replay action, not one per tick.
   */
  setMove(dx: -1 | 0 | 1, dy: -1 | 0 | 1): boolean {
    if (this.playback || this.result !== null || (dx === this.held.dx && dy === this.held.dy)) {
      return false;
    }
    this.held = { dx, dy };
    this.pending.push({ kind: 'move', dx, dy });
    return true;
  }

  /** Dash along a direction. The engine grants the i-frames. */
  dash(dx: -1 | 0 | 1, dy: -1 | 0 | 1): boolean {
    if (this.playback || this.result !== null || !canDash(this.state)) {
      return false;
    }
    this.pending.push({ kind: 'dash', dx, dy });
    this.sound?.play('ui', { pitch: 5 });
    return true;
  }

  /** Raise a guard. */
  guard(): boolean {
    if (this.playback || this.result !== null || !canGuard(this.state)) {
      return false;
    }
    this.pending.push({ kind: 'guard' });
    this.sound?.play('impact', { intensity: 0.4, pitch: 8 });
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

  /** Fire the field hero's ability in a slot. */
  cast(slot: AbilitySlot): boolean {
    if (this.playback || this.result !== null || !canCast(this.state, slot)) {
      return false;
    }
    this.pending.push(
      this.aimedPartId === null
        ? { kind: 'cast', slot }
        : { kind: 'cast', slot, part: this.aimedPartId },
    );
    this.sound?.play('repulsor', {
      intensity: slot === 'ult' ? 1 : 0.7,
      pitch: slot === 'ult' ? 2 : 0,
    });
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
    let actions: readonly RtAction[];
    if (this.playback) {
      actions = this.playbackActions.get(tick) ?? [];
      for (const action of actions) {
        if (action.kind === 'cast') {
          this.casts += 1;
        }
      }
    } else {
      const queued = this.pending;
      this.pending = [];
      actions = queued;
      for (const action of queued) {
        this.replay = appendRtAction(this.replay, tick, action);
        if (action.kind === 'cast') {
          this.casts += 1;
        }
      }
    }

    const result = stepRt(this.state, actions);
    this.state = result.state;
    this.ticks += 1;
    this.heroActionTicks += 1;
    this.villainActionTicks += 1;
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
      guards: this.state.guards,
      casts: this.casts,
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
          const hero = fieldHero(this.state);
          const slot = this.slotOfAbility(event.ability_id);
          this.pushVisual({
            kind: 'hero_shot',
            from: heroMuzzle(this.state),
            to: partPoint(this.state, this.villainPose(), event.part_id),
            elapsed: 0,
            total: this.rules.combat.realtime.projectile.hero_travel_ticks,
            colour: heroEnergyColour(hero.hero_id),
          });
          this.heroAction = slot === 'ult' ? 'charge' : 'strike';
          this.heroActionTicks = 0;
          this.banner = rtAbilityFor(hero, slot, this.rules).name;
          break;
        }
        case 'ability_landed': {
          const hero = fieldHero(this.state);
          const target = villainPlacement(this.state);
          this.pushVisual({
            kind: 'impact',
            from: { x: target.x, y: target.y - 160 },
            to: { x: target.x, y: target.y - 160 },
            elapsed: 0,
            total: 18,
            colour: heroEnergyColour(hero.hero_id),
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
          this.banner = event.kind === 'beam' ? 'GUARD THE BEAM!' : 'DODGE!';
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
          const telegraph = this.state.telegraph;
          this.villainAction = 'strike';
          this.villainActionTicks = 0;
          this.sound?.play('impact', { intensity: 0.9 });
          this.pushVisual({
            kind: telegraph?.kind === 'beam' ? 'slash' : 'impact',
            from: telegraph === null
              ? villainPlacement(this.state)
              : arenaToStage(telegraph.x, telegraph.y),
            to: heroPlacement(this.state),
            elapsed: 0,
            total: 20,
            colour: RIG_PALETTE.ultronCrimson,
          });
          this.vfx.shake(1.1);
          break;
        }
        case 'dodged': {
          const placement = heroPlacement(this.state);
          this.vfx.word(placement.x, placement.y - 240, 'CLANG!');
          this.banner = 'DODGED';
          break;
        }
        case 'guarded': {
          const placement = heroPlacement(this.state);
          this.vfx.damage(placement.x, placement.y - 200, event.amount, { blocked: true });
          break;
        }
        case 'armor_broken': {
          const placement = villainPlacement(this.state);
          this.vfx.word(placement.x, placement.y - 300, 'CRAAACK!');
          this.vfx.shake(1.6);
          this.banner = 'ARMOR BROKEN';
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
        case 'dash_started': {
          this.heroAction = 'strike';
          this.heroActionTicks = 0;
          break;
        }
        default:
          break;
      }
    }
  }

  private presentDamage(event: Extract<RtEvent, { readonly type: 'damage_dealt' }>): void {
    const toVillain = event.target_id === this.state.villain.id;
    const point = toVillain
      ? event.body_part === undefined
        ? villainPlacement(this.state)
        : partPoint(this.state, this.villainPose(), event.body_part)
      : heroPlacement(this.state);
    const y = point.y - 170;

    if (event.amount > 0) {
      this.vfx.damage(point.x, y, event.amount, { crit: event.crit });
      this.vfx.hitstop(event.crit);
      this.vfx.shake(event.crit ? 1.4 : 0.8);
      const word: OnomatopoeiaWord = event.crit ? 'CRAAACK!' : 'ZAP-POW!';
      this.vfx.word(point.x, y - 90, word);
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
    const hero = fieldHero(this.state);
    for (const slot of ABILITY_SLOTS) {
      if (rtAbilityFor(hero, slot, this.rules).id === abilityId) {
        return slot;
      }
    }
    return 'basic';
  }

  // --- Views ---------------------------------------------------------------

  private heroPose(): RigPose {
    const hero = fieldHero(this.state);
    return {
      action: hero.hp <= 0 ? 'ko' : this.heroAction,
      progress: clamp01((this.heroActionTicks * this.tickMs) / this.rules.timing.stage.hero_strike_ms),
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

  /** The immutable snapshot the UI renders. */
  view(): RtView {
    const hero = fieldHero(this.state);
    const buttons: RtSkillButton[] = ABILITY_SLOTS.map((slot) => {
      const ability = rtAbilityFor(hero, slot, this.rules);
      return {
        slot,
        name: ability.name,
        power_pct: ability.power_pct,
        energy_cost: ability.energy_cost,
        energy_gain: ability.energy_gain,
        break_pips: ability.break_pips,
        cooldown: hero.cooldowns[slot],
        enabled: canCast(this.state, slot),
      };
    });

    return {
      state: this.state,
      buttons,
      parts: this.rules.combat.body_parts.parts.map((part) => ({
        id: part.id,
        name: part.name,
        damage_pct: part.damage_pct,
        extra_break_pips: part.extra_break_pips,
        selected: part.id === this.aimedPartId,
      })),
      banner: this.banner,
      aimedPartId: this.aimedPartId,
      visuals: this.liveVisuals(),
      heroPose: this.heroPose(),
      villainPose: this.villainPose(),
      time: (this.ticks * this.tickMs) / 1000,
      status: this.state.status,
    };
  }
}
