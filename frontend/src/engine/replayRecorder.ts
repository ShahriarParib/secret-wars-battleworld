/**
 * Deterministic replay recording and playback.
 *
 * A replay is the setup plus the ordered list of player decisions. It stores no derived
 * state: no HP, no damage, no PRNG values. Running it re-derives everything through the
 * same engine code, so a replay that reproduces the original fight is proof that the engine
 * is deterministic — and a replay that does not is a bug, not a rounding difference.
 *
 * Every turn-consuming action is replayed through `applyAction`, which advances the turn
 * queue first and then checks that the recorded actor is the one the queue produced. A
 * tampered or truncated replay therefore fails loudly instead of drifting.
 *
 * The wire format is a single compact line, so a replay fits in a URL or a small JSON
 * column. Nothing here reads a clock or a global.
 */

import type { FightEvent, FightState, FightResult } from './combatEngine';
import {
  advanceToNextActor,
  completePhaseTransition,
  createFight,
  performGuard,
  performHotSwap,
  performHeroAction,
  performLaneChange,
  performTeamUp,
  performVillainAction,
} from './combatEngine';
import type { HeroSetup } from './combatEngine';
import type { AbilitySlot, GameRules } from './rules';
import { ABILITY_SLOTS } from './rules';

/** Wire-format version. Bump it whenever the encoding changes. */
export const REPLAY_VERSION = 1;

/**
 * Revision of the engine that produced a replay, sent with every submission.
 *
 * The server stores it next to the run so a result can be traced to the client build that
 * claimed it. It is an identifier, not a rule: nothing in the contract or the server's
 * verification depends on its value.
 */
export const ENGINE_VERSION = '0.3.0';

/** Prefix of every encoded replay. */
export const REPLAY_PREFIX = 'swb-replay';

/** Thrown when a replay cannot be decoded or does not match the engine. */
export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayError';
  }
}

/** Everything needed to rebuild the opening fight state. */
export interface ReplaySetup {
  readonly contract_version: string;
  readonly villain_id: string;
  readonly difficulty_id: string;
  readonly seed: number;
  readonly heroes: readonly HeroSetup[];
}

/** One recorded decision. Hero indices refer to positions in `ReplaySetup.heroes`. */
export type ReplayAction =
  | {
      readonly kind: 'ability';
      readonly hero: number;
      readonly slot: AbilitySlot;
      /** The villain body part aimed at, or absent for an unaimed strike. */
      readonly part?: string;
    }
  | { readonly kind: 'team_up'; readonly hero: number; readonly synergy_id: string }
  | { readonly kind: 'lane'; readonly hero: number; readonly lane: number }
  | { readonly kind: 'guard'; readonly hero: number }
  | { readonly kind: 'swap'; readonly hero: number }
  | { readonly kind: 'villain' }
  | { readonly kind: 'phase_complete' };

export interface Replay {
  readonly version: number;
  readonly setup: ReplaySetup;
  readonly actions: readonly ReplayAction[];
}

/** An empty replay for a setup. */
export function createReplay(setup: ReplaySetup): Replay {
  return { version: REPLAY_VERSION, setup, actions: [] };
}

/** Append one action. Returns a new replay; the input is not mutated. */
export function appendAction(replay: Replay, action: ReplayAction): Replay {
  return { ...replay, actions: [...replay.actions, action] };
}

/** The setup of the fight a state came from, ready to seed a replay. */
export function setupFromState(
  rules: GameRules,
  state: FightState,
  heroes: readonly HeroSetup[],
): ReplaySetup {
  return {
    contract_version: rules.contract_version,
    villain_id: state.villain_id,
    difficulty_id: state.difficulty_id,
    seed: state.seed,
    heroes,
  };
}

// --- Applying actions ------------------------------------------------------

function heroIdAt(state: FightState, index: number): string {
  const hero = state.heroes[index];
  if (hero === undefined) {
    throw new ReplayError(`no hero at index ${index}`);
  }
  return hero.id;
}

/**
 * Apply one action to a fight state.
 *
 * Turn-consuming actions advance the CTB queue first and verify that the queue picked the
 * recorded actor. Team-Ups and phase-transition completions are interrupts: they resolve
 * against the state as it stands and leave the queue untouched.
 */
export function applyAction(state: FightState, action: ReplayAction): FightResult {
  switch (action.kind) {
    case 'phase_complete':
      return { state: completePhaseTransition(state), events: [] };

    case 'team_up':
      return performTeamUp(state, action.synergy_id, heroIdAt(state, action.hero));

    case 'lane':
      return performLaneChange(state, heroIdAt(state, action.hero), action.lane);

    case 'guard':
      return performGuard(state, heroIdAt(state, action.hero));

    case 'swap':
      return performHotSwap(state, heroIdAt(state, action.hero));

    case 'ability': {
      const advanced = advanceToNextActor(state);
      const heroId = heroIdAt(advanced.state, action.hero);
      if (advanced.actorId !== heroId) {
        throw new ReplayError(`turn queue picked ${advanced.actorId}, replay expected ${heroId}`);
      }
      return performHeroAction(advanced.state, heroId, action.slot, action.part);
    }

    case 'villain': {
      const advanced = advanceToNextActor(state);
      if (advanced.actorId !== advanced.state.villain.id) {
        throw new ReplayError(
          `turn queue picked ${advanced.actorId}, replay expected ${advanced.state.villain.id}`,
        );
      }
      return performVillainAction(advanced.state);
    }
  }
}

export interface ReplayRun {
  readonly state: FightState;
  readonly events: readonly FightEvent[];
  /** The state after each action, for frame-by-frame playback. */
  readonly frames: readonly FightState[];
}

