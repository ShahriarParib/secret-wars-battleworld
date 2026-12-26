/**
 * Deterministic recording and playback for real-time duels.
 *
 * A replay is the setup, the number of ticks the fight ran for, and the ordered list of
 * decisions with the tick each was taken on. It stores no derived state — no hp, no
 * damage, no PRNG values — so running it re-derives everything through the same engine
 * code. A replay that reproduces the original fight is proof the engine is
 * deterministic; one that does not is a bug, not a rounding difference.
 *
 * The setup carries everything the engine needs to rebuild the opening state: the seed,
 * the hero and the tier it fights at, the side of the villain it entered from, the tools
 * it carried into the fight and the upgrades it owns. Every one of those changes what the
 * engine can derive, so every one of them is part of the wire format and the server
 * checks the whole setup against the match it opened.
 *
 * Playback feeds each tick's actions to `stepRt`, so the server reaches the same state
 * the client did by taking the same steps. Nothing here reads a clock or a global.
 */

import type { RtAction, RtHeroSetup, RtRecordedAction, RtState } from './realtimeEngine';
import { createRtFight, stepRt } from './realtimeEngine';
import type { AbilitySlot, GameRules } from './rules';
import { ABILITY_SLOTS } from './rules';

/** Wire-format version. Bump it whenever the encoding changes. */
export const RT_REPLAY_VERSION = 5;

/** Revision of the real-time engine, sent with every submission. */
export const RT_ENGINE_VERSION = '2.0.0';

/** Prefix of every encoded real-time replay. */
export const RT_REPLAY_PREFIX = 'swb-rt';

/** How many `|`-separated fields an encoded replay carries, prefix included. */
const HEADER_FIELDS = 8;

/** Thrown when a replay cannot be decoded or does not match the engine. */
export class RtReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RtReplayError';
  }
}

export interface RtReplaySetup {
  readonly contract_version: string;
  readonly villain_id: string;
  readonly difficulty_id: string;
  readonly seed: number;
  readonly heroes: readonly RtHeroSetup[];
}

export interface RtReplay {
  readonly version: number;
  readonly setup: RtReplaySetup;
  readonly ticks: number;
  readonly actions: readonly RtRecordedAction[];
}

export function createRtReplay(setup: RtReplaySetup): RtReplay {
  return { version: RT_REPLAY_VERSION, setup, ticks: 0, actions: [] };
}

/** Append one decision, stamping it with the tick it was taken on. */
export function appendRtAction(replay: RtReplay, tick: number, action: RtAction): RtReplay {
  if (tick < replay.ticks) {
    throw new RtReplayError(`action at tick ${String(tick)} precedes the replay's ${String(replay.ticks)}`);
  }
  return { ...replay, ticks: Math.max(replay.ticks, tick), actions: [...replay.actions, { tick, action }] };
}

/** Close a replay at the tick the fight ended on. */
export function finishRtReplay(replay: RtReplay, ticks: number): RtReplay {
  if (ticks < replay.ticks) {
    throw new RtReplayError('a replay cannot end before its last action');
  }
  return { ...replay, ticks };
}

/** The setup a state came from, ready to seed a replay. */
export function rtSetupFromState(
  rules: GameRules,
  state: RtState,
  heroes: readonly RtHeroSetup[],
): RtReplaySetup {
  return {
    contract_version: rules.contract_version,
    villain_id: state.villain_id,
    difficulty_id: state.difficulty_id,
    seed: state.seed,
    heroes,
  };
}

// --- Playback --------------------------------------------------------------

export interface RtReplayRun {
  readonly state: RtState;
  readonly events: readonly RtEvent[];
  /** The state after each tick, for frame-by-frame playback. */
  readonly frames: readonly RtState[];
}

import type { RtEvent } from './realtimeEngine';

