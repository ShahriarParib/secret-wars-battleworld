/**
 * Typed API client for the Battleworld backend.
 *
 * Three jobs:
 *
 * 1. Speak the v1 endpoints with types that match the FastAPI response models, and
 *    validate what comes back — an untyped `any` from a network response is exactly the
 *    kind of drift this project forbids.
 * 2. Keep the game playable with no backend. Every read falls back to a `localStorage`
 *    snapshot and every write records a local one, so a static build or an offline
 *    player still gets a leaderboard and a profile. The UI is told which mode it is in
 *    rather than having to guess.
 * 3. Never throw for a network problem. Callers get a `Result` describing what happened.
 *
 * Nothing here decides a score. A local entry is marked `local: true` and the UI labels
 * it as unverified; only the server's recomputed result is ever ranked.
 */

import type { Progression } from '../engine/progression';
import type { Rank } from '../engine/rules';

// --- Wire types ------------------------------------------------------------

export interface RegisterRequest {
  readonly display_name: string;
}

export interface RegisterResponse {
  readonly player_id: string;
  readonly display_name: string;
  readonly token: string;
}

export interface MeResponse {
  readonly player_id: string;
  readonly display_name: string;
  readonly is_banned: boolean;
}

export interface HeroSetupWire {
  readonly hero_id: string;
  readonly tier: number;
  /** Which side of the villain the hero enters from. Defaults to the contract's side. */
  readonly side?: 'left' | 'right';
  /** Consumable tools carried into the fight. */
  readonly tools?: readonly string[];
  /** Permanent upgrades the hero owns. The server checks these against its own profile. */
  readonly upgrades?: readonly string[];
  /** Claimed attack levels in basic, skill, ult order. */
  readonly attack_levels?: readonly [number, number, number];
}

export interface StartMatchRequest {
  readonly villain_id: string;
  readonly difficulty_id: string;
  readonly heroes: readonly HeroSetupWire[];
}

export interface StartMatchResponse {
  readonly match_id: string;
  readonly seed: number;
  readonly rules_version: string;
  readonly session_token: string;
  readonly expires_at: string;
}

export interface FinishMatchRequest {
  readonly session_token: string;
  readonly replay: string;
  readonly engine_version: string;
  readonly claimed_score: number;
  readonly claimed_rank: string;
  readonly claimed_turns: number;
  readonly claimed_duration_ms: number;
}

export interface FinishMatchResponse {
  readonly match_id: string;
  readonly verification_status: string;
  readonly score: number | null;
  readonly rank: string | null;
  readonly turns_taken: number | null;
  readonly flag_reasons: readonly string[];
}

/** The server's revision-guarded progression document. */
export interface ProgressionResponse {
  readonly revision: number;
  readonly progression: Progression;
  readonly barons_defeated: readonly string[];
  /** Development-only server override for the Doomstadt gate. */
  readonly demo_unlock_all_domains: boolean;
}

/** What the server paid for a verified real-time fight. */
export interface RtFinishMatchResponse extends FinishMatchResponse {
  readonly progression: Progression | null;
  readonly progression_revision: number | null;
  readonly reward: {
    readonly coins: number;
    readonly points: number;
    readonly completed_tasks: readonly string[];
    readonly round_cleared?: boolean;
  } | null;
  readonly barons_defeated: readonly string[];
}

export interface StartTaskGameResponse {
  readonly game_id: string;
  readonly seed: number;
  readonly session_token: string;
}

export interface FinishTaskGameResponse {
  readonly completed: boolean;
  readonly score: number;
  readonly rank: string;
  readonly revision: number;
  readonly progression: Progression;
  readonly reward: {
    readonly coins: number;
    readonly points: number;
    readonly completed_tasks: readonly string[];
    readonly round_cleared: boolean;
  };
}

export interface LeaderboardEntry {
  readonly position: number;
  readonly match_id: string;
  readonly player_id: string;
  readonly display_name: string;
  readonly score: number;
  readonly rank: string;
  readonly turns_taken: number;
  readonly clear_ms: number;
  /** True for a locally recorded run that no server has verified. */
  readonly local: boolean;
}

