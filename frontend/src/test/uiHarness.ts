/**
 * Shared UI test helpers.
 *
 * The screens share three things a test needs: a client that never touches the network,
 * a sound engine that records instead of playing, and a frame clock the test steps.
 */

import { vi } from 'vitest';
import { ApiClient } from '../api/client';
import type { KeyValueStore } from '../api/client';
import { SoundEngine } from '../audio/soundEngine';

export function memoryStore(seed: Record<string, string> = {}): KeyValueStore {
  const data = new Map<string, string>(Object.entries(seed));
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

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

/** A client whose leaderboard calls answer from a fixed page, with no stream available. */
export function offlineClient(rows: readonly Record<string, unknown>[] = []): ApiClient {
  const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse({ entries: rows })));
  return new ApiClient({
    baseUrl: 'http://api.test',
    store: memoryStore(),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    makeId: () => 'local',
  });
}

/** A client that has never been asked anything and cannot reach a server. */
export function silentClient(): ApiClient {
  const fetchImpl = vi.fn(() => Promise.reject(new Error('offline')));
  return new ApiClient({
    baseUrl: 'http://api.test',
    store: memoryStore(),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    makeId: () => 'local',
  });
}

/** A sound engine with no Web Audio behind it, so playing is a recorded no-op. */
export function quietSound(): { readonly engine: SoundEngine; readonly play: ReturnType<typeof vi.fn> } {
  const engine = new SoundEngine(() => null);
  const play = vi.fn();
  engine.play = play;
  return { engine, play };
}
