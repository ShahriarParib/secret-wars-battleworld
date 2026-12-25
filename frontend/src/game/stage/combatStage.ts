/**
 * The combat stage's presenter.
 *
 * The engine decides what happens; this decides when the player sees it. It holds a real
 * `FightState`, drives it one recorded action at a time through `applyAction`, and
 * exposes an immutable `StageView` for the UI plus a `VfxDirector` for the canvas rigs.
 * Every action it takes is appended to a replay, so the run it presents is exactly the run
 * the server will re-simulate.
 *
 * Timing and parry are presentation only. A turn resolves from the contract's combat
 * rules alone, so neither the ring nor the parry can change damage — which is also why a
 * replay does not record them. What they do earn is a `style` tally, shown on the result
 * screen and deliberately kept out of the score.
 *
 * The clock is advanced only by `update(dtMs)`, so the whole stage can be driven frame by
 * frame in a test without a browser.
 */

import type { FightEvent, FightState, HeroCombatant } from '../../engine/combatEngine';
import {
  abilityFor,
  advanceToNextActor,
  canUseAbility,
  createFight,
  isBroken,
  scoreFight,
  turnsTaken,
} from '../../engine/combatEngine';
import type { Ability, AbilitySlot, GameRules, Rank } from '../../engine/rules';
import { ABILITY_SLOTS, findHero } from '../../engine/rules';
import type { Replay, ReplayAction } from '../../engine/replayRecorder';
import {
  appendAction,
  applyAction,
  createReplay,
  encodeReplay,
  setupFromState,
} from '../../engine/replayRecorder';
import type { SoundEngine } from '../../audio/soundEngine';
import type { OnomatopoeiaWord, RigAction, RigPose } from '../vfx/vectorRigs';
import { VfxDirector } from '../vfx/vectorRigs';

// --- Public shapes ---------------------------------------------------------

export interface StageSetup {
  readonly villainId: string;
  readonly difficultyId: string;
  readonly heroId: string;
  readonly heroTier: number;
  readonly seed: number;
}

export type StagePhase =
  | 'intro'
  | 'hero_input'
  | 'hero_ring'
  | 'hero_strike'
  | 'villain_telegraph'
  | 'villain_strike'
  | 'phase_transition'
  | 'gap'
  | 'ended';

/** How a timing ring or a parry was graded. Purely presentational. */
export type TimingGrade = 'perfect' | 'good' | 'miss';

export interface SkillButton {
  readonly slot: AbilitySlot;
  readonly id: string;
  readonly name: string;
  readonly power_pct: number;
  readonly energy_cost: number;
  readonly energy_gain: number;
  readonly break_pips: number;
  readonly cooldown: number;
  readonly enabled: boolean;
}

export interface CombatantView {
  readonly id: string;
  readonly name: string;
  readonly hp: number;
  readonly max_hp: number;
  readonly shield: number;
  /** Charge toward the next turn, as a fraction of the CTB threshold. */
  readonly charge_share: number;
}

export interface VillainView extends CombatantView {
  readonly armor_pips: number;
  readonly break_pips: number;
  readonly rage: number;
  readonly rage_max: number;
  readonly broken: boolean;
  readonly overloading: boolean;
  readonly staggered: boolean;
}

export interface HeroView extends CombatantView {
  readonly energy: number;
  readonly energy_max: number;
  readonly atk: number;
  readonly def: number;
  readonly spd: number;
  readonly crit: number;
  readonly tier: number;
}

export interface RingView {
  readonly active: boolean;
  /** 0 at the start of the shrink, 1 when the ring closes. */
  readonly progress: number;
  readonly grade: TimingGrade | null;
}

export interface ParryView {
  readonly active: boolean;
  /** 0 at the start of the telegraph, 1 when the parry window opens. */
  readonly progress: number;
  /** True once the player has pressed, whether it landed or not. */
  readonly resolved: boolean;
  readonly grade: TimingGrade | null;
}

/** One turn in the projected queue. */
export interface QueueSlot {
  readonly actorId: string;
  readonly side: 'party' | 'enemy';
  readonly current: boolean;
}

