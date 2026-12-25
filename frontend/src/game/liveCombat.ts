/**
 * The live combat presenter: real-time, three lanes, fixed 60 Hz.
 *
 * The engine still decides everything. This module only decides *when* a decision is
 * offered and *how* it looks:
 *
 * - The simulation advances in fixed ticks of `game.tick_rate_hz`. A frame's real elapsed
 *   time is accumulated and consumed in whole ticks, so the same inputs always produce the
 *   same fight regardless of frame rate.
 * - Turns arrive in real time. When the CTB queue hands the turn to a hero, that hero may
 *   act immediately; if the player does nothing for `timing.live.auto_basic_ms` the stage
 *   fires their basic attack so the fight never stalls.
 * - CTB stays authoritative over actor selection. A cast is applied through the replay's
 *   own `applyAction`, which advances the queue and refuses a recorded actor the queue did
 *   not pick. Nothing here bypasses it; hot-swap works by raising a hero's charge, which
 *   is the queue's own currency.
 * - Lane changes, guards, hot-swaps and Team-Ups are free interrupts. They are recorded as
 *   replay actions and re-derived by the server, so a dodge or a guard changes damage in
 *   exactly the same way on both sides.
 *
 * The i-frame window is presentation only: a lane change is recorded the moment the key is
 * pressed, so the dodge counts whether or not the dash animation has finished.
 */

import type { FightEvent, FightState, HeroCombatant } from '../engine/combatEngine';
import {
  abilityFor,
  advanceToNextActor,
  canHotSwap,
  canUseAbility,
  canUseTeamUp,
  createFight,
  isBroken,
  nextStrikeIsBeam,
  nextStrikeLane,
  scoreFight,
  turnsTaken,
} from '../engine/combatEngine';
import type { AbilitySlot, GameRules, Hero, Rank } from '../engine/rules';
import { ABILITY_SLOTS, findBodyPart, findHero } from '../engine/rules';
import type { Replay, ReplayAction } from '../engine/replayRecorder';
import {
  appendAction,
  applyAction,
  createReplay,
  encodeReplay,
  setupFromState,
} from '../engine/replayRecorder';
import type { SoundEngine } from '../audio/soundEngine';
import type { OnomatopoeiaWord, RigAction, RigPose } from './vfx/vectorRigs';
import { VfxDirector } from './vfx/vectorRigs';

// --- Public shapes ---------------------------------------------------------

export interface LiveSetup {
  readonly villainId: string;
  readonly difficultyId: string;
  readonly heroIds: readonly string[];
  readonly heroTier: number;
  readonly seed: number;
}

export type LivePhase =
  | 'intro'
  | 'telegraph'
  | 'strike'
  | 'hero_ready'
  | 'gap'
  | 'phase_transition'
  | 'ended';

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

export interface HeroView {
  readonly index: number;
  readonly id: string;
  readonly hero_id: string;
  readonly name: string;
  readonly hp: number;
  readonly max_hp: number;
  readonly shield: number;
  readonly energy: number;
  readonly energy_max: number;
  readonly lane: number;
  /** 0..1 through the dash from `fromLane` to `lane`. */
  readonly dash: number;
  readonly fromLane: number;
  readonly guarding: boolean;
  readonly down: boolean;
  readonly active: boolean;
  readonly charge_share: number;
  readonly pose: RigPose;
}

export interface VillainView {
  readonly id: string;
  readonly name: string;
  readonly hp: number;
  readonly max_hp: number;
  readonly armor_pips: number;
  readonly break_pips: number;
  readonly rage: number;
  readonly rage_max: number;
  readonly broken: boolean;
  readonly overloading: boolean;
  readonly staggered: boolean;
  readonly charge_share: number;
  readonly pose: RigPose;
}

/** One villain body part the player can aim at. */
export interface AimPartView {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly damage_pct: number;
  readonly extra_break_pips: number;
  readonly selected: boolean;
}

export interface TelegraphView {
  readonly active: boolean;
  readonly lane: number;
  readonly beam: boolean;
  /** 0 at the start of the warning, 1 when the strike resolves. */
  readonly progress: number;
}

export interface QueueSlot {
  readonly actorId: string;
  readonly side: 'party' | 'enemy';
  readonly current: boolean;
}

export interface LiveResult {
  readonly status: 'won' | 'lost';
  readonly score: number;
  readonly rank: Rank;
  readonly turns: number;
  readonly durationMs: number;
  readonly replay: string;
  readonly dodges: number;
  readonly guards: number;
  readonly reflects: number;
  readonly swaps: number;
}

