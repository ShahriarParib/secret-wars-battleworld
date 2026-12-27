/**
 * API client tests.
 *
 * The client is the only place the game talks to the network, so what matters is that it
 * never throws for a transport problem, that it validates what comes back, and that the
 * offline path stays honest: a local entry is marked `local` and a cached page is reported
 * as offline rather than as fresh.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClient,
  ApiError,
  apiClient,
  defaultStore,
  parseLeaderboardEntry,
  rerank,
  resolveBaseUrl,
  setSharedApiClient,
} from './client';
import type { KeyValueStore, LeaderboardEntry } from './client';

/** An in-memory store, so a test never depends on the host's `localStorage`. */
function memoryStore(seed: Record<string, string> = {}): KeyValueStore & { readonly data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(seed));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

/** A JSON response, as the FastAPI backend would send one. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    position: 1,
    match_id: 'm1',
    player_id: 'p1',
    display_name: 'Tony',
    score: 1000,
    rank: 'S',
    turns_taken: 20,
    clear_ms: 60_000,
    ...overrides,
  };
}

function clientWith(
  fetchImpl: typeof fetch,
  store: KeyValueStore = memoryStore(),
): ApiClient {
  return new ApiClient({
    baseUrl: 'http://api.test',
    store,
    fetchImpl,
    makeId: () => 'local-id',
  });
}

const ONLINE_PROFILE = {
  player_id: 'p1',
  display_name: 'Tony',
  token: 'tok',
  online: true,
};

afterEach(() => {
  setSharedApiClient(null);
  vi.unstubAllGlobals();
});

describe('defaultStore', () => {
  it('returns a store that round-trips a value', () => {
    const store = defaultStore();
    store.setItem('k', 'v');
    expect(store.getItem('k')).toBe('v');
    store.removeItem('k');
    expect(store.getItem('k')).toBeNull();
  });
});

describe('resolveBaseUrl', () => {
  it('strips a trailing slash', () => {
    expect(resolveBaseUrl('http://api.test/')).toBe('http://api.test');
  });

  it('defaults to the same-origin /api prefix', () => {
    expect(resolveBaseUrl()).toBe('/api');
  });
});

describe('parseLeaderboardEntry', () => {
  it('accepts a complete row and marks it server-side', () => {
    const parsed = parseLeaderboardEntry(entry());
    expect(parsed).not.toBeNull();
    expect(parsed?.local).toBe(false);
    expect(parsed?.score).toBe(1000);
  });

  it('rejects anything that is not a row', () => {
    expect(parseLeaderboardEntry(null)).toBeNull();
    expect(parseLeaderboardEntry([])).toBeNull();
    expect(parseLeaderboardEntry(entry({ score: 'lots' }))).toBeNull();
    expect(parseLeaderboardEntry(entry({ clear_ms: Number.NaN }))).toBeNull();
  });
});

describe('rerank', () => {
  it('sorts by score, then by clear time, and stamps positions', () => {
    const rows = rerank([
      { ...(parseLeaderboardEntry(entry({ match_id: 'a', score: 100 })) as LeaderboardEntry) },
      { ...(parseLeaderboardEntry(entry({ match_id: 'b', score: 300 })) as LeaderboardEntry) },
      { ...(parseLeaderboardEntry(entry({ match_id: 'c', score: 300, clear_ms: 10 })) as LeaderboardEntry) },
    ]);
    expect(rows.map((row) => row.match_id)).toEqual(['c', 'b', 'a']);
    expect(rows.map((row) => row.position)).toEqual([1, 2, 3]);
  });

  it('does not mutate the input', () => {
    const source = [parseLeaderboardEntry(entry({ match_id: 'a', score: 1 })) as LeaderboardEntry];
    rerank(source);
    expect(source[0]?.position).toBe(1);
  });
});

describe('profile storage', () => {
  it('returns null when nothing is stored', () => {
    expect(clientWith(vi.fn()).profile()).toBeNull();
  });

  it('round-trips a profile and can clear it', () => {
    const client = clientWith(vi.fn());
    client.setProfile(ONLINE_PROFILE);
    expect(client.profile()).toEqual(ONLINE_PROFILE);
    client.clearProfile();
    expect(client.profile()).toBeNull();
  });

  it('ignores a stored profile that is not one', () => {
    const store = memoryStore({ 'swb.profile.v1': '{"player_id":1}' });
    expect(clientWith(vi.fn(), store).profile()).toBeNull();
  });

  it('ignores unparsable JSON', () => {
    const store = memoryStore({ 'swb.profile.v1': 'not json' });
    expect(clientWith(vi.fn(), store).profile()).toBeNull();
  });
});

describe('register', () => {
  it('stores an online profile when the server accepts the name', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(json({ player_id: 'p9', display_name: 'Tony', token: 'tok9' })),
    );
    const client = clientWith(fetchImpl);

    const result = await client.register('Tony');

    expect(result.ok).toBe(true);
    expect(result.ok && result.offline).toBe(false);
    expect(client.profile()).toEqual({
      player_id: 'p9',
      display_name: 'Tony',
      token: 'tok9',
      online: true,
    });
  });

  it('reports a server refusal instead of silently going offline', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ detail: 'name taken' }, 409)));
    const client = clientWith(fetchImpl);

    const result = await client.register('Tony');

    expect(result).toEqual({ ok: false, error: 'HTTP 409 — name taken', status: 409 });
    expect(client.profile()).toBeNull();
  });

  it('mints an offline profile when the server cannot be reached', async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error('offline')));
    const client = clientWith(fetchImpl);

    const result = await client.register('Tony');

    expect(result.ok).toBe(true);
    expect(result.ok && result.offline).toBe(true);
    expect(client.profile()?.online).toBe(false);
    expect(client.profile()?.player_id).toBe('local-id');
  });

  it('goes offline on a server error, which is not the player’s fault', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('boom', { status: 500 })));
    const client = clientWith(fetchImpl);

    const result = await client.register('Tony');

    expect(result.ok && result.offline).toBe(true);
  });

  it('rejects a malformed registration body', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ player_id: 'p9' })));
    const client = clientWith(fetchImpl);

    const result = await client.register('Tony');

    expect(result.ok).toBe(true);
    expect(client.profile()?.online).toBe(false);
  });
});

describe('me', () => {
  it('refuses without an online profile', async () => {
    expect(await clientWith(vi.fn()).me()).toEqual({
      ok: false,
      error: 'No online profile',
      status: null,
    });
  });

  it('returns the server’s view of the player', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(json({ player_id: 'p1', display_name: 'Tony', is_banned: false })),
    );
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.me();

    expect(result.ok && result.value.is_banned).toBe(false);
  });

  it('reports a malformed body', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ player_id: 'p1' })));
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.me();

    expect(result).toEqual({ ok: false, error: 'Profile response was malformed', status: null });
  });

  it('removes a stored profile the server no longer recognizes', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(json({ detail: 'Invalid bearer token' }, 401)),
    );
    const store = memoryStore({ 'swb.profile.v1': JSON.stringify(ONLINE_PROFILE) });
    const client = clientWith(fetchImpl, store);

    await expect(client.validateStoredProfile()).resolves.toBe('invalid');
    expect(client.profile()).toBeNull();
  });

  it('keeps the stored profile during a temporary server failure', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('boom', { status: 500 })));
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    await expect(client.validateStoredProfile()).resolves.toBe('unavailable');
    expect(client.profile()).toEqual(ONLINE_PROFILE);
  });
});

describe('startMatch', () => {
  it('refuses without a profile', async () => {
    const result = await clientWith(vi.fn()).startMatch({
      villain_id: 'ultron_prime',
      difficulty_id: 'STANDARD',
      heroes: [{ hero_id: 'iron_man_mk85', tier: 3 }],
    });
    expect(result.ok).toBe(false);
  });

  it('refuses for an offline profile', async () => {
    const store = memoryStore({
      'swb.profile.v1': JSON.stringify({ ...ONLINE_PROFILE, online: false }),
    });
    const result = await clientWith(vi.fn(), store).startMatch({
      villain_id: 'ultron_prime',
      difficulty_id: 'STANDARD',
      heroes: [],
    });
    expect(result).toEqual({
      ok: false,
      error: 'Offline profile cannot start a verified match',
      status: null,
    });
  });

  it('returns the server-issued seed', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          match_id: 'm1',
          seed: 4242,
          rules_version: '1.0.0',
          session_token: 'sess',
          expires_at: '2030-01-01T00:00:00Z',
        }),
      ),
    );
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.startMatch({
      villain_id: 'ultron_prime',
      difficulty_id: 'STANDARD',
      heroes: [{ hero_id: 'iron_man_mk85', tier: 3 }],
    });

    expect(result.ok && result.value.seed).toBe(4242);
  });

  it('reports a malformed start response', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ match_id: 'm1' })));
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.startMatch({
      villain_id: 'ultron_prime',
      difficulty_id: 'STANDARD',
      heroes: [],
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe('Start response was malformed');
  });

  it('reports a transport failure with its status', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('nope', { status: 401 })));
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.startMatch({
      villain_id: 'ultron_prime',
      difficulty_id: 'STANDARD',
      heroes: [],
    });

    expect(result).toEqual({ ok: false, error: 'HTTP 401 — nope', status: 401 });
  });
});

describe('finishMatch', () => {
  const request = {
    session_token: 'sess',
    replay: 'swb-replay:1',
    engine_version: '0.3.0',
    claimed_score: 10,
    claimed_rank: 'S',
    claimed_turns: 3,
    claimed_duration_ms: 100,
  };

  it('refuses without a profile', async () => {
    expect((await clientWith(vi.fn()).finishMatch('m1', request)).ok).toBe(false);
  });

  it('returns the verification verdict', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          match_id: 'm1',
          verification_status: 'verified',
          score: 900,
          rank: 'S',
          turns_taken: 12,
          flag_reasons: [],
        }),
      ),
    );
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.finishMatch('m1', request);

    expect(result.ok && result.value.verification_status).toBe('verified');
  });

  it('rejects a malformed verdict', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ match_id: 'm1' })));
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.finishMatch('m1', request);

    expect(!result.ok && result.error).toBe('Finish response was malformed');
  });

  it('drops flag reasons that are not strings', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          match_id: 'm1',
          verification_status: 'flagged',
          score: null,
          rank: null,
          turns_taken: null,
          flag_reasons: ['too fast', 7],
        }),
      ),
    );
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.finishMatch('m1', request);

    expect(result.ok && result.value.flag_reasons).toEqual(['too fast']);
  });

  it('reports a server error', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('', { status: 500 })));
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));

    const result = await client.finishMatch('m1', request);

    expect(result).toEqual({ ok: false, error: 'HTTP 500', status: 500 });
  });
});
describe('progression', () => {
  const profile = {
    coins: 40,
    heroes: [{ hero_id: 'iron_man_mk85', level: 1, points: 0, wins: 0, dodges: 0, guards: 0, casts: 0 }],
    task_progress: {},
    tasks_claimed: [],
  };

  function onlineClient(fetchImpl: typeof fetch): ApiClient {
    return clientWith(fetchImpl, memoryStore({ 'swb.profile.v1': JSON.stringify(ONLINE_PROFILE) }));
  }

  it('refuses without an online profile', async () => {
    expect((await clientWith(vi.fn()).progression()).ok).toBe(false);
  });

  it('returns the revision-guarded document and its Baron clears', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(json({ revision: 4, profile, barons_defeated: ['ultron_prime'] })),
    );

    const result = await onlineClient(fetchImpl).progression();

    expect(result.ok && result.value.revision).toBe(4);
    expect(result.ok && result.value.progression.coins).toBe(40);
    expect(result.ok && result.value.barons_defeated).toEqual(['ultron_prime']);
    expect(result.ok && result.value.demo_unlock_all_domains).toBe(false);
  });

  it('reads the explicit development gate without inferring it from Baron clears', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({ revision: 4, profile, barons_defeated: [], demo_unlock_all_domains: true }),
      ),
    );

    const result = await onlineClient(fetchImpl).progression();

    expect(result.ok && result.value.demo_unlock_all_domains).toBe(true);
  });

  it('rejects a malformed document', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ revision: 4, profile: [] })));

    const result = await onlineClient(fetchImpl).progression();

    expect(!result.ok && result.error).toBe('Progression response was malformed');
  });

  it('quotes the revision when levelling up', async () => {
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      void input;
      void init;
      return Promise.resolve(
        json({ revision: 5, profile: { ...profile, coins: 0 }, barons_defeated: [] }),
      );
    });
    const client = onlineClient(fetchImpl);

    const result = await client.levelUp('iron_man_mk85', 4);

    expect(result.ok && result.value.revision).toBe(5);
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ hero_id: 'iron_man_mk85', revision: 4 }),
    );
  });

  it('reports a stale write as a conflict', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('', { status: 409 })));

    const result = await onlineClient(fetchImpl).levelUp('iron_man_mk85', 1);

    expect(result).toEqual({ ok: false, error: 'HTTP 409', status: 409 });
  });
});

describe('real-time match lifecycle', () => {
  const request = {
    session_token: 'session',
    replay: 'swb-rt/3|contract|ultron_prime|STANDARD|7|iron_man_mk85:0|10|',
    engine_version: '1.0.0',
    claimed_score: 10,
    claimed_rank: 'S',
    claimed_turns: 3,
    claimed_duration_ms: 100,
  };

  function onlineClient(fetchImpl: typeof fetch): ApiClient {
    return clientWith(fetchImpl, memoryStore({ 'swb.profile.v1': JSON.stringify(ONLINE_PROFILE) }));
  }

  it('refuses to open a verified match for an offline profile', async () => {
    const result = await clientWith(vi.fn()).startRtMatch({
      villain_id: 'ultron_prime',
      difficulty_id: 'STANDARD',
      heroes: [{ hero_id: 'iron_man_mk85', tier: 0 }],
    });

    expect(result.ok).toBe(false);
  });

  it('returns the server-selected seed and signed token', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          match_id: 'rt1',
          seed: 123456,
          rules_version: '1.0.0',
          session_token: 'signed',
          expires_at: '2030-01-01T00:00:00Z',
        }),
      ),
    );

    const result = await onlineClient(fetchImpl).startRtMatch({
      villain_id: 'ultron_prime',
      difficulty_id: 'STANDARD',
      heroes: [{ hero_id: 'iron_man_mk85', tier: 0 }],
    });

    expect(result.ok && result.value.seed).toBe(123456);
    expect(result.ok && result.value.session_token).toBe('signed');
  });

  it('returns the server profile and reward from a verified finish', async () => {
    const progression = {
      coins: 1690,
      heroes: [],
      task_progress: {},
      tasks_claimed: [],
    };
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          match_id: 'rt1',
          verification_status: 'verified',
          score: 900,
          rank: 'S',
          turns_taken: 12,
          flag_reasons: [],
          progression,
          progression_revision: 3,
          reward: { coins: 1690, points: 150, completed_tasks: ['first_blood'] },
          barons_defeated: ['ultron_prime'],
        }),
      ),
    );

    const result = await onlineClient(fetchImpl).finishRtMatch('rt1', request);

    expect(result.ok && result.value.progression?.coins).toBe(1690);
    expect(result.ok && result.value.reward?.completed_tasks).toEqual(['first_blood']);
    expect(result.ok && result.value.barons_defeated).toEqual(['ultron_prime']);
  });

  it('keeps a flagged finish uncredited', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          match_id: 'rt1',
          verification_status: 'flagged',
          score: 900,
          rank: 'S',
          turns_taken: 12,
          flag_reasons: ['score_mismatch'],
          progression: null,
          progression_revision: null,
          reward: null,
          barons_defeated: [],
        }),
      ),
    );

    const result = await onlineClient(fetchImpl).finishRtMatch('rt1', request);

    expect(result.ok && result.value.verification_status).toBe('flagged');
    expect(result.ok && result.value.progression).toBeNull();
    expect(result.ok && result.value.reward).toBeNull();
  });

  it('rejects a finish response with a malformed reward', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          match_id: 'rt1',
          verification_status: 'verified',
          score: 900,
          rank: 'S',
          turns_taken: 12,
          flag_reasons: [],
          progression: {},
          progression_revision: 1,
          reward: { coins: 'many', points: 1, completed_tasks: [] },
        }),
      ),
    );

    const result = await onlineClient(fetchImpl).finishRtMatch('rt1', request);

    expect(!result.ok && result.error).toBe('Finish response was malformed');
  });
});


describe('leaderboard', () => {
  it('caches a server page and returns it as fresh', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ entries: [entry()] })));
    const client = clientWith(fetchImpl);

    const result = await client.leaderboard('ultron_prime', 'STANDARD');

    expect(result.ok && result.offline).toBe(false);
    expect(result.ok && result.value.entries).toHaveLength(1);
    expect(client.cachedBoard('ultron_prime', 'STANDARD')?.entries).toHaveLength(1);
  });

  it('serves the cached page, marked offline, when the server is unreachable', async () => {
    const store = memoryStore();
    const online = vi.fn(() => Promise.resolve(json({ entries: [entry()] })));
    await clientWith(online, store).leaderboard('ultron_prime', 'STANDARD');

    const offline = vi.fn(() => Promise.reject(new Error('offline')));
    const result = await clientWith(offline, store).leaderboard(
      'ultron_prime',
      'STANDARD',
    );

    expect(result.ok && result.offline).toBe(true);
    expect(result.ok && result.value.entries).toHaveLength(1);
  });

  it('fails when there is neither a server nor a cache', async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error('offline')));
    const result = await clientWith(fetchImpl).leaderboard(
      'ultron_prime',
      'STANDARD',
    );
    expect(result).toEqual({ ok: false, error: 'offline', status: null });
  });

  it('rejects a page whose entries are not an array', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ entries: 'lots' })));
    const result = await clientWith(fetchImpl).leaderboard(
      'ultron_prime',
      'STANDARD',
    );
    expect(!result.ok && result.error).toBe('Leaderboard response was malformed');
  });

  it('drops rows it cannot parse and keeps the rest', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(json({ entries: [entry(), { match_id: 'bad' }] })),
    );
    const result = await clientWith(fetchImpl).leaderboard(
      'ultron_prime',
      'STANDARD',
    );
    expect(result.ok && result.value.entries).toHaveLength(1);
  });

  it('builds a stream URL for the same board', () => {
    const client = clientWith(vi.fn());
    expect(client.leaderboardStreamUrl('ultron_prime', 'STANDARD', 5)).toBe(
      'http://api.test/v1/leaderboard/stream?villain_id=ultron_prime&difficulty_id=STANDARD&limit=5',
    );
  });
});

describe('cachedBoard', () => {
  it('returns null when nothing is cached', () => {
    expect(clientWith(vi.fn()).cachedBoard('ultron_prime', 'STANDARD')).toBeNull();
  });

  it('returns null for a board that was never fetched', () => {
    const store = memoryStore({ 'swb.leaderboard.v1': '{"other::board":{"entries":[]}}' });
    expect(clientWith(vi.fn(), store).cachedBoard('ultron_prime', 'STANDARD')).toBeNull();
  });

  it('returns null when the cache is not an object', () => {
    const store = memoryStore({ 'swb.leaderboard.v1': '"nope"' });
    expect(clientWith(vi.fn(), store).cachedBoard('ultron_prime', 'STANDARD')).toBeNull();
  });
});

describe('recordLocalResult', () => {
  it('records a run as unverified and ranks it among the cached rows', () => {
    const client = clientWith(vi.fn());
    client.recordLocalResult({
      villainId: 'ultron_prime',
      difficultyId: 'STANDARD',
      displayName: 'Local',
      score: 500,
      rank: 'A',
      turnsTaken: 30,
      clearMs: 90_000,
    });

    const page = client.cachedBoard('ultron_prime', 'STANDARD');
    expect(page?.entries).toHaveLength(1);
    expect(page?.entries[0]?.local).toBe(true);
    expect(page?.entries[0]?.position).toBe(1);
  });

  it('keeps a higher verified row above a lower local one', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ entries: [entry({ score: 900 })] })));
    const client = clientWith(fetchImpl);
    await client.leaderboard('ultron_prime', 'STANDARD');

    client.recordLocalResult({
      villainId: 'ultron_prime',
      difficultyId: 'STANDARD',
      displayName: 'Local',
      score: 100,
      rank: 'C',
      turnsTaken: 40,
      clearMs: 90_000,
    });

    const entries = client.cachedBoard('ultron_prime', 'STANDARD')?.entries ?? [];
    expect(entries.map((row) => row.local)).toEqual([false, true]);
    expect(entries[1]?.position).toBe(2);
  });

  it('uses a local player id when no profile exists', () => {
    const client = clientWith(vi.fn());
    const page = client.recordLocalResult({
      villainId: 'ultron_prime',
      difficultyId: 'STANDARD',
      displayName: 'Local',
      score: 1,
      rank: 'C',
      turnsTaken: 1,
      clearMs: 1,
    });
    expect(page.entries[0]?.player_id).toBe('local');
  });
});

describe('transport details', () => {
  it('sends the bearer token and a JSON body', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ entries: [] })));
    const client = clientWith(fetchImpl, memoryStore({
      'swb.profile.v1': JSON.stringify(ONLINE_PROFILE),
    }));
    await client.startMatch({
      villain_id: 'ultron_prime',
      difficulty_id: 'STANDARD',
      heroes: [],
    });

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer tok');
    expect(typeof init.body).toBe('string');
  });

  it('describes an unknown thrown value', async () => {
    // A transport that rejects with something that is not an Error must still be described.
    // The cast only satisfies the lint rule about rejection types; the value is a string.
    const rejection = 'nope' as unknown as Error;
    const fetchImpl = vi.fn(() => Promise.reject(rejection));
    const result = await clientWith(fetchImpl).leaderboard(
      'ultron_prime',
      'STANDARD',
    );
    expect(!result.ok && result.error).toBe('Unknown error');
  });

  it('reports a long non-JSON error body as just the status', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('x'.repeat(500), { status: 502 })));
    const result = await clientWith(fetchImpl).leaderboard(
      'ultron_prime',
      'STANDARD',
    );
    expect(!result.ok && result.error).toBe('HTTP 502');
  });

  it('survives a store that refuses to write', async () => {
    const store: KeyValueStore = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => undefined,
    };
    const fetchImpl = vi.fn(() => Promise.resolve(json({ entries: [] })));
    await expect(
      clientWith(fetchImpl, store).leaderboard('ultron_prime', 'STANDARD'),
    ).resolves.toMatchObject({ ok: true });
  });
});

describe('ApiError', () => {
  it('carries its status', () => {
    const error = new ApiError('HTTP 404', 404);
    expect(error.name).toBe('ApiError');
    expect(error.status).toBe(404);
  });
});

describe('shared client', () => {
  it('is created once and can be replaced', () => {
    const first = apiClient();
    expect(apiClient()).toBe(first);
    const replacement = new ApiClient({ baseUrl: 'http://other.test' });
    setSharedApiClient(replacement);
    expect(apiClient()).toBe(replacement);
    setSharedApiClient(null);
    expect(apiClient()).not.toBe(replacement);
  });
});
