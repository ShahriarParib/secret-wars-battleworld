/**
 * Leaderboard stream tests.
 *
 * The pure half (`applyUpdate`, the frame parsers) is tested directly. The hook is driven
 * with a fake `EventSource`, because what matters is the contract with the transport: an
 * initial `snapshot`, then `update` frames for the selected board only, an authoritative
 * refetch after a push, and a clean close when the board changes or the panel unmounts.
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from './client';
import type { KeyValueStore, LeaderboardEntry } from './client';
import {
  applyUpdate,
  browserEventSourceFactory,
  useLeaderboardStream,
} from './leaderboardStream';
import type { EventSourceLike } from './leaderboardStream';

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function entry(overrides: Record<string, unknown> = {}): LeaderboardEntry {
  return { ...(row(overrides) as unknown as LeaderboardEntry), local: false };
}

function page(rows: readonly Record<string, unknown>[]): Response {
  return new Response(JSON.stringify({ entries: rows }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A fake `EventSource` whose frames the test delivers by hand. */
class FakeSource implements EventSourceLike {
  readonly listeners = new Map<string, ((event: MessageEvent<string>) => void)[]>();
  readonly url: string;
  closed = false;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data: unknown): void {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: payload } as MessageEvent<string>);
    }
  }

  fail(): void {
    this.onerror?.(new Event('error'));
  }
}

interface Harness {
  readonly sources: FakeSource[];
  readonly factory: (url: string) => EventSourceLike | null;
  readonly fetchImpl: ReturnType<typeof vi.fn>;
  readonly client: ApiClient;
}

function harness(rows: readonly Record<string, unknown>[] = [row()]): Harness {
  const sources: FakeSource[] = [];
  const fetchImpl = vi.fn(() => Promise.resolve(page(rows)));
  const client = new ApiClient({
    baseUrl: 'http://api.test',
    store: memoryStore(),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    makeId: () => 'local',
  });
  return {
    sources,
    factory: (url: string) => {
      const source = new FakeSource(url);
      sources.push(source);
      return source;
    },
    fetchImpl,
    client,
  };
}

describe('applyUpdate', () => {
  const update = { match_id: 'm1', villain_id: 'v', difficulty_id: 'STANDARD', score: 50, rank: 'C' };

  it('rewrites the row it names and re-ranks', () => {
    const next = applyUpdate([entry({ match_id: 'm1', score: 100 }), entry({ match_id: 'm2', score: 80 })], update);
    expect(next.map((item) => item.match_id)).toEqual(['m2', 'm1']);
    expect(next[1]?.score).toBe(50);
    expect(next[1]?.position).toBe(2);
  });

  it('drops an update for a match it cannot see rather than inventing a row', () => {
    const next = applyUpdate([entry({ match_id: 'm2' })], update);
    expect(next).toHaveLength(1);
    expect(next[0]?.match_id).toBe('m2');
  });

  it('does not mutate the input', () => {
    const source = [entry({ match_id: 'm1', score: 100 })];
    applyUpdate(source, update);
    expect(source[0]?.score).toBe(100);
  });
});

describe('browserEventSourceFactory', () => {
  it('returns null when the host has no EventSource', () => {
    const host = globalThis as { EventSource?: unknown };
    const original = host.EventSource;
    delete host.EventSource;
    try {
      expect(browserEventSourceFactory('/api/v1/leaderboard/stream')).toBeNull();
    } finally {
      if (original !== undefined) {
        host.EventSource = original;
      }
    }
  });
});