/** Rebuild a fight from its replay. Throws when the replay does not match the engine. */
export function runRtReplay(rules: GameRules, replay: RtReplay): RtReplayRun {
  if (replay.version !== RT_REPLAY_VERSION) {
    throw new RtReplayError(`unsupported replay version ${String(replay.version)}`);
  }
  if (replay.setup.contract_version !== rules.contract_version) {
    throw new RtReplayError(
      `replay was recorded against contract ${replay.setup.contract_version}, engine has ${rules.contract_version}`,
    );
  }

  let state = createRtFight(
    rules,
    replay.setup.villain_id,
    replay.setup.heroes,
    replay.setup.difficulty_id,
    replay.setup.seed,
  );

  const events: RtEvent[] = [];
  const frames: RtState[] = [state];
  const byTick = new Map<number, RtAction[]>();
  for (const recorded of replay.actions) {
    const bucket = byTick.get(recorded.tick);
    if (bucket === undefined) {
      byTick.set(recorded.tick, [recorded.action]);
    } else {
      bucket.push(recorded.action);
    }
  }

  for (let tick = 0; tick < replay.ticks; tick += 1) {
    if (state.status !== 'ongoing') {
      throw new RtReplayError(`replay continues after the fight ${state.status}`);
    }
    const result = stepRt(state, byTick.get(tick) ?? []);
    state = result.state;
    events.push(...result.events);
    frames.push(state);
  }

  return { state, events, frames };
}

// --- Compact encoding ------------------------------------------------------

const SLOT_INDEX: Readonly<Record<AbilitySlot, number>> = { basic: 0, skill: 1, ult: 2 };

/**
 * Encode one hero setup as `hero:side:tier:tools:upgrades`.
 *
 * Tools and upgrades are `+`-joined id lists, so an empty list is an empty field and the
 * field count stays fixed whatever the hero carries.
 */
function encodeHero(hero: RtHeroSetup): string {
  const side = hero.side ?? 'left';
  const tools = (hero.tools ?? []).join('+');
  const upgrades = (hero.upgrades ?? []).join('+');
  const levels = ABILITY_SLOTS.map((slot) => String(hero.attack_levels?.[slot] ?? 1)).join('.');
  return `${hero.hero_id}:${side}:${String(hero.tier)}:${tools}:${upgrades}:${levels}`;
}

function decodeHero(entry: string): RtHeroSetup {
  const [heroId, side, tierText, toolsText, upgradesText, levelsText] = entry.split(':');
  const tier = Number(tierText);
  if (heroId === undefined || heroId.length === 0 || !Number.isInteger(tier)) {
    throw new RtReplayError(`bad hero entry ${entry}`);
  }
  if (side !== 'left' && side !== 'right') {
    throw new RtReplayError(`bad hero side in ${entry}`);
  }
  const levelValues = levelsText?.split('.').map(Number) ?? [];
  if (levelValues.length !== ABILITY_SLOTS.length || levelValues.some((level) => !Number.isInteger(level) || level < 1)) {
    throw new RtReplayError(`bad attack levels in ${entry}`);
  }
  return {
    hero_id: heroId,
    side,
    tier,
    tools: toolsText === undefined || toolsText.length === 0 ? [] : toolsText.split('+'),
    upgrades: upgradesText === undefined || upgradesText.length === 0 ? [] : upgradesText.split('+'),
    attack_levels: {
      basic: levelValues[0] ?? 1,
      skill: levelValues[1] ?? 1,
      ult: levelValues[2] ?? 1,
    },
  };
}

function encodeAction(action: RtAction): string {
  switch (action.kind) {
    case 'cast':
      return action.part === undefined
        ? `c${String(SLOT_INDEX[action.slot])}`
        : `c${String(SLOT_INDEX[action.slot])}:${action.part}`;
    case 'jump':
      return 'j';
    case 'crouch':
      return action.active ? 'k1' : 'k0';
    case 'tool':
      return `u${action.tool_id}`;
    case 'phase_complete':
      return 'p';
  }
}

