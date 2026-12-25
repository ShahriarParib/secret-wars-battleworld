/**
 * Live leaderboard subscription over Server-Sent Events.
 *
 * `EventSource` reconnects on its own, so the hook only has to: open a stream for the
 * selected board, take the `snapshot` frame as the initial page, apply each `update`
 * frame, and report the connection state. It never holds a stale stream open after the
 * board changes or the component unmounts.
 *
 * When the host has no `EventSource`, or the stream errors out, the panel falls back to
 * the client's cached board and says so — an offline player still sees a leaderboard.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient, LeaderboardEntry, LeaderboardPage, LeaderboardUpdate } from './client';
import { parseLeaderboardEntry, rerank } from './client';

/** Where the stream currently is. */
export type StreamStatus = 'connecting' | 'live' | 'offline';

export interface LeaderboardStream {
  readonly status: StreamStatus;
  readonly entries: readonly LeaderboardEntry[];
  /** A short message when the last attempt failed, else null. */
  readonly error: string | null;
  /** Re-open the stream and refetch the snapshot. */
  readonly refresh: () => void;
}

/** The `EventSource` shape this hook needs, so a test can supply a fake. */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
  onerror: ((event: Event) => void) | null;
}

export type EventSourceFactory = (url: string) => EventSourceLike | null;

/** Factory backed by the browser, or null outside one. */
export function browserEventSourceFactory(url: string): EventSourceLike | null {
  if (typeof EventSource === 'undefined') {
    return null;
  }
  return new EventSource(url);
}

function parseSnapshot(data: string, villainId: string, difficultyId: string): LeaderboardPage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || !('entries' in parsed)) {
    return null;
  }
  const raw = parsed.entries;
  if (!Array.isArray(raw)) {
    return null;
  }
  const entries: LeaderboardEntry[] = [];
  for (const item of raw) {
    const entry = parseLeaderboardEntry(item);
    if (entry !== null) {
      entries.push(entry);
    }
  }
  return { villain_id: villainId, difficulty_id: difficultyId, entries: rerank(entries) };
}

function parseUpdate(data: string): LeaderboardUpdate | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const { match_id, villain_id, difficulty_id, score, rank } = parsed as Record<string, unknown>;
  if (
    typeof match_id !== 'string' ||
    typeof villain_id !== 'string' ||
    typeof difficulty_id !== 'string' ||
    typeof score !== 'number' ||
    typeof rank !== 'string'
  ) {
    return null;
  }
  return { match_id, villain_id, difficulty_id, score, rank };
}

/**
 * Merge one pushed update into the visible page.
 *
 * An update carries the new score and rank but no display name, so it is applied to the
 * row it names when that row is already visible; an unknown match is dropped rather than
 * invented, and the next snapshot or refetch fills it in. The board is refetched when a
 * push arrives, which is cheap and keeps positions honest.
 */
export function applyUpdate(
  entries: readonly LeaderboardEntry[],
  update: LeaderboardUpdate,
): LeaderboardEntry[] {
  const index = entries.findIndex((entry) => entry.match_id === update.match_id);
  if (index === -1) {
    return [...entries];
  }
  const next = [...entries];
  const current = entries[index];
  if (current !== undefined) {
    next[index] = { ...current, score: update.score, rank: update.rank };
  }
  return rerank(next);
}

export interface UseLeaderboardStreamOptions {
  readonly client: ApiClient;
  readonly villainId: string;
  readonly difficultyId: string;
  readonly limit?: number;
  /** Skip the live stream and read once. Used by tests and by `prefers-reduced-data`. */
  readonly live?: boolean;
  readonly eventSourceFactory?: EventSourceFactory;
}

/** Subscribe to a board's stream, seeded by the cached page. */
export function useLeaderboardStream(options: UseLeaderboardStreamOptions): LeaderboardStream {
  const { client, villainId, difficultyId } = options;
  const limit = options.limit ?? 10;
  const live = options.live ?? true;
  const factory = options.eventSourceFactory ?? browserEventSourceFactory;

  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [entries, setEntries] = useState<readonly LeaderboardEntry[]>(() => {
    return client.cachedBoard(villainId, difficultyId)?.entries ?? [];
  });
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  // Kept in a ref so the stream handlers never close over a stale page.
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const refresh = useCallback(() => {
    setNonce((value) => value + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;

    const loadSnapshot = async (): Promise<void> => {
      const result = await client.leaderboard(villainId, difficultyId, limit);
      if (cancelled) {
        return;
      }
      if (result.ok) {
        setEntries(result.value.entries);
        // Only a non-streaming read owns the error slot. With a stream open the message
        // describes the stream, so a successful refetch must not wipe it.
        if (!live) {
          setError(null);
          setStatus('offline');
        }
      } else {
        setError(result.error);
        setStatus('offline');
      }
    };

    setStatus('connecting');
    void loadSnapshot();

    if (!live) {
      return () => {
        cancelled = true;
      };
    }

    const source = factory(client.leaderboardStreamUrl(villainId, difficultyId, limit));
    if (source === null) {
      setStatus('offline');
      setError('This browser cannot open a live stream');
      return () => {
        cancelled = true;
      };
    }

    source.addEventListener('snapshot', (event) => {
      if (cancelled) {
        return;
      }
      const page = parseSnapshot(event.data, villainId, difficultyId);
      if (page !== null) {
        setEntries(page.entries);
      }
      setStatus('live');
      setError(null);
    });

    source.addEventListener('update', (event) => {
      if (cancelled) {
        return;
      }
      const update = parseUpdate(event.data);
      if (update === null || update.villain_id !== villainId || update.difficulty_id !== difficultyId) {
        return;
      }
      setEntries(applyUpdate(entriesRef.current, update));
      // The push carries no display name or position for a new row, so the authoritative
      // page is refetched; the merged row keeps the board responsive in the meantime.
      void loadSnapshot();
    });

    source.onerror = () => {
      if (cancelled) {
        return;
      }
      // EventSource retries by itself. The snapshot is refetched so a reconnect starts
      // from current data instead of whatever the last frame said.
      setStatus('offline');
      setError('Live updates interrupted — retrying');
      void loadSnapshot();
    };

    return () => {
      cancelled = true;
      source.close();
    };
  }, [client, villainId, difficultyId, limit, live, factory, nonce]);

  return { status, entries, error, refresh };
}