export interface StageResult {
  readonly status: 'won' | 'lost';
  readonly score: number;
  readonly rank: Rank;
  readonly turns: number;
  readonly durationMs: number;
  readonly replay: string;
  readonly style: number;
  readonly perfects: number;
  readonly parries: number;
}

/** Everything the UI needs for one frame. */
export interface StageView {
  readonly phase: StagePhase;
  readonly turn: number;
  readonly hero: HeroView;
  readonly villain: VillainView;
  readonly buttons: readonly SkillButton[];
  readonly queue: readonly QueueSlot[];
  readonly ring: RingView;
  readonly parry: ParryView;
  readonly heroPose: RigPose;
  readonly villainPose: RigPose;
  readonly dronePoses: readonly RigPose[];
  readonly banner: string | null;
  readonly log: readonly string[];
  readonly canChoose: boolean;
  readonly status: 'ongoing' | 'won' | 'lost';
  readonly style: number;
}

// --- Grading ---------------------------------------------------------------

/**
 * Grade a ring lock from the milliseconds left when the ring was locked.
 *
 * The ring closes at `shrink_ms`; a lock is PERFECT within `perfect_window_ms` of that
 * moment and GOOD within `good_window_ms`, on either side.
 */
export function gradeRing(remainingMs: number, perfectMs: number, goodMs: number): TimingGrade {
  const distance = Math.abs(remainingMs);
  if (distance <= perfectMs) {
    return 'perfect';
  }
  return distance <= goodMs ? 'good' : 'miss';
}

/**
 * Grade a parry from how far past the telegraph it was pressed.
 *
 * The window opens when the telegraph completes. A press inside the first
 * `perfect_window_ms` of it is PERFECT, anywhere else in `window_ms` is GOOD, and
 * anything outside is a miss.
 */
export function gradeParry(intoMs: number, windowMs: number, perfectMs: number): TimingGrade {
  if (intoMs < 0 || intoMs > windowMs) {
    return 'miss';
  }
  return intoMs <= perfectMs ? 'perfect' : 'good';
}

// --- Controller ------------------------------------------------------------

/** Where the stage's combatants stand, in the stage's logical space. */
export const STAGE_HERO_X = 330;
export const STAGE_VILLAIN_X = 950;
export const STAGE_GROUND_Y = 560;

function chargeShare(charge: number, threshold: number): number {
  if (threshold <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, charge / threshold));
}

export interface CombatStageOptions {
  readonly rules: GameRules;
  readonly setup: StageSetup;
  readonly sound?: SoundEngine;
  /** Present only when the run is server-seeded; surfaced on the result screen. */
  readonly matchId?: string;
  readonly sessionToken?: string;
}

export class CombatStage {
  readonly rules: GameRules;
  readonly setup: StageSetup;
  readonly matchId: string | null;
  readonly sessionToken: string | null;
  readonly vfx: VfxDirector;

  private readonly sound: SoundEngine | null;
  private readonly heroes: readonly { readonly hero_id: string; readonly tier: number }[];
  private state: FightState;
  private replay: Replay;
  private phase: StagePhase = 'intro';
  private phaseMs = 0;
  private timeMs = 0;
  private pendingSlot: AbilitySlot | null = null;
  private ringGrade: TimingGrade | null = null;
  private parryGrade: TimingGrade | null = null;
  private parryResolved = false;
  private heroAction: RigAction = 'idle';
  private heroActionMs = 0;
  private villainAction: RigAction = 'idle';
  private villainActionMs = 0;
  private heroFlash = 0;
  private villainFlash = 0;
  private banner: string | null;
  private log: string[] = [];
  private style = 0;
  private perfects = 0;
  private parries = 0;
  private result: StageResult | null = null;
  private readonly listeners = new Set<(view: StageView) => void>();

