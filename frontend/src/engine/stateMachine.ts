/**
 * The game's screen flow, as an explicit finite state machine.
 *
 * Every screen is a state and every legal move between screens is a transition listed here.
 * Nothing else may change the current screen: a component asks to transition and gets either
 * the next state or an error. That keeps "can I get from the title to the leaderboard, and
 * can I reach Doomstadt before beating the barons?" answerable by reading one table.
 *
 * The machine is pure. It holds no timers, reads no clock and touches no DOM, so the whole
 * flow is unit-testable in Node.
 */

import type { GameRules } from './rules';
import { isDoomstadtUnlocked } from './rules';

/** Every screen the game can be on. */
export type GameStateId =
  | 'TITLE'
  | 'BATTLEWORLD'
  | 'HERO_SELECT'
  | 'HERO_CARD'
  | 'TASK_GAME'
  | 'TRIAL'
  | 'BATTLE_INTRO'
  | 'FIGHT'
  | 'RESULT'
  | 'REPLAY'
  | 'STORE'
  | 'LEADERBOARD';

/** All states, in flow order. */
export const GAME_STATES: readonly GameStateId[] = [
  'TITLE',
  'BATTLEWORLD',
  'HERO_SELECT',
  'HERO_CARD',
  'TASK_GAME',
  'TRIAL',
  'BATTLE_INTRO',
  'FIGHT',
  'RESULT',
  'REPLAY',
  'STORE',
  'LEADERBOARD',
];

/** Every event the machine accepts. */
export type GameEvent =
  | { readonly type: 'START' }
  | { readonly type: 'BATTLE_SELECTED'; readonly villain_id: string }
  | { readonly type: 'HERO_SELECTED'; readonly hero_id: string }
  | { readonly type: 'TASK_SELECTED'; readonly task_id: string }
  | { readonly type: 'TASK_DONE' }
  | { readonly type: 'CARD_CONFIRMED' }
  | { readonly type: 'TRIAL_SELECTED'; readonly trial_id: string }
  | { readonly type: 'TRIAL_DONE' }
  | { readonly type: 'INTRO_DONE' }
  | { readonly type: 'FIGHT_ENDED' }
  | { readonly type: 'WATCH_REPLAY' }
  | { readonly type: 'REPLAY_DONE' }
  | { readonly type: 'SHOW_LEADERBOARD' }
  | { readonly type: 'SHOW_STORE' }
  | { readonly type: 'BACK_TO_CARD' }
  | { readonly type: 'BACK_TO_TITLE' }
  | { readonly type: 'BACK_TO_MAP' }
  | { readonly type: 'BACK' }
  | { readonly type: 'FIGHT_ABORTED' };

export type TransitionResult =
  | { readonly ok: true; readonly state: GameStateId }
  | { readonly ok: false; readonly reason: string };

/** What the machine tracks between transitions. */
export interface GameContext {
  readonly rules: GameRules;
  readonly defeated_baron_ids: readonly string[];
  /** Development-only override supplied by the server; never inferred from progress. */
  readonly demo_unlock_all_domains: boolean;
  readonly selected_villain_id: string | null;
  /** The one hero the player took into the domain, or null outside a run. */
  readonly selected_hero_id: string | null;
  /** The task whose dedicated game is open, or null outside one. */
  readonly selected_task_id: string | null;
  /** The trial the player is inside, or null outside one. */
  readonly selected_trial_id: string | null;
}

export interface GameMachine {
  readonly state: GameStateId;
  readonly context: GameContext;
  readonly history: readonly GameStateId[];
}

/** Thrown by `transition` when an event is not legal in the current state. */
export class InvalidTransitionError extends Error {
  constructor(
    readonly from: GameStateId,
    readonly event: GameEvent['type'],
    readonly reason: string,
  ) {
    super(`cannot ${event} from ${from}: ${reason}`);
    this.name = 'InvalidTransitionError';
  }
}

/** The Doomstadt gate message, for UI that needs to explain the lock. */
export function doomstadtLockMessage(rules: GameRules): string {
  return rules.gates.doomstadt.locked_message;
}

/** Build the machine at the title screen. */
export function createGameMachine(
  rules: GameRules,
  defeatedBaronIds: readonly string[] = [],
  demoUnlockAllDomains = false,
): GameMachine {
  return {
    state: 'TITLE',
    context: {
      rules,
      defeated_baron_ids: [...defeatedBaronIds],
      demo_unlock_all_domains: demoUnlockAllDomains,
      selected_villain_id: null,
      selected_hero_id: null,
      selected_task_id: null,
      selected_trial_id: null,
    },
    history: ['TITLE'],
  };
}