export interface LiveView {
  readonly phase: LivePhase;
  readonly turn: number;
  readonly lanes: number;
  readonly heroes: readonly HeroView[];
  readonly activeHeroIndex: number;
  readonly villain: VillainView;
  readonly buttons: readonly SkillButton[];
  readonly queue: readonly QueueSlot[];
  readonly telegraph: TelegraphView;
  readonly synergy: number;
  readonly synergy_max: number;
  readonly teamUpReady: boolean;
  readonly teamUpName: string | null;
  readonly swapReady: boolean;
  readonly parts: readonly AimPartView[];
  readonly banner: string | null;
  readonly log: readonly string[];
  readonly status: 'ongoing' | 'won' | 'lost';
}

/** Where the stage's combatants stand, in the stage's logical space. */
export const LIVE_HERO_X = 330;
export const LIVE_VILLAIN_X = 950;
export const LIVE_GROUND_Y = 560;

/** The y of a lane's ground line, top lane first. */
export function laneGroundY(lane: number, lanes: number): number {
  const span = 150;
  const top = LIVE_GROUND_Y - span;
  return top + (lane * span) / Math.max(1, lanes - 1);
}

function chargeShare(charge: number, threshold: number): number {
  if (threshold <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, charge / threshold));
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export interface LiveCombatOptions {
  readonly rules: GameRules;
  readonly setup: LiveSetup;
  readonly sound?: SoundEngine;
  readonly matchId?: string;
  readonly sessionToken?: string;
}

interface Dash {
  readonly from: number;
  readonly startedTick: number;
}

export class LiveCombat {
  readonly rules: GameRules;
  readonly setup: LiveSetup;
  readonly matchId: string | null;
  readonly sessionToken: string | null;
  readonly vfx: VfxDirector;

  private readonly sound: SoundEngine | null;
  private readonly heroSetup: readonly { readonly hero_id: string; readonly tier: number }[];
  private readonly tickMs: number;
  private state: FightState;
  private replay: Replay;
  private phase: LivePhase = 'intro';
  private phaseTicks = 0;
  private ticks = 0;
  private activeHeroIndex = 0;
  private dashes: (Dash | null)[];
  private heroAction: RigAction = 'idle';
  private heroActionTicks = 0;
  private villainAction: RigAction = 'idle';
  private villainActionTicks = 0;
  private heroFlash = 0;
  private villainFlash = 0;
  private banner: string | null;
  private log: string[] = [];
  private dodges = 0;
  private guards = 0;
  private reflects = 0;
  private swaps = 0;
  private aimedPartId: string | null = null;
  private result: LiveResult | null = null;
  private readonly listeners = new Set<(view: LiveView) => void>();

  constructor(options: LiveCombatOptions) {
    this.rules = options.rules;
    this.setup = options.setup;
    this.sound = options.sound ?? null;
    this.matchId = options.matchId ?? null;
    this.sessionToken = options.sessionToken ?? null;
    this.vfx = new VfxDirector(options.rules.timing.feedback);

    this.heroSetup = options.setup.heroIds.map((heroId) => ({
      hero_id: heroId,
      tier: options.setup.heroTier,
    }));
    this.state = createFight(
      options.rules,
      options.setup.villainId,
      this.heroSetup,
      options.setup.difficultyId,
      options.setup.seed,
    );
    this.replay = createReplay(setupFromState(options.rules, this.state, this.heroSetup));
    this.dashes = this.state.heroes.map(() => null);
    this.tickMs = 1000 / options.rules.game.tick_rate_hz;
    this.banner = `${this.state.villain.name} blocks the way`;
  }

  // --- Subscription --------------------------------------------------------