export interface LeaderboardPage {
  readonly villain_id: string;
  readonly difficulty_id: string;
  readonly entries: readonly LeaderboardEntry[];
}

/** One board update pushed over SSE. */
export interface LeaderboardUpdate {
  readonly match_id: string;
  readonly villain_id: string;
  readonly difficulty_id: string;
  readonly score: number;
  readonly rank: string;
}

/** What the client knows about the player. */
export interface Profile {
  readonly player_id: string;
  readonly display_name: string;
  readonly token: string;
  /** False for an offline profile that no server knows about. */
  readonly online: boolean;
}

/** Every outcome a call can have, without exceptions for network conditions. */
export type ApiResult<T> =
  | { readonly ok: true; readonly value: T; readonly offline: boolean }
  | { readonly ok: false; readonly error: string; readonly status: number | null };

// --- Storage ---------------------------------------------------------------

/** The slice of `Storage` this module uses, so tests can inject a fake. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** `localStorage` when the host has it and it is usable, otherwise an in-memory stand-in. */
export function defaultStore(): KeyValueStore {
  try {
    if (typeof localStorage === 'undefined') {
      throw new Error('no localStorage');
    }
    const probe = '__swb_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    const memory = new Map<string, string>();
    return {
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => {
        memory.set(key, value);
      },
      removeItem: (key) => {
        memory.delete(key);
      },
    };
  }
}

const PROFILE_KEY = 'swb.profile.v1';
const BOARD_KEY = 'swb.leaderboard.v1';

function readJson(store: KeyValueStore, key: string): unknown {
  const raw = store.getItem(key);
  if (raw === null) {
    return null;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function writeJson(store: KeyValueStore, key: string, value: unknown): void {
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    // A full or read-only store costs the offline cache, not the session.
  }
}

// --- Validation ------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isNumber(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value);
}

/**
 * Parse a leaderboard row.
 *
 * A server row never carries `local`, so it defaults to false. A row read back out of the
 * local cache does, and losing that flag would show an unverified run as verified, so
 * `fromCache` lets the stored flag through.
 */
export function parseLeaderboardEntry(raw: unknown, fromCache = false): LeaderboardEntry | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { position, match_id, player_id, display_name, score, rank, turns_taken, clear_ms } = raw;
  if (
    !isNumber(position) ||
    !isString(match_id) ||
    !isString(player_id) ||
    !isString(display_name) ||
    !isNumber(score) ||
    !isString(rank) ||
    !isNumber(turns_taken) ||
    !isNumber(clear_ms)
  ) {
    return null;
  }
  return {
    position,
    match_id,
    player_id,
    display_name,
    score,
    rank,
    turns_taken,
    clear_ms,
    local: fromCache && raw['local'] === true,
  };
}

function parseLeaderboardPage(raw: unknown, villainId: string, difficultyId: string): LeaderboardPage | null {
  if (!isRecord(raw) || !Array.isArray(raw['entries'])) {
    return null;
  }
  const entries: LeaderboardEntry[] = [];
  for (const item of raw['entries']) {
    const entry = parseLeaderboardEntry(item);
    if (entry !== null) {
      entries.push(entry);
    }
  }
  return { villain_id: villainId, difficulty_id: difficultyId, entries };
}

function parseRegister(raw: unknown): RegisterResponse | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { player_id, display_name, token } = raw;
  return isString(player_id) && isString(display_name) && isString(token)
    ? { player_id, display_name, token }
    : null;
}

function parseMe(raw: unknown): MeResponse | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { player_id, display_name, is_banned } = raw;
  return isString(player_id) && isString(display_name) && typeof is_banned === 'boolean'
    ? { player_id, display_name, is_banned }
    : null;
}