describe('useLeaderboardStream', () => {
  it('seeds from the cache and opens a stream for the selected board', async () => {
    const h = harness();
    await h.client.leaderboard('ultron_prime', 'STANDARD');
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        eventSourceFactory: h.factory,
      }),
    );

    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });
    expect(h.sources[0]?.url).toContain('villain_id=ultron_prime');
    expect(result.current.status).toBe('connecting');
  });

  it('takes the snapshot frame as the initial page and goes live', async () => {
    const h = harness([]);
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        eventSourceFactory: h.factory,
      }),
    );

    await waitFor(() => {
      expect(h.sources).toHaveLength(1);
    });
    act(() => {
      h.sources[0]?.emit('snapshot', { entries: [row({ match_id: 'm9', score: 5 })] });
    });

    expect(result.current.status).toBe('live');
    expect(result.current.entries[0]?.match_id).toBe('m9');
  });

  it('ignores a snapshot frame that is not a page', async () => {
    const h = harness([row()]);
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        eventSourceFactory: h.factory,
      }),
    );
    await waitFor(() => {
      expect(h.sources).toHaveLength(1);
    });

    act(() => {
      h.sources[0]?.emit('snapshot', '{not json');
      h.sources[0]?.emit('snapshot', { nope: true });
      h.sources[0]?.emit('snapshot', { entries: 'lots' });
    });

    expect(result.current.entries).toHaveLength(1);
    expect(result.current.status).toBe('live');
  });

  it('merges an update for the selected board and refetches the authoritative page', async () => {
    const h = harness([row({ match_id: 'm1', score: 1000 })]);
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        eventSourceFactory: h.factory,
      }),
    );
    await waitFor(() => {
      expect(h.sources).toHaveLength(1);
    });
    const before = h.fetchImpl.mock.calls.length;

    act(() => {
      h.sources[0]?.emit('update', {
        match_id: 'm1',
        villain_id: 'ultron_prime',
        difficulty_id: 'STANDARD',
        score: 10,
        rank: 'C',
      });
    });

    expect(h.fetchImpl.mock.calls.length).toBeGreaterThan(before);
    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });
  });

  it('ignores an update for another board, and an unparsable one', async () => {
    const h = harness([row()]);
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        eventSourceFactory: h.factory,
      }),
    );
    await waitFor(() => {
      expect(h.sources).toHaveLength(1);
    });
    await waitFor(() => {
      expect(result.current.entries).toHaveLength(1);
    });
    const before = h.fetchImpl.mock.calls.length;

    act(() => {
      h.sources[0]?.emit('update', {
        match_id: 'm1',
        villain_id: 'other',
        difficulty_id: 'STANDARD',
        score: 1,
        rank: 'C',
      });
      h.sources[0]?.emit('update', 'not json');
      h.sources[0]?.emit('update', { match_id: 'm1' });
    });

    expect(h.fetchImpl.mock.calls.length).toBe(before);
    expect(result.current.entries[0]?.score).toBe(1000);
  });

  it('reports offline and refetches when the stream errors', async () => {
    const h = harness([row()]);
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        eventSourceFactory: h.factory,
      }),
    );
    await waitFor(() => {
      expect(h.sources).toHaveLength(1);
    });

    act(() => {
      h.sources[0]?.fail();
    });

    expect(result.current.status).toBe('offline');
    expect(result.current.error).toContain('interrupted');
  });

  it('goes offline when the host cannot open a stream', async () => {
    const h = harness();
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        eventSourceFactory: () => null,
      }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('offline');
    });
    expect(result.current.error).toContain('cannot open a live stream');
  });

  it('reads once and stays offline when live updates are off', async () => {
    const h = harness([row()]);
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        live: false,
        eventSourceFactory: h.factory,
      }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('offline');
    });
    expect(h.sources).toHaveLength(0);
    expect(result.current.entries).toHaveLength(1);
  });

  it('reports the failure when the snapshot cannot be read', async () => {
    const h = harness();
    h.fetchImpl.mockImplementation(() => Promise.reject(new Error('down')));
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        live: false,
        eventSourceFactory: h.factory,
      }),
    );

    await waitFor(() => {
      expect(result.current.error).toBe('down');
    });
  });

  it('closes the stream and opens a new one when the board changes', async () => {
    const h = harness();
    const { rerender, unmount } = renderHook(
      (difficultyId: string) =>
        useLeaderboardStream({
          client: h.client,
          villainId: 'ultron_prime',
          difficultyId,
          eventSourceFactory: h.factory,
        }),
      { initialProps: 'STANDARD' },
    );

    await waitFor(() => {
      expect(h.sources).toHaveLength(1);
    });
    rerender('HEROIC');
    await waitFor(() => {
      expect(h.sources).toHaveLength(2);
    });
    expect(h.sources[0]?.closed).toBe(true);

    unmount();
    expect(h.sources[1]?.closed).toBe(true);
  });

  it('re-opens the stream on refresh', async () => {
    const h = harness();
    const { result } = renderHook(() =>
      useLeaderboardStream({
        client: h.client,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        eventSourceFactory: h.factory,
      }),
    );
    await waitFor(() => {
      expect(h.sources).toHaveLength(1);
    });

    act(() => {
      result.current.refresh();
    });

    await waitFor(() => {
      expect(h.sources).toHaveLength(2);
    });
    expect(h.sources[0]?.closed).toBe(true);
  });
});