/** Rebuild a fight from its replay. Throws when the replay does not match the engine. */
export function runReplay(rules: GameRules, replay: Replay): ReplayRun {
  if (replay.version !== REPLAY_VERSION) {
    throw new ReplayError(`unsupported replay version ${replay.version}`);
  }
  if (replay.setup.contract_version !== rules.contract_version) {
    throw new ReplayError(
      `replay was recorded against contract ${replay.setup.contract_version}, engine has ${rules.contract_version}`,
    );
  }

  let state = createFight(
    rules,
    replay.setup.villain_id,
    replay.setup.heroes,
    replay.setup.difficulty_id,
    replay.setup.seed,
  );

  const events: FightEvent[] = [];
  const frames: FightState[] = [state];

  for (const action of replay.actions) {
    if (state.status !== 'ongoing') {
      throw new ReplayError(`replay continues after the fight ${state.status}`);
    }
    const result = applyAction(state, action);
    state = result.state;
    events.push(...result.events);
    frames.push(state);
  }

  return { state, events, frames };
}

// --- Compact encoding ------------------------------------------------------

const SLOT_INDEX: Readonly<Record<AbilitySlot, number>> = { basic: 0, skill: 1, ult: 2 };

function encodeAction(action: ReplayAction): string {
  switch (action.kind) {
    case 'ability':
      // The part is a suffix, so a token without one is exactly the pre-aiming shape.
      return action.part === undefined
        ? `a${action.hero}${SLOT_INDEX[action.slot]}`
        : `a${action.hero}${SLOT_INDEX[action.slot]}:${action.part}`;
    case 'team_up':
      return `t${action.hero}:${action.synergy_id}`;
    case 'lane':
      return `l${action.hero}:${action.lane}`;
    case 'guard':
      return `g${action.hero}`;
    case 'swap':
      return `s${action.hero}`;
    case 'villain':
      return 'v';
    case 'phase_complete':
      return 'p';
  }
}

function decodeAction(token: string): ReplayAction {
  if (token === 'v') {
    return { kind: 'villain' };
  }
  if (token === 'p') {
    return { kind: 'phase_complete' };
  }

  const ability = /^a(\d+)([012])(?::([a-z][a-z0-9_]*))?$/.exec(token);
  if (ability !== null) {
    const slot = ABILITY_SLOTS[Number(ability[2])];
    if (slot === undefined) {
      throw new ReplayError(`bad ability token ${token}`);
    }
    return ability[3] === undefined
      ? { kind: 'ability', hero: Number(ability[1]), slot }
      : { kind: 'ability', hero: Number(ability[1]), slot, part: ability[3] };
  }

  const teamUp = /^t(\d+):([a-z0-9_]+)$/.exec(token);
  if (teamUp !== null) {
    return { kind: 'team_up', hero: Number(teamUp[1]), synergy_id: teamUp[2] ?? '' };
  }

  const lane = /^l(\d+):(\d+)$/.exec(token);
  if (lane !== null) {
    return { kind: 'lane', hero: Number(lane[1]), lane: Number(lane[2]) };
  }

  const guard = /^g(\d+)$/.exec(token);
  if (guard !== null) {
    return { kind: 'guard', hero: Number(guard[1]) };
  }

  const swap = /^s(\d+)$/.exec(token);
  if (swap !== null) {
    return { kind: 'swap', hero: Number(swap[1]) };
  }

  throw new ReplayError(`bad action token ${token}`);
}

/** Encode a replay as one compact line. */
export function encodeReplay(replay: Replay): string {
  const heroes = replay.setup.heroes.map((hero) => `${hero.hero_id}:${hero.tier}`).join(',');
  const actions = replay.actions.map(encodeAction).join(',');
  return [
    `${REPLAY_PREFIX}/${replay.version}`,
    replay.setup.contract_version,
    replay.setup.villain_id,
    replay.setup.difficulty_id,
    String(replay.setup.seed),
    heroes,
    actions,
  ].join('|');
}

/** Decode a line produced by `encodeReplay`. */
export function decodeReplay(text: string): Replay {
  const parts = text.split('|');
  if (parts.length !== 7) {
    throw new ReplayError(`expected 7 fields, got ${parts.length}`);
  }

  const [prefix, contractVersion, villainId, difficultyId, seedText, heroesText, actionsText] = parts;
  if (prefix !== `${REPLAY_PREFIX}/${REPLAY_VERSION}`) {
    throw new ReplayError(`bad replay prefix ${String(prefix)}`);
  }
  if (
    contractVersion === undefined ||
    villainId === undefined ||
    difficultyId === undefined ||
    seedText === undefined ||
    heroesText === undefined ||
    actionsText === undefined
  ) {
    throw new ReplayError('replay is missing a field');
  }

  const seed = Number(seedText);
  if (!Number.isInteger(seed)) {
    throw new ReplayError(`bad seed ${seedText}`);
  }

  const heroes = heroesText.split(',').map((entry) => {
    const [heroId, tierText] = entry.split(':');
    const tier = Number(tierText);
    if (heroId === undefined || heroId.length === 0 || !Number.isInteger(tier)) {
      throw new ReplayError(`bad hero entry ${entry}`);
    }
    return { hero_id: heroId, tier };
  });

  const actions = actionsText.length === 0 ? [] : actionsText.split(',').map(decodeAction);

  return {
    version: REPLAY_VERSION,
    setup: {
      contract_version: contractVersion,
      villain_id: villainId,
      difficulty_id: difficultyId,
      seed,
      heroes,
    },
    actions,
  };
}

/**
 * FNV-1a over the encoded replay, as a uint32.
 *
 * Two runs of the same replay produce the same digest; any change to the setup or the
 * action list changes it. Used to compare a re-run against the original without shipping
 * the whole event log.
 */
export function replayDigest(replay: Replay): number {
  const text = encodeReplay(replay);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