function parseStartMatch(raw: unknown): StartMatchResponse | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { match_id, seed, rules_version, session_token, expires_at } = raw;
  return isString(match_id) &&
    isNumber(seed) &&
    isString(rules_version) &&
    isString(session_token) &&
    isString(expires_at)
    ? { match_id, seed, rules_version, session_token, expires_at }
    : null;
}

function parseFinishMatch(raw: unknown): FinishMatchResponse | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { match_id, verification_status, score, rank, turns_taken, flag_reasons } = raw;
  if (
    !isString(match_id) ||
    !isString(verification_status) ||
    !isNullableNumber(score) ||
    !isNullableString(rank) ||
    !isNullableNumber(turns_taken) ||
    !Array.isArray(flag_reasons)
  ) {
    return null;
  }
  return {
    match_id,
    verification_status,
    score,
    rank,
    turns_taken,
    flag_reasons: flag_reasons.filter(isString),
  };
}

function parseProgressionResponse(raw: unknown): ProgressionResponse | null {
  if (!isRecord(raw) || !isNumber(raw['revision']) || !isRecord(raw['profile'])) {
    return null;
  }
  const defeated = raw['barons_defeated'];
  if (defeated !== undefined && !Array.isArray(defeated)) {
    return null;
  }
  return {
    revision: raw['revision'],
    progression: raw['profile'] as unknown as Progression,
    barons_defeated: Array.isArray(defeated) ? defeated.filter(isString) : [],
    demo_unlock_all_domains: raw['demo_unlock_all_domains'] === true,
  };
}

function parseRtFinishMatch(raw: unknown): RtFinishMatchResponse | null {
  const base = parseFinishMatch(raw);
  if (base === null || !isRecord(raw)) {
    return null;
  }
  const progression = raw['progression'];
  const revision = raw['progression_revision'];
  const reward = raw['reward'];
  const defeated = raw['barons_defeated'];
  if (
    (progression !== null && !isRecord(progression)) ||
    (revision !== null && !isNumber(revision)) ||
    (defeated !== undefined && !Array.isArray(defeated))
  ) {
    return null;
  }
  let parsedReward: RtFinishMatchResponse['reward'] = null;
  if (reward !== null) {
    if (
      !isRecord(reward) ||
      !isNumber(reward['coins']) ||
      !isNumber(reward['points']) ||
      !Array.isArray(reward['completed_tasks'])
    ) {
      return null;
    }
    parsedReward = {
      coins: reward['coins'],
      points: reward['points'],
      completed_tasks: reward['completed_tasks'].filter(isString),
      round_cleared: reward['round_cleared'] === true,
    };
  }
  return {
    ...base,
    progression: progression === null ? null : (progression as unknown as Progression),
    progression_revision: revision === null ? null : revision,
    reward: parsedReward,
    barons_defeated: Array.isArray(defeated) ? defeated.filter(isString) : [],
  };
}

function parseStartTaskGame(raw: unknown): StartTaskGameResponse | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { game_id, seed, session_token } = raw;
  return isString(game_id) && isNumber(seed) && isString(session_token)
    ? { game_id, seed, session_token }
    : null;
}

function parseFinishTaskGame(raw: unknown): FinishTaskGameResponse | null {
  if (!isRecord(raw) || !isRecord(raw['reward']) || !isRecord(raw['profile'])) {
    return null;
  }
  const reward = raw['reward'];
  const completed = raw['completed'];
  const score = raw['score'];
  const rank = raw['rank'];
  const revision = raw['revision'];
  if (
    typeof completed !== 'boolean' ||
    !isNumber(score) ||
    !isString(rank) ||
    !isNumber(revision) ||
    !isNumber(reward['coins']) ||
    !isNumber(reward['points']) ||
    !Array.isArray(reward['completed_tasks'])
  ) {
    return null;
  }
  return {
    completed,
    score,
    rank,
    revision,
    progression: raw['profile'] as unknown as Progression,
    reward: {
      coins: reward['coins'],
      points: reward['points'],
      completed_tasks: reward['completed_tasks'].filter(isString),
      round_cleared: reward['round_cleared'] === true,
    },
  };
}