function decodeAction(token: string): RtAction {
  if (token === 'p') {
    return { kind: 'phase_complete' };
  }
  if (token === 'j') {
    return { kind: 'jump' };
  }
  if (token === 'k1' || token === 'k0') {
    return { kind: 'crouch', active: token === 'k1' };
  }

  const cast = /^c([012])(?::([a-z][a-z0-9_]*))?$/.exec(token);
  if (cast !== null) {
    const slot = ABILITY_SLOTS[Number(cast[1])];
    if (slot === undefined) {
      throw new RtReplayError(`bad cast token ${token}`);
    }
    return cast[2] === undefined ? { kind: 'cast', slot } : { kind: 'cast', slot, part: cast[2] };
  }

  const tool = /^u([a-z][a-z0-9_]*)$/.exec(token);
  if (tool !== null) {
    return { kind: 'tool', tool_id: tool[1] ?? '' };
  }

  throw new RtReplayError(`bad action token ${token}`);
}

/** Encode a replay as one compact line. */
export function encodeRtReplay(replay: RtReplay): string {
  const heroes = replay.setup.heroes.map(encodeHero).join(',');
  const actions = replay.actions
    .map((recorded) => `${String(recorded.tick)}:${encodeAction(recorded.action)}`)
    .join(',');
  return [
    `${RT_REPLAY_PREFIX}/${String(replay.version)}`,
    replay.setup.contract_version,
    replay.setup.villain_id,
    replay.setup.difficulty_id,
    String(replay.setup.seed),
    heroes,
    String(replay.ticks),
    actions,
  ].join('|');
}

/** Decode a line produced by `encodeRtReplay`. */
export function decodeRtReplay(text: string): RtReplay {
  const parts = text.split('|');
  if (parts.length !== HEADER_FIELDS) {
    throw new RtReplayError(`expected ${String(HEADER_FIELDS)} fields, got ${String(parts.length)}`);
  }

  const [prefix, contractVersion, villainId, difficultyId, seedText, heroesText, ticksText, actionsText] =
    parts;
  if (prefix !== `${RT_REPLAY_PREFIX}/${String(RT_REPLAY_VERSION)}`) {
    throw new RtReplayError(`bad replay prefix ${String(prefix)}`);
  }
  if (
    contractVersion === undefined ||
    villainId === undefined ||
    difficultyId === undefined ||
    seedText === undefined ||
    heroesText === undefined ||
    ticksText === undefined ||
    actionsText === undefined
  ) {
    throw new RtReplayError('replay is missing a field');
  }

  const seed = Number(seedText);
  if (!Number.isInteger(seed)) {
    throw new RtReplayError(`bad seed ${seedText}`);
  }
  const ticks = Number(ticksText);
  if (!Number.isInteger(ticks) || ticks < 0) {
    throw new RtReplayError(`bad tick count ${ticksText}`);
  }

  const heroes = heroesText.split(',').map(decodeHero);

  const actions: RtRecordedAction[] =
    actionsText.length === 0
      ? []
      : actionsText.split(',').map((token) => {
          const split = token.indexOf(':');
          if (split < 1) {
            throw new RtReplayError(`bad action entry ${token}`);
          }
          const tick = Number(token.slice(0, split));
          if (!Number.isInteger(tick) || tick < 0) {
            throw new RtReplayError(`bad action tick ${token}`);
          }
          return { tick, action: decodeAction(token.slice(split + 1)) };
        });

  return {
    version: RT_REPLAY_VERSION,
    setup: {
      contract_version: contractVersion,
      villain_id: villainId,
      difficulty_id: difficultyId,
      seed,
      heroes,
    },
    ticks,
    actions,
  };
}

/**
 * FNV-1a over the encoded replay, as a uint32.
 *
 * Two runs of the same replay produce the same digest; any change to the setup or the
 * action list changes it.
 */
export function rtReplayDigest(replay: RtReplay): number {
  const text = encodeRtReplay(replay);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