  subscribe(listener: (view: LiveView) => void): () => void {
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

  /** Ticks a millisecond duration lasts, rounded to the nearest whole tick. */
  private ticksOf(ms: number): number {
    return Math.max(1, Math.round(ms / this.tickMs));
  }

  /** Ticks since the fight began. */
  get tick(): number {
    return this.ticks;
  }

  // --- Player input --------------------------------------------------------

  /** Move the active hero one lane up (-1) or down (+1). */
  dodge(direction: -1 | 1): boolean {
    const hero = this.state.heroes[this.activeHeroIndex];
    if (hero === undefined) {
      return false;
    }
    // An unplaced hero is shown in the middle lane, so a dodge moves them from there.
    return this.moveToLane(this.activeHeroIndex, (hero.lane ?? 1) + direction);
  }

  /** Put the active hero in an absolute lane, as a click or tap on a lane does. */
  setLane(lane: number): boolean {
    return this.moveToLane(this.activeHeroIndex, lane);
  }

  private moveToLane(index: number, lane: number): boolean {
    const lanes = this.rules.combat.defense.lanes;
    if (this.phase === 'ended' || !Number.isInteger(lane) || lane < 0 || lane >= lanes) {
      return false;
    }
    const hero = this.state.heroes[index];
    if (hero === undefined || hero.lane === lane) {
      return false;
    }
    const action: ReplayAction = { kind: 'lane', hero: index, lane };
    if (!this.tryApply(action)) {
      return false;
    }
    this.dashes[index] = { from: hero.lane ?? lane, startedTick: this.ticks };
    this.heroAction = 'strike';
    this.heroActionTicks = 0;
    this.sound?.play('ui', { pitch: 4 });
    this.emit();
    return true;
  }

  /** Guard for the villain's next turn. Reflects a gold beam. */
  guard(): boolean {
    const hero = this.state.heroes[this.activeHeroIndex];
    if (this.phase === 'ended' || hero === undefined) {
      return false;
    }
    if (!this.tryApply({ kind: 'guard', hero: this.activeHeroIndex })) {
      return false;
    }
    this.guards += 1;
    this.sound?.play('impact', { intensity: 0.5, pitch: 6 });
    this.emit();
    return true;
  }

  /**
   * Aim the next ability at a villain body part, or clear the aim with null.
   *
   * Aiming decides nothing on its own: it is a free choice that only reaches the engine
   * when the next ability action is recorded, so it costs no turn and needs no token.
   */
  aim(partId: string | null): boolean {
    if (this.phase === 'ended') {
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

  /**
   * Fire the active hero's skill in a slot.
   *
   * The cast goes through `applyAction`, so the engine advances the queue and refuses it
   * unless the queue picked this hero. That is what keeps CTB authoritative. The aimed
   * part rides along on the same action, so the server re-derives it.
   */
  cast(slot: AbilitySlot): boolean {
    if (this.phase !== 'hero_ready') {
      return false;
    }
    const hero = this.state.heroes[this.activeHeroIndex];
    if (hero === undefined || !canUseAbility(hero, slot, this.rules)) {
      return false;
    }
    const action: ReplayAction =
      this.aimedPartId === null
        ? { kind: 'ability', hero: this.activeHeroIndex, slot }
        : { kind: 'ability', hero: this.activeHeroIndex, slot, part: this.aimedPartId };
    if (!this.tryApply(action)) {
      return false;
    }
    this.heroAction = slot === 'ult' ? 'charge' : 'strike';
    this.heroActionTicks = 0;
    this.banner = abilityFor(hero, slot, this.rules).name;
    this.sound?.play('repulsor', {
      intensity: slot === 'ult' ? 1 : 0.75,
      pitch: slot === 'ult' ? 2 : 0,
    });
    this.afterHeroAction();
    return true;
  }

  /** Hot-swap to a hero by party index. A free interrupt that raises their charge. */
  swap(index: number): boolean {
    if (this.phase === 'ended') {
      return false;
    }
    const hero = this.state.heroes[index];
    if (hero === undefined || !canHotSwap(this.state, hero.id)) {
      return false;
    }
    if (!this.tryApply({ kind: 'swap', hero: index })) {
      return false;
    }
    this.swaps += 1;
    this.activeHeroIndex = index;
    this.banner = `${hero.name} tags in`;
    this.sound?.play('ui', { pitch: 7 });
    // The swap raised the hero's charge but did not consume a turn, so the queue has to
    // be consulted again to see who it picks now.
    if (this.phase === 'hero_ready') {
      this.setPhase('gap');
    }
    this.emit();
    return true;
  }

  /** Hot-swap to the next living hero, wrapping around the party. */
  swapNext(step: 1 | -1 = 1): boolean {
    const count = this.state.heroes.length;
    for (let offset = 1; offset <= count; offset += 1) {
      const index = (this.activeHeroIndex + step * offset + count * 2) % count;
      const hero = this.state.heroes[index];
      if (hero !== undefined && hero.hp > 0) {
        return this.swap(index);
      }
    }
    return false;
  }

  /** Fire the first Team-Up the party can currently pay for. */
  teamUp(): boolean {
    if (this.phase === 'ended') {
      return false;
    }
    const synergy = this.rules.synergies.find((entry) => canUseTeamUp(this.state, entry.id));
    if (synergy === undefined) {
      return false;
    }
    if (!this.tryApply({ kind: 'team_up', hero: this.activeHeroIndex, synergy_id: synergy.id })) {
      return false;
    }
    this.banner = synergy.name;
    this.sound?.play('explosion', { intensity: 0.9 });
    this.emit();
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
    // A tolerance keeps float accumulation from dropping a whole tick: five ticks of
    // elapsed time must be five ticks, not four.
    while (this.carryMs >= this.tickMs - 1e-6) {
      this.carryMs = Math.max(0, this.carryMs - this.tickMs);
      this.step();
      stepped = true;
    }
    if (stepped) {
      this.emit();
    }
  }

  private carryMs = 0;

  /** One fixed simulation tick. */
  private step(): void {
    // A finished fight stops ticking, so its recorded duration cannot grow after the end.
    if (this.result !== null) {
      return;
    }
    this.ticks += 1;
    this.phaseTicks += 1;
    this.heroActionTicks += 1;
    this.villainActionTicks += 1;
    this.heroFlash = Math.max(0, this.heroFlash - this.tickMs / 260);
    this.villainFlash = Math.max(0, this.villainFlash - this.tickMs / 260);

    const live = this.rules.timing.live;
    const stage = this.rules.timing.stage;

    switch (this.phase) {
      case 'intro':
        if (this.phaseTicks >= this.ticksOf(live.telegraph_ms)) {
          this.openNextTurn();
        }
        break;
      case 'telegraph':
        if (this.phaseTicks >= this.ticksOf(live.telegraph_ms)) {
          this.resolveVillainStrike();
        }
        break;
      case 'strike':
        if (this.phaseTicks >= this.ticksOf(stage.villain_strike_ms)) {
          this.villainAction = 'idle';
          this.openNextTurn();
        }
        break;
      case 'hero_ready':
        if (this.phaseTicks >= this.ticksOf(live.auto_basic_ms)) {
          // The player did nothing, so the hero acts anyway: a live fight never waits.
          if (!this.cast('basic')) {
            this.openNextTurn();
          }
        }
        break;
      case 'gap':
        if (this.phaseTicks >= this.ticksOf(live.hero_ready_gap_ms)) {
          this.openNextTurn();
        }
        break;
      case 'phase_transition':
        if (this.phaseTicks >= this.ticksOf(this.rules.gates.doom_phase_transition.transition_ms)) {
          this.tryApply({ kind: 'phase_complete' });
          this.setPhase('gap');
        }
        break;
    }
  }

  // --- Flow ----------------------------------------------------------------

  private setPhase(phase: LivePhase): void {
    this.phase = phase;
    this.phaseTicks = 0;
  }

  /** Apply and record one action, or leave the fight untouched when it is refused. */
  private tryApply(action: ReplayAction): boolean {
    try {
      const result = applyAction(this.state, action);
      this.state = result.state;
      this.replay = appendAction(this.replay, action);
      this.present(result.events);
      return true;
    } catch {
      // The engine refused the decision, so nothing happened and nothing was recorded.
      return false;
    }
  }

  /** Ask the queue who acts next and open the phase that turn needs. */
  private openNextTurn(): void {
    if (this.state.status !== 'ongoing') {
      this.finish();
      return;
    }
    if (this.state.pending_phase_transition) {
      this.banner = `${this.state.villain.name} reforms`;
      this.setPhase('phase_transition');
      return;
    }
    const peek = advanceToNextActor(this.state);
    if (peek.actorId === peek.state.villain.id) {
      const beam = nextStrikeIsBeam(this.state);
      // The warning the player sees names the lane the engine will strike, so what is
      // telegraphed is exactly what resolves.
      this.banner = `${beam ? 'REFLECT!' : 'DODGE!'} — lane ${String(nextStrikeLane(this.state) + 1)}`;
      this.setPhase('telegraph');
      return;
    }
    const index = this.state.heroes.findIndex((hero) => hero.id === peek.actorId);
    this.activeHeroIndex = index === -1 ? this.activeHeroIndex : index;
    this.banner = null;
    this.setPhase('hero_ready');
  }

  private resolveVillainStrike(): void {
    if (!this.tryApply({ kind: 'villain' })) {
      this.openNextTurn();
      return;
    }
    this.villainAction = 'strike';
    this.villainActionTicks = 0;
    this.sound?.play('impact', { intensity: 0.9 });
    if (this.state.status !== 'ongoing') {
      this.finish();
      return;
    }
    this.setPhase('strike');
  }

  private afterHeroAction(): void {
    if (this.state.status !== 'ongoing') {
      this.finish();
      return;
    }
    this.setPhase('gap');
    this.emit();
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
      durationMs: Math.round(this.ticks * this.tickMs),
      replay: encodeReplay(this.replay),
      dodges: this.dodges,
      guards: this.guards,
      reflects: this.reflects,
      swaps: this.swaps,
    };
    this.banner = won ? 'VICTORY' : 'DEFEATED';
    this.heroAction = won ? 'charge' : 'ko';
    this.villainAction = won ? 'ko' : 'charge';
    this.heroActionTicks = 0;
    this.villainActionTicks = 0;
    if (won) {
      this.sound?.play('explosion', { intensity: 1 });
      this.vfx.shake(1.5);
      this.vfx.word(LIVE_VILLAIN_X, LIVE_GROUND_Y - 230, 'CRAAACK!');
    }
    this.setPhase('ended');
  }

  /** The finished run, or null while the fight is still going. */
  getResult(): LiveResult | null {
    return this.result;
  }

  /** The engine state behind the presentation. Read-only by convention. */
  get fight(): FightState {
    return this.state;
  }

  // --- Feedback ------------------------------------------------------------

  private present(events: readonly FightEvent[]): void {
    for (const event of events) {
      switch (event.type) {
        case 'damage_dealt': {
          const toVillain = event.target_id === this.state.villain.id;
          const hero = this.state.heroes.find((entry) => entry.id === event.target_id);
          const x = toVillain ? LIVE_VILLAIN_X : LIVE_HERO_X;
          const y = toVillain
            ? LIVE_GROUND_Y - 150
            : laneGroundY(hero?.lane ?? 1, this.rules.combat.defense.lanes) - 150;
          if (event.amount > 0) {
            this.vfx.damage(x, y, event.amount, { crit: event.crit });
            this.vfx.hitstop(event.crit);
            this.vfx.shake(event.crit ? 1.4 : 0.8);
            if (toVillain) {
              this.villainFlash = 1;
              this.villainAction = 'hit';
              this.villainActionTicks = 0;
            } else {
              this.heroFlash = 1;
              this.heroAction = 'hit';
              this.heroActionTicks = 0;
            }
            const word: OnomatopoeiaWord = event.crit ? 'CRAAACK!' : 'ZAP-POW!';
            this.vfx.word(x, y - 90, word);
          }
          if (event.blocked_by_shield > 0) {
            this.vfx.damage(x, y - 40, event.blocked_by_shield, { blocked: true });
          }
          if (toVillain && event.body_part !== undefined) {
            const part = findBodyPart(this.rules, event.body_part);
            this.pushLog(`AIMED — ${part.name} (${String(part.damage_pct)}%)`);
          }
          break;
        }
        case 'dodged':
          this.dodges += 1;
          this.vfx.word(LIVE_HERO_X, LIVE_GROUND_Y - 240, 'CLANG!');
          this.pushLog('DODGED');
          break;
        case 'guarded':
          this.pushLog(`GUARDED — ${String(event.amount)} absorbed`);
          break;
        case 'beam_fired':
          this.pushLog('GOLD BEAM');
          break;
        case 'beam_reflected':
          this.reflects += 1;
          this.vfx.word(LIVE_VILLAIN_X, LIVE_GROUND_Y - 260, 'CRAAACK!');
          this.pushLog(`REFLECT! — ${String(event.amount)} back`);
          break;
        case 'armor_broken':
          this.vfx.word(LIVE_VILLAIN_X, LIVE_GROUND_Y - 260, 'CRAAACK!');
          this.vfx.shake(1.6);
          this.pushLog('ARMOR BROKEN — the target is staggered');
          break;
        case 'overload_started':
          this.banner = `${this.state.villain.name} OVERLOADS`;
          this.pushLog('OVERLOAD — incoming damage is amplified');
          break;
        case 'healed':
          this.vfx.damage(LIVE_HERO_X, LIVE_GROUND_Y - 150, event.amount, { heal: true });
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
  view(): LiveView {
    const villain = this.state.villain;
    const threshold = this.rules.combat.turn_queue.ctb_threshold;
    const lanes = this.rules.combat.defense.lanes;
    const live = this.rules.timing.live;
    const stage = this.rules.timing.stage;
    const time = (this.ticks * this.tickMs) / 1000;
    const active = this.state.heroes[this.activeHeroIndex];
    const dashTicks = this.ticksOf(live.dash_ms);

    const heroes: HeroView[] = this.state.heroes.map((hero, index) => {
      const dash = this.dashes[index] ?? null;
      const progress = dash === null ? 1 : clamp01((this.ticks - dash.startedTick) / dashTicks);
      const lane = hero.lane ?? 1;
      return {
        index,
        id: hero.id,
        hero_id: hero.hero_id,
        name: hero.name,
        hp: hero.hp,
        max_hp: hero.max_hp,
        shield: hero.shield,
        energy: hero.energy,
        energy_max: this.rules.game.energy_max,
        lane,
        fromLane: dash === null ? lane : dash.from,
        dash: progress,
        guarding: hero.guarding,
        down: hero.hp <= 0,
        active: index === this.activeHeroIndex,
        charge_share: chargeShare(hero.charge, threshold),
        pose: {
          action: hero.hp <= 0 ? 'ko' : this.heroAction,
          progress: clamp01((this.heroActionTicks * this.tickMs) / stage.hero_strike_ms),
          time: time + index * 0.9,
          tier: hero.tier,
          flash: this.heroFlash,
        },
      };
    });

    const buttons: SkillButton[] = ABILITY_SLOTS.map((slot) => {
      const ability = this.abilityAt(this.activeHeroIndex, slot);
      return {
        slot,
        id: ability?.id ?? slot,
        name: ability?.name ?? slot,
        power_pct: ability?.power_pct ?? 0,
        energy_cost: ability?.energy_cost ?? 0,
        energy_gain: ability?.energy_gain ?? 0,
        break_pips: ability?.break_pips ?? 0,
        cooldown: active?.cooldowns[slot] ?? 0,
        enabled:
          this.phase === 'hero_ready' &&
          active !== undefined &&
          canUseAbility(active, slot, this.rules),
      };
    });

    const synergy = this.rules.synergies.find((entry) => canUseTeamUp(this.state, entry.id));

    return {
      phase: this.phase,
      turn: this.state.turn,
      lanes,
      heroes,
      activeHeroIndex: this.activeHeroIndex,
      villain: {
        id: villain.id,
        name: villain.name,
        hp: villain.hp,
        max_hp: villain.max_hp,
        armor_pips: villain.armor_pips,
        break_pips: villain.break_pips,
        rage: villain.rage,
        rage_max: this.rules.combat.rage.max,
        broken: isBroken(this.state),
        overloading: villain.overload_turns > 0,
        staggered: villain.stagger_turns > 0,
        charge_share: chargeShare(villain.charge, threshold),
        pose: {
          action: this.villainAction,
          progress: clamp01((this.villainActionTicks * this.tickMs) / stage.villain_strike_ms),
          time: time + 0.7,
          tier: 3,
          flash: this.villainFlash,
        },
      },
      buttons,
      queue: this.projectQueue(),
      telegraph: {
        active: this.phase === 'telegraph',
        lane: nextStrikeLane(this.state),
        beam: nextStrikeIsBeam(this.state),
        progress: clamp01((this.phaseTicks * this.tickMs) / live.telegraph_ms),
      },
      synergy: this.state.synergy_gauge,
      synergy_max: this.rules.combat.synergy.max,
      teamUpReady: synergy !== undefined,
      teamUpName: synergy?.name ?? null,
      swapReady: active !== undefined && canHotSwap(this.state, this.state.heroes[0]?.id ?? ''),
      parts: this.rules.combat.body_parts.parts.map((part) => ({
        id: part.id,
        name: part.name,
        region: part.region,
        damage_pct: part.damage_pct,
        extra_break_pips: part.extra_break_pips,
        selected: part.id === this.aimedPartId,
      })),
      banner: this.banner,
      log: this.log,
      status: this.state.status,
    };
  }

  private abilityAt(index: number, slot: AbilitySlot) {
    const hero: HeroCombatant | undefined = this.state.heroes[index];
    if (hero !== undefined) {
      return abilityFor(hero, slot, this.rules);
    }
    const heroId = this.heroSetup[index]?.hero_id;
    const definition: Hero | undefined =
      heroId === undefined ? undefined : findHero(this.rules, heroId);
    return definition?.kit[slot];
  }

  /** Project the next few turns, on a copy, so it can never change the fight. */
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