/** The Doom boss id, i.e. the villain Doomstadt gates. */
export function doomId(rules: GameRules): string {
  const doom = rules.villains.find((villain) => !villain.baron);
  if (doom === undefined) {
    throw new Error('contract has no non-baron boss');
  }
  return doom.id;
}

/** Whether `villainId` may be selected with the barons defeated so far. */
export function canSelectVillain(
  context: GameContext,
  villainId: string,
): TransitionResult {
  if (!context.rules.villains.some((villain) => villain.id === villainId)) {
    return { ok: false, reason: `unknown villain ${villainId}` };
  }
  if (villainId !== doomId(context.rules)) {
    return { ok: true, state: 'HERO_SELECT' };
  }
  if (
    context.demo_unlock_all_domains ||
    isDoomstadtUnlocked(context.rules, context.defeated_baron_ids)
  ) {
    return { ok: true, state: 'HERO_SELECT' };
  }
  return { ok: false, reason: doomstadtLockMessage(context.rules) };
}

/** Whether `heroId` may be taken into the selected domain. */
export function canSelectHero(context: GameContext, heroId: string): TransitionResult {
  if (!context.rules.heroes.some((hero) => hero.id === heroId)) {
    return { ok: false, reason: `unknown hero ${heroId}` };
  }
  return { ok: true, state: 'HERO_CARD' };
}

/** Record a defeated baron, so Doomstadt unlocks once all of them have fallen. */
export function recordBaronDefeat(machine: GameMachine, villainId: string): GameMachine {
  const { rules } = machine.context;
  const isBaron = rules.villains.some((villain) => villain.id === villainId && villain.baron);
  if (!isBaron) {
    return machine;
  }
  if (machine.context.defeated_baron_ids.includes(villainId)) {
    return machine;
  }
  return {
    ...machine,
    context: {
      ...machine.context,
      defeated_baron_ids: [...machine.context.defeated_baron_ids, villainId],
    },
  };
}

/** The plain edges: events that need no gate check. */
function plainNext(state: GameStateId, event: GameEvent): GameStateId | undefined {
  const key = `${state}::${event.type}`;
  switch (key) {
    case 'TITLE::START':
      return 'BATTLEWORLD';
    case 'TITLE::SHOW_LEADERBOARD':
      return 'LEADERBOARD';
    case 'BATTLEWORLD::BACK':
      return 'TITLE';
    case 'BATTLEWORLD::SHOW_LEADERBOARD':
      return 'LEADERBOARD';
    case 'HERO_SELECT::BACK':
      return 'BATTLEWORLD';
    case 'HERO_CARD::BACK':
      return 'HERO_SELECT';
    case 'HERO_CARD::CARD_CONFIRMED':
      return 'BATTLE_INTRO';
    case 'HERO_CARD::TASK_SELECTED':
      return 'TASK_GAME';
    case 'TASK_GAME::TASK_DONE':
      return 'HERO_CARD';
    case 'TASK_GAME::BACK':
      return 'HERO_CARD';
    case 'BATTLEWORLD::TRIAL_SELECTED':
      return 'TRIAL';
    case 'TRIAL::TRIAL_DONE':
      return 'BATTLEWORLD';
    case 'TRIAL::BACK':
      return 'BATTLEWORLD';
    case 'BATTLE_INTRO::INTRO_DONE':
      return 'FIGHT';
    case 'BATTLE_INTRO::BACK':
      return 'BATTLEWORLD';
    case 'FIGHT::FIGHT_ENDED':
      return 'RESULT';
    case 'FIGHT::FIGHT_ABORTED':
      return 'BATTLEWORLD';
    case 'RESULT::WATCH_REPLAY':
      return 'REPLAY';
    case 'RESULT::BACK':
      return 'BATTLEWORLD';
    case 'RESULT::SHOW_LEADERBOARD':
      return 'LEADERBOARD';
    case 'REPLAY::REPLAY_DONE':
      return 'RESULT';
    case 'REPLAY::BACK':
      return 'RESULT';
    // The store is opened from the map or from a hero card. It returns to the map, or to
    // the hero card it was opened from when the application says so.
    case 'BATTLEWORLD::SHOW_STORE':
      return 'STORE';
    case 'HERO_CARD::SHOW_STORE':
      return 'STORE';
    case 'STORE::BACK':
      return 'BATTLEWORLD';
    case 'STORE::BACK_TO_CARD':
      return 'HERO_CARD';
    case 'LEADERBOARD::BACK':
      return 'TITLE';
    case 'LEADERBOARD::BACK_TO_TITLE':
      return 'TITLE';
    // The board can be opened from the title or from the map. `BACK` and `BACK_TO_TITLE`
    // always land on the title; `BACK_TO_MAP` is the one edge that returns to the map, and
    // the app only sends it for a board that was opened there.
    case 'LEADERBOARD::BACK_TO_MAP':
      return 'BATTLEWORLD';
    default:
      return undefined;
  }
}