// --- Client ----------------------------------------------------------------

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly store?: KeyValueStore;
  readonly fetchImpl?: typeof fetch;
  /** Injected so an offline profile's id is stable in tests. */
  readonly makeId?: () => string;
}

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `local-${String(Date.now())}-${String(Math.floor(Math.random() * 1e9))}`;
}

/** Error carrying the HTTP status, so a 401 can be told from a 500. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Resolve the API base: the build-time variable, else same-origin `/api`. */
export function resolveBaseUrl(configured?: string): string {
  const fromEnv = import.meta.env.VITE_API_BASE_URL as string | undefined;
  const base = configured ?? fromEnv ?? '/api';
  return base.endsWith('/') ? base.slice(0, -1) : base;
}

export class ApiClient {
  readonly baseUrl: string;
  private readonly store: KeyValueStore;
  private readonly fetchImpl: typeof fetch;
  private readonly makeId: () => string;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = resolveBaseUrl(options.baseUrl);
    this.store = options.store ?? defaultStore();
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.makeId = options.makeId ?? randomId;
  }

  /** The stored profile, or null. */
  profile(): Profile | null {
    const raw = readJson(this.store, PROFILE_KEY);
    if (!isRecord(raw)) {
      return null;
    }
    const { player_id, display_name, token, online } = raw;
    if (!isString(player_id) || !isString(display_name) || !isString(token)) {
      return null;
    }
    return { player_id, display_name, token, online: online === true };
  }

  /** Replace the stored profile. */
  setProfile(profile: Profile): void {
    writeJson(this.store, PROFILE_KEY, profile);
  }

  /** Forget the player. Local leaderboard entries are kept: they are not tied to a session. */
  clearProfile(): void {
    this.store.removeItem(PROFILE_KEY);
  }

  /**
   * Register a display name.
   *
   * With no backend the client mints an offline profile so the rest of the game still
   * works; `online` on the result says which happened.
   */
  async register(displayName: string): Promise<ApiResult<Profile>> {
    try {
      const body = await this.request<unknown>('POST', '/v1/players/register', {
        display_name: displayName,
      });
      const parsed = parseRegister(body);
      if (parsed === null) {
        throw new ApiError('Registration response was malformed', null);
      }
      const profile: Profile = {
        player_id: parsed.player_id,
        display_name: parsed.display_name,
        token: parsed.token,
        online: true,
      };
      this.setProfile(profile);
      return { ok: true, value: profile, offline: false };
    } catch (error) {
      if (error instanceof ApiError && error.status !== null && error.status < 500) {
        // The server answered and refused: a bad display name is the player's problem.
        return { ok: false, error: error.message, status: error.status };
      }
      const profile: Profile = {
        player_id: this.makeId(),
        display_name: displayName,
        token: this.makeId(),
        online: false,
      };
      this.setProfile(profile);
      return { ok: true, value: profile, offline: true };
    }
  }

  /**
   * Restore a profile on another device with the bearer token issued at registration.
   *
   * The server stores only the token hash, so this is the only way a second device can
   * reach the same profile. The token replaces whatever profile this device held.
   */
  async restore(token: string): Promise<ApiResult<Profile>> {
    const trimmed = token.trim();
    if (trimmed.length === 0) {
      return { ok: false, error: 'Enter a recovery token', status: null };
    }
    try {
      const body = await this.request<unknown>('GET', '/v1/players/me', undefined, trimmed);
      const parsed = parseMe(body);
      if (parsed === null) {
        throw new ApiError('Profile response was malformed', null);
      }
      const profile: Profile = {
        player_id: parsed.player_id,
        display_name: parsed.display_name,
        token: trimmed,
        online: true,
      };
      this.setProfile(profile);
      return { ok: true, value: profile, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /** Confirm the stored token still identifies the player. */
  async me(): Promise<ApiResult<MeResponse>> {
    const profile = this.profile();
    if (profile === null || !profile.online) {
      return { ok: false, error: 'No online profile', status: null };
    }
    try {
      const body = await this.request<unknown>('GET', '/v1/players/me', undefined, profile.token);
      const parsed = parseMe(body);
      if (parsed === null) {
        throw new ApiError('Profile response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /**
   * Check whether the stored server token still identifies a player.
   *
   * An unauthorized token is removed because it can never recover on its own. Network and
   * server failures leave the profile intact so a temporary outage does not sign the player
   * out.
   */
  async validateStoredProfile(): Promise<'valid' | 'invalid' | 'unavailable'> {
    const result = await this.me();
    if (result.ok) {
      return 'valid';
    }
    if (result.status === 401 || result.status === 403) {
      this.clearProfile();
      return 'invalid';
    }
    return 'unavailable';
  }

  /** Open a match and receive the server's seed. */
  async startMatch(
    request: StartMatchRequest,
  ): Promise<ApiResult<StartMatchResponse>> {
    const profile = this.profile();
    if (profile === null) {
      return { ok: false, error: 'Register before starting a match', status: null };
    }
    if (!profile.online) {
      return { ok: false, error: 'Offline profile cannot start a verified match', status: null };
    }
    try {
      const body = await this.request<unknown>('POST', '/v1/matches/start', request, profile.token);
      const parsed = parseStartMatch(body);
      if (parsed === null) {
        throw new ApiError('Start response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /** Submit a finished run for server verification. */
  async finishMatch(
    matchId: string,
    request: FinishMatchRequest,
  ): Promise<ApiResult<FinishMatchResponse>> {
    const profile = this.profile();
    if (profile === null) {
      return { ok: false, error: 'Register before finishing a match', status: null };
    }
    try {
      const body = await this.request<unknown>(
        'POST',
        `/v1/matches/${encodeURIComponent(matchId)}/finish`,
        request,
        profile.token,
      );
      const parsed = parseFinishMatch(body);
      if (parsed === null) {
        throw new ApiError('Finish response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /** Read the authoritative progression document for the signed-in player. */
  async progression(): Promise<ApiResult<ProgressionResponse>> {
    const profile = this.profile();
    if (profile === null || !profile.online) {
      return { ok: false, error: 'No online profile', status: null };
    }
    try {
      const body = await this.request<unknown>('GET', '/v1/progression', undefined, profile.token);
      const parsed = parseProgressionResponse(body);
      if (parsed === null) {
        throw new ApiError('Progression response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /** Spend coins on a level, quoting the revision this device last read. */
  async levelUp(heroId: string, revision: number): Promise<ApiResult<ProgressionResponse>> {
    return this.writeProgression('/v1/progression/level-up', { hero_id: heroId, revision });
  }

  /** Buy one consumable tool, quoting the revision this device last read. */
  async buyTool(toolId: string, revision: number): Promise<ApiResult<ProgressionResponse>> {
    return this.writeProgression('/v1/progression/buy-tool', { tool_id: toolId, revision });
  }

  /** Buy one permanent upgrade for one hero, quoting the revision this device last read. */
  async buyUpgrade(
    heroId: string,
    upgradeId: string,
    revision: number,
  ): Promise<ApiResult<ProgressionResponse>> {
    return this.writeProgression('/v1/progression/buy-upgrade', {
      hero_id: heroId,
      upgrade_id: upgradeId,
      revision,
    });
  }

  /** Spend coins on one level of one hero attack, quoting the last revision. */
  async buyAttackLevel(
    heroId: string,
    slot: string,
    revision: number,
  ): Promise<ApiResult<ProgressionResponse>> {
    return this.writeProgression('/v1/progression/buy-attack-level', {
      hero_id: heroId,
      slot,
      revision,
    });
  }

  /** Open a server-seeded real-time match. */
  async startRtMatch(request: StartMatchRequest): Promise<ApiResult<StartMatchResponse>> {
    const profile = this.profile();
    if (profile === null) {
      return { ok: false, error: 'Register before starting a match', status: null };
    }
    if (!profile.online) {
      return { ok: false, error: 'Offline profile cannot start a verified match', status: null };
    }
    try {
      const body = await this.request<unknown>('POST', '/v1/rt/matches/start', request, profile.token);
      const parsed = parseStartMatch(body);
      if (parsed === null) {
        throw new ApiError('Start response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /** Open one dedicated hero task game. */
  async startTaskGame(heroId: string, taskId: string): Promise<ApiResult<StartTaskGameResponse>> {
    const profile = this.profile();
    if (profile === null || !profile.online) {
      return { ok: false, error: 'No online profile', status: null };
    }
    try {
      const body = await this.request<unknown>(
        'POST',
        '/v1/task-games/start',
        { hero_id: heroId, task_id: taskId },
        profile.token,
      );
      const parsed = parseStartTaskGame(body);
      if (parsed === null) {
        throw new ApiError('Task game response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /** Submit the recorded moves of one task game for authoritative crediting. */
  async finishTaskGame(
    sessionToken: string,
    replay: string,
  ): Promise<ApiResult<FinishTaskGameResponse>> {
    const profile = this.profile();
    if (profile === null || !profile.online) {
      return { ok: false, error: 'No online profile', status: null };
    }
    try {
      const body = await this.request<unknown>(
        'POST',
        '/v1/task-games/finish',
        { session_token: sessionToken, replay },
        profile.token,
      );
      const parsed = parseFinishTaskGame(body);
      if (parsed === null) {
        throw new ApiError('Task result response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /** Submit a real-time replay for verification and authoritative crediting. */
  async finishRtMatch(
    matchId: string,
    request: FinishMatchRequest,
  ): Promise<ApiResult<RtFinishMatchResponse>> {
    const profile = this.profile();
    if (profile === null) {
      return { ok: false, error: 'Register before finishing a match', status: null };
    }
    try {
      const body = await this.request<unknown>(
        'POST',
        `/v1/rt/matches/${encodeURIComponent(matchId)}/finish`,
        request,
        profile.token,
      );
      const parsed = parseRtFinishMatch(body);
      if (parsed === null) {
        throw new ApiError('Finish response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  private async writeProgression(
    path: string,
    body: unknown,
  ): Promise<ApiResult<ProgressionResponse>> {
    const profile = this.profile();
    if (profile === null || !profile.online) {
      return { ok: false, error: 'No online profile', status: null };
    }
    try {
      const response = await this.request<unknown>('POST', path, body, profile.token);
      const parsed = parseProgressionResponse(response);
      if (parsed === null) {
        throw new ApiError('Progression response was malformed', null);
      }
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /**
   * Read a board.
   *
   * A server page replaces the cached one; when the server is unreachable the cached page
   * is returned with `offline: true`, so the panel shows stale-but-honest data instead of
   * an error.
   */
  async leaderboard(
    villainId: string,
    difficultyId: string,
    limit = 10,
  ): Promise<ApiResult<LeaderboardPage>> {
    const query = `villain_id=${encodeURIComponent(villainId)}&difficulty_id=${encodeURIComponent(difficultyId)}&limit=${String(limit)}`;
    try {
      const body = await this.request<unknown>('GET', `/v1/leaderboard?${query}`);
      const parsed = parseLeaderboardPage(body, villainId, difficultyId);
      if (parsed === null) {
        throw new ApiError('Leaderboard response was malformed', null);
      }
      this.cacheBoard(parsed);
      return { ok: true, value: parsed, offline: false };
    } catch (error) {
      const cached = this.cachedBoard(villainId, difficultyId);
      if (cached !== null) {
        return { ok: true, value: cached, offline: true };
      }
      return { ok: false, error: describe(error), status: statusOf(error) };
    }
  }

  /** The URL of a board's SSE stream. */
  leaderboardStreamUrl(villainId: string, difficultyId: string, limit = 10): string {
    const query = `villain_id=${encodeURIComponent(villainId)}&difficulty_id=${encodeURIComponent(difficultyId)}&limit=${String(limit)}`;
    return `${this.baseUrl}/v1/leaderboard/stream?${query}`;
  }

  /** Cached entries for one board, newest snapshot only. */
  cachedBoard(villainId: string, difficultyId: string): LeaderboardPage | null {
    const raw = readJson(this.store, BOARD_KEY);
    if (!isRecord(raw)) {
      return null;
    }
    const key = boardKey(villainId, difficultyId);
    const page = raw[key];
    if (!isRecord(page) || !Array.isArray(page['entries'])) {
      return null;
    }
    const entries: LeaderboardEntry[] = [];
    for (const item of page['entries']) {
      const entry = parseLeaderboardEntry(item, true);
      if (entry !== null) {
        entries.push(entry);
      }
    }
    return { villain_id: villainId, difficulty_id: difficultyId, entries };
  }

  private cacheBoard(page: LeaderboardPage): void {
    const raw = readJson(this.store, BOARD_KEY);
    const all: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};
    all[boardKey(page.villain_id, page.difficulty_id)] = { entries: page.entries };
    writeJson(this.store, BOARD_KEY, all);
  }

  /**
   * Record a locally computed result on the offline board.
   *
   * It is stored with `local: true` and shown as unverified. It never reaches the server
   * and never replaces a verified entry.
   */
  recordLocalResult(input: {
    readonly villainId: string;
    readonly difficultyId: string;
    readonly displayName: string;
    readonly score: number;
    readonly rank: Rank;
    readonly turnsTaken: number;
    readonly clearMs: number;
  }): LeaderboardPage {
    const page = this.cachedBoard(input.villainId, input.difficultyId) ?? {
      villain_id: input.villainId,
      difficulty_id: input.difficultyId,
      entries: [],
    };
    const entry: LeaderboardEntry = {
      position: 0,
      match_id: this.makeId(),
      player_id: this.profile()?.player_id ?? 'local',
      display_name: input.displayName,
      score: input.score,
      rank: input.rank,
      turns_taken: input.turnsTaken,
      clear_ms: input.clearMs,
      local: true,
    };
    const entries = rerank([...page.entries, entry]).slice(0, 10);
    const next: LeaderboardPage = {
      villain_id: input.villainId,
      difficulty_id: input.difficultyId,
      entries,
    };
    this.cacheBoard(next);
    return next;
  }

  // --- Transport -----------------------------------------------------------

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    token?: string,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (token !== undefined) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      throw new ApiError(await errorMessage(response), response.status);
    }
    return (await response.json()) as T;
  }
}

function boardKey(villainId: string, difficultyId: string): string {
  return `${villainId}::${difficultyId}`;
}

/** Sort by score descending, then by clear time ascending, and stamp positions. */
export function rerank(entries: readonly LeaderboardEntry[]): LeaderboardEntry[] {
  return [...entries]
    .sort((a, b) => (b.score === a.score ? a.clear_ms - b.clear_ms : b.score - a.score))
    .map((entry, index) => ({ ...entry, position: index + 1 }));
}

async function errorMessage(response: Response): Promise<string> {
  let detail = '';
  try {
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      // Not JSON: fall through to reporting the raw text below.
    }
    if (isRecord(parsed) && isString(parsed['detail'])) {
      detail = ` — ${parsed['detail']}`;
    } else if (text.length > 0 && text.length < 200) {
      detail = ` — ${text}`;
    }
  } catch {
    // A body that cannot be read at all is not worth reporting beyond the status.
  }
  return `HTTP ${String(response.status)}${detail}`;
}

function describe(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Unknown error';
}

function statusOf(error: unknown): number | null {
  return error instanceof ApiError ? error.status : null;
}

/** The client the app shares. */
let sharedClient: ApiClient | null = null;

export function apiClient(): ApiClient {
  sharedClient ??= new ApiClient();
  return sharedClient;
}

/** Test seam: replace the shared client, or drop it by passing null. */
export function setSharedApiClient(client: ApiClient | null): void {
  sharedClient = client;
}