  constructor(options: CombatStageOptions) {
    this.rules = options.rules;
    this.setup = options.setup;
    this.sound = options.sound ?? null;
    this.matchId = options.matchId ?? null;
    this.sessionToken = options.sessionToken ?? null;
    this.vfx = new VfxDirector(options.rules.timing.feedback);

    this.heroes = [{ hero_id: options.setup.heroId, tier: options.setup.heroTier }];
    this.state = createFight(
      options.rules,
      options.setup.villainId,
      this.heroes,
      options.setup.difficultyId,
      options.setup.seed,
    );
    this.replay = createReplay(setupFromState(options.rules, this.state, this.heroes));
    this.banner = `${this.state.villain.name} blocks the way`;
  }

  // --- Subscription --------------------------------------------------------

  /** Observe view changes. Returns an unsubscribe function. */
  subscribe(listener: (view: StageView) => void): () => void {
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

  // --- Player input --------------------------------------------------------

  /** Choose a skill. Starts the timing ring when the hero may act. */
  choose(slot: AbilitySlot): boolean {
    if (this.phase !== 'hero_input') {
      return false;
    }
    const hero = this.hero();
    if (hero === undefined || !canUseAbility(hero, slot, this.rules)) {
      return false;
    }
    this.pendingSlot = slot;
    this.ringGrade = null;
    this.banner = null;
    this.setPhase('hero_ring');
    this.sound?.play('ui', { pitch: 2 });
    return true;
  }

  /** Lock the timing ring. Graded by the contract's windows; it never changes damage. */
  lockRing(): boolean {
    if (this.phase !== 'hero_ring') {
      return false;
    }
    const ring = this.rules.timing.combat_ring;
    this.ringGrade = gradeRing(ring.shrink_ms - this.phaseMs, ring.perfect_window_ms, ring.good_window_ms);
    this.resolveHeroAction();
    return true;
  }

  /** Attempt a parry. Graded against the telegraph's window; it never changes damage. */
  parry(): boolean {
    if (this.phase !== 'villain_telegraph' || this.parryResolved) {
      return false;
    }
    const parry = this.rules.timing.parry;
    this.parryGrade = gradeParry(this.phaseMs - parry.telegraph_ms, parry.window_ms, parry.perfect_window_ms);
    this.parryResolved = true;
    if (this.parryGrade !== 'miss') {
      this.parries += 1;
      this.style += this.parryGrade === 'perfect' ? 2 : 1;
      this.vfx.word(STAGE_VILLAIN_X - 70, STAGE_GROUND_Y - 170, 'CLANG!');
      this.sound?.play('impact', { intensity: 0.9, pitch: 5 });
    } else {
      this.sound?.play('miss', { intensity: 0.6 });
    }
    this.emit();
    return true;
  }

  // --- Clock ---------------------------------------------------------------

  /** Advance the presentation. `dtMs` is real elapsed time. */
  update(dtMs: number): void {
    if (dtMs <= 0) {
      return;
    }
    // Hitstop freezes the stage; popups and shake ride the same clock.
    this.vfx.update(dtMs);
    const step = this.vfx.frozen ? 0 : dtMs;
    this.timeMs += step;
    this.phaseMs += step;

    this.heroFlash = Math.max(0, this.heroFlash - step / 260);
    this.villainFlash = Math.max(0, this.villainFlash - step / 260);
    this.heroActionMs += step;
    this.villainActionMs += step;

    const stage = this.rules.timing.stage;
    const parry = this.rules.timing.parry;

    switch (this.phase) {
      case 'intro':
        if (this.phaseMs >= stage.turn_gap_ms * 2) {
          this.setPhase('gap');
        }
        break;
      case 'hero_ring':
        if (this.phaseMs >= this.rules.timing.combat_ring.shrink_ms) {
          // The ring closed with no lock: graded as a miss, and the skill still fires.
          this.ringGrade = 'miss';
          this.resolveHeroAction();
        }
        break;
      case 'hero_strike':
        if (this.phaseMs >= stage.hero_strike_ms) {
          this.heroAction = 'idle';
          this.setPhase('gap');
        }
        break;
      case 'villain_telegraph': {
        const windowEnd = parry.telegraph_ms + parry.window_ms;
        if (!this.parryResolved && this.phaseMs >= windowEnd) {
          this.parryGrade = 'miss';
          this.parryResolved = true;
        }
        if (this.phaseMs >= windowEnd + stage.turn_gap_ms) {
          this.beginVillainStrike();
        }
        break;
      }
      case 'villain_strike':
        if (this.phaseMs >= stage.villain_strike_ms) {
          this.villainAction = 'idle';
          this.setPhase('gap');
        }
        break;
      case 'phase_transition':
        if (this.phaseMs >= this.rules.gates.doom_phase_transition.transition_ms) {
          this.completePhaseTransition();
        }
        break;
      case 'gap':
        if (this.phaseMs >= stage.turn_gap_ms) {
          this.advance();
        }
        break;
      case 'hero_input':
      case 'ended':
        break;
    }

    this.emit();
  }

  // --- Flow ----------------------------------------------------------------

  private setPhase(phase: StagePhase): void {
    this.phase = phase;
    this.phaseMs = 0;
    this.emit();
  }

  private hero(): HeroCombatant | undefined {
    return this.state.heroes[0];
  }

  private kit(slot: AbilitySlot): Ability {
    const hero = this.hero();
    if (hero !== undefined) {
      return abilityFor(hero, slot, this.rules);
    }
    const definition = findHero(this.rules, this.setup.heroId);
    if (definition === undefined) {
      throw new Error(`contract has no hero ${this.setup.heroId}`);
    }
    return definition.kit[slot];
  }

  /** Work out whose turn is next and open the phase that turn needs. */
  private advance(): void {
    if (this.state.status !== 'ongoing') {
      this.finish();
      return;
    }
    // Doom turns invulnerable when a phase falls, and only a recorded `phase_complete`
    // lifts it. Without this the next phase could never be damaged and the fight would
    // deadlock with the boss still standing.
    if (this.state.pending_phase_transition) {
      this.banner = `${this.state.villain.name} reforms`;
      this.setPhase('phase_transition');
      return;
    }
    const peek = advanceToNextActor(this.state);
    if (peek.actorId === peek.state.villain.id) {
      this.parryGrade = null;
      this.parryResolved = false;
      this.banner = `${this.state.villain.name} winds up`;
      this.setPhase('villain_telegraph');
      return;
    }
    this.banner = null;
    this.setPhase('hero_input');
  }

  private resolveHeroAction(): void {
    const slot = this.pendingSlot;
    const hero = this.hero();
    if (slot === null || hero === undefined) {
      this.setPhase('gap');
      return;
    }

    const action: ReplayAction = { kind: 'ability', hero: 0, slot };
    const result = applyAction(this.state, action);
    this.state = result.state;
    this.replay = appendAction(this.replay, action);
    this.pendingSlot = null;

    this.heroAction = slot === 'ult' ? 'charge' : 'strike';
    this.heroActionMs = 0;
    this.banner = this.kit(slot).name;
    if (this.ringGrade === 'perfect') {
      this.perfects += 1;
      this.style += 1;
    }

    this.sound?.play('repulsor', {
      intensity: slot === 'ult' ? 1 : 0.75,
      pitch: slot === 'ult' ? 2 : 0,
    });
    this.present(result.events, 'hero');

    if (this.state.status !== 'ongoing') {
      this.finish();
      return;
    }
    this.setPhase('hero_strike');
  }

  /** Record the transition's completion and hand the turn back to the queue. */
  private completePhaseTransition(): void {
    const action: ReplayAction = { kind: 'phase_complete' };
    this.state = applyAction(this.state, action).state;
    this.replay = appendAction(this.replay, action);
    this.villainAction = 'idle';
    this.setPhase('gap');
  }

  private beginVillainStrike(): void {
    const action: ReplayAction = { kind: 'villain' };
    const result = applyAction(this.state, action);
    this.state = result.state;
    this.replay = appendAction(this.replay, action);

    this.villainAction = 'strike';
    this.villainActionMs = 0;
    this.banner =
      result.events.some((event) => event.type === 'stagger_ended')
        ? `${this.state.villain.name} is staggered`
        : null;
    this.sound?.play('impact', { intensity: this.parryGrade === 'miss' ? 1 : 0.6 });
    this.present(result.events, 'villain');

    if (this.state.status !== 'ongoing') {
      this.finish();
      return;
    }
    this.setPhase('villain_strike');
  }

  private finish(): void {
    if (this.result !== null) {
      return;
    }
    const won = this.state.status === 'won';
    const scored = won ? scoreFight(this.state) : { score: 0, rank: 'C' as Rank };
    this.result = {
      status: won ? 'won' : 'lost',
      score: scored.score,
      rank: scored.rank,
      turns: turnsTaken(this.state),
      durationMs: Math.round(this.timeMs),
      replay: encodeReplay(this.replay),
      style: this.style,
      perfects: this.perfects,
      parries: this.parries,
    };

    this.banner = won ? 'VICTORY' : 'DEFEATED';
    this.heroAction = won ? 'charge' : 'ko';
    this.villainAction = won ? 'ko' : 'charge';
    this.heroActionMs = 0;
    this.villainActionMs = 0;
    if (won) {
      this.sound?.play('explosion', { intensity: 1 });
      this.vfx.shake(1.5);
      this.vfx.word(STAGE_VILLAIN_X, STAGE_GROUND_Y - 230, 'CRAAACK!');
    }
    this.setPhase('ended');
  }

  /** The finished run, or null while the fight is still going. */
  getResult(): StageResult | null {
    return this.result;
  }

  /** The engine state behind the presentation. Read-only by convention. */
  get fight(): FightState {
    return this.state;
  }

  // --- Feedback ------------------------------------------------------------

  private present(events: readonly FightEvent[], actor: 'hero' | 'villain'): void {
    for (const event of events) {
      switch (event.type) {
        case 'damage_dealt': {
          const toVillain = event.target_id === this.state.villain.id;
          const x = toVillain ? STAGE_VILLAIN_X : STAGE_HERO_X;
          const y = STAGE_GROUND_Y - 150;
          if (event.amount > 0) {
            this.vfx.damage(x, y, event.amount, { crit: event.crit });
            this.vfx.hitstop(event.crit);
            this.vfx.shake(event.crit ? 1.4 : 0.8);
            if (toVillain) {
              this.villainFlash = 1;
              this.villainAction = 'hit';
              this.villainActionMs = 0;
            } else {
              this.heroFlash = 1;
              this.heroAction = 'hit';
              this.heroActionMs = 0;
            }
            const word: OnomatopoeiaWord = event.crit ? 'CRAAACK!' : 'ZAP-POW!';
            this.vfx.word(x, y - 90, word);
            if (actor === 'hero') {
              this.sound?.play('impact', {
                intensity: event.crit ? 1 : 0.7,
                pitch: event.crit ? 3 : 0,
              });
            }
          }
          if (event.blocked_by_shield > 0) {
            this.vfx.damage(x, y - 40, event.blocked_by_shield, { blocked: true });
          }
          const target = toVillain ? this.state.villain.name : (this.hero()?.name ?? 'Hero');
          this.pushLog(`${target} takes ${String(event.amount)}`);
          break;
        }
        case 'armor_broken':
          this.vfx.word(STAGE_VILLAIN_X, STAGE_GROUND_Y - 260, 'CRAAACK!');
          this.vfx.shake(1.6);
          this.sound?.play('explosion', { intensity: 0.8 });
          this.pushLog('ARMOR BROKEN — the target is staggered');
          break;
        case 'armor_pips_added':
          this.pushLog(`Armor pips ${String(event.total)}`);
          break;
        case 'rage_changed':
          this.pushLog(`Rage ${String(event.total)}`);
          break;
        case 'overload_started':
          this.banner = `${this.state.villain.name} OVERLOADS`;
          this.pushLog('OVERLOAD — incoming damage is amplified');
          break;
        case 'healed':
          this.vfx.damage(STAGE_HERO_X, STAGE_GROUND_Y - 150, event.amount, { heal: true });
          break;
        case 'stagger_ended':
          this.pushLog('Stagger ended');
          break;
        default:
          break;
      }
    }
  }

  private pushLog(line: string): void {
    this.log = [line, ...this.log].slice(0, 6);
  }

  // --- Views ---------------------------------------------------------------

  /** The immutable snapshot the UI renders. */
  view(): StageView {
    const hero = this.hero();
    const villain = this.state.villain;
    const threshold = this.rules.combat.turn_queue.ctb_threshold;
    const tier = hero?.tier ?? this.setup.heroTier;
    const time = this.timeMs / 1000;
    const stage = this.rules.timing.stage;

    const buttons: SkillButton[] = ABILITY_SLOTS.map((slot) => {
      const ability = this.kit(slot);
      return {
        slot,
        id: ability.id,
        name: ability.name,
        power_pct: ability.power_pct,
        energy_cost: ability.energy_cost,
        energy_gain: ability.energy_gain,
        break_pips: ability.break_pips,
        cooldown: hero?.cooldowns[slot] ?? 0,
        enabled:
          hero !== undefined && this.phase === 'hero_input' && canUseAbility(hero, slot, this.rules),
      };
    });

    return {
      phase: this.phase,
      turn: this.state.turn,
      hero: {
        id: hero?.id ?? 'hero_0',
        name: hero?.name ?? 'Iron Man',
        hp: hero?.hp ?? 0,
        max_hp: hero?.max_hp ?? 1,
        shield: hero?.shield ?? 0,
        charge_share: chargeShare(hero?.charge ?? 0, threshold),
        energy: hero?.energy ?? 0,
        energy_max: this.rules.game.energy_max,
        atk: hero?.atk ?? 0,
        def: hero?.def ?? 0,
        spd: hero?.spd ?? 0,
        crit: hero?.crit ?? 0,
        tier,
      },
      villain: {
        id: villain.id,
        name: villain.name,
        hp: villain.hp,
        max_hp: villain.max_hp,
        shield: villain.shield,
        charge_share: chargeShare(villain.charge, threshold),
        armor_pips: villain.armor_pips,
        break_pips: villain.break_pips,
        rage: villain.rage,
        rage_max: this.rules.combat.rage.max,
        broken: isBroken(this.state),
        overloading: villain.overload_turns > 0,
        staggered: villain.stagger_turns > 0,
      },
      buttons,
      queue: this.projectQueue(),
      ring: {
        active: this.phase === 'hero_ring',
        progress: Math.min(1, this.phaseMs / this.rules.timing.combat_ring.shrink_ms),
        grade: this.ringGrade,
      },
      parry: {
        active: this.phase === 'villain_telegraph',
        progress: Math.min(1, this.phaseMs / this.rules.timing.parry.telegraph_ms),
        resolved: this.parryResolved,
        grade: this.parryGrade,
      },
      heroPose: {
        action: this.heroAction,
        progress: Math.min(1, this.heroActionMs / stage.hero_strike_ms),
        time,
        tier,
        flash: this.heroFlash,
      },
      villainPose: {
        action: this.villainAction,
        progress: Math.min(1, this.villainActionMs / stage.villain_strike_ms),
        time: time + 0.7,
        tier: 3,
        flash: this.villainFlash,
      },
      dronePoses: [0, 1].map((index) => ({
        action: this.villainAction === 'hit' ? 'hit' : this.villainAction === 'ko' ? 'ko' : 'idle',
        progress: Math.min(1, this.villainActionMs / stage.villain_strike_ms),
        time: time + 1.3 + index * 1.9,
        tier: 0,
        flash: this.villainFlash,
      })),
      banner: this.banner,
      log: this.log,
      canChoose: this.phase === 'hero_input',
      status: this.state.status,
      style: this.style,
    };
  }

  /**
   * Project the next few turns.
   *
   * The queue depends only on charge and speed, not on which skill a hero picks, so the
   * projection is exact until someone falls. It runs on a copy of the state, so it cannot
   * change the fight.
   */
  private projectQueue(): QueueSlot[] {
    if (this.state.status !== 'ongoing') {
      return [];
    }
    const slots: QueueSlot[] = [];
    let working = this.state;
    for (let index = 0; index < 6; index += 1) {
      const advanced = advanceToNextActor(working);
      working = advanced.state;
      slots.push({
        actorId: advanced.actorId,
        side: advanced.actorId === working.villain.id ? 'enemy' : 'party',
        current: index === 0,
      });
    }
    return slots;
  }
}