/**
 * Apply an event, returning the next machine.
 *
 * @throws {InvalidTransitionError} when the event is not legal in the current state.
 */
export function transition(machine: GameMachine, event: GameEvent): GameMachine {
  if (machine.state === 'BATTLEWORLD' && event.type === 'BATTLE_SELECTED') {
    const allowed = canSelectVillain(machine.context, event.villain_id);
    if (!allowed.ok) {
      throw new InvalidTransitionError(machine.state, event.type, allowed.reason);
    }
    return {
      state: 'HERO_SELECT',
      context: {
        ...machine.context,
        selected_villain_id: event.villain_id,
        selected_hero_id: null,
      },
      history: [...machine.history, 'HERO_SELECT'],
    };
  }

  if (machine.state === 'HERO_SELECT' && event.type === 'HERO_SELECTED') {
    const allowed = canSelectHero(machine.context, event.hero_id);
    if (!allowed.ok) {
      throw new InvalidTransitionError(machine.state, event.type, allowed.reason);
    }
    return {
      state: 'HERO_CARD',
      context: { ...machine.context, selected_hero_id: event.hero_id },
      history: [...machine.history, 'HERO_CARD'],
    };
  }

  const next = plainNext(machine.state, event);
  if (next === undefined) {
    throw new InvalidTransitionError(machine.state, event.type, 'not a legal transition');
  }
  return {
    ...machine,
    state: next,
    context:
      event.type === 'TRIAL_SELECTED'
        ? { ...machine.context, selected_trial_id: event.trial_id }
        : event.type === 'TASK_SELECTED'
          ? { ...machine.context, selected_task_id: event.task_id }
          : machine.context,
    history: [...machine.history, next],
  };
}

/** Like `transition`, but returns a result instead of throwing. */
export function tryTransition(machine: GameMachine, event: GameEvent): TransitionResult {
  try {
    return { ok: true, state: transition(machine, event).state };
  } catch (error) {
    if (error instanceof InvalidTransitionError) {
      return { ok: false, reason: error.reason };
    }
    throw error;
  }
}

/**
 * Whether `target` is reachable from `from` by any sequence of events.
 *
 * Used to prove the flow is finite and connected: every screen must be reachable from the
 * title, and no screen may loop back into the fight without going through a selection.
 */
export function isReachable(from: GameStateId, target: GameStateId): boolean {
  if (from === target) {
    return true;
  }
  const seen = new Set<GameStateId>([from]);
  const queue: GameStateId[] = [from];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    for (const event of ALL_EVENTS) {
      const next = plainNext(current, event);
      if (next === undefined || seen.has(next)) {
        continue;
      }
      if (next === target) {
        return true;
      }
      seen.add(next);
      queue.push(next);
    }

    // BATTLE_SELECTED and HERO_SELECTED are gated, so they have no plain edge. For
    // reachability it is enough that some baron and some hero are always selectable.
    if (current === 'BATTLEWORLD' && !seen.has('HERO_SELECT')) {
      if (target === 'HERO_SELECT') {
        return true;
      }
      seen.add('HERO_SELECT');
      queue.push('HERO_SELECT');
    }
    if (current === 'HERO_SELECT' && !seen.has('HERO_CARD')) {
      if (target === 'HERO_CARD') {
        return true;
      }
      seen.add('HERO_CARD');
      queue.push('HERO_CARD');
    }
  }
  return false;
}

/** Every event type, with the least context a reachability check needs. */
const ALL_EVENTS: readonly GameEvent[] = [
  { type: 'START' },
  { type: 'CARD_CONFIRMED' },
  { type: 'TASK_SELECTED', task_id: '' },
  { type: 'TASK_DONE' },
  { type: 'TRIAL_SELECTED', trial_id: '' },
  { type: 'TRIAL_DONE' },
  { type: 'INTRO_DONE' },
  { type: 'FIGHT_ENDED' },
  { type: 'WATCH_REPLAY' },
  { type: 'REPLAY_DONE' },
  { type: 'SHOW_LEADERBOARD' },
  { type: 'SHOW_STORE' },
  { type: 'BACK_TO_CARD' },
  { type: 'BACK_TO_TITLE' },
  { type: 'BACK_TO_MAP' },
  { type: 'BACK' },
  { type: 'FIGHT_ABORTED' },
];
