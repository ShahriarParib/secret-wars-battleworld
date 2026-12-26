/**
 * Where a profile's progression lives between sessions.
 *
 * The store is the same `KeyValueStore` the API client uses, so a browser gets
 * `localStorage` and a test gets an in-memory map. What comes back out is parsed by
 * `parseProgression` before anything reads it: a stored profile is data, not a promise.
 *
 * The cache is deliberately not authoritative for an online profile. It remembers the last
 * server revision this device saw so a later write can prove it is not stale, and it lets
 * the game keep playing when the server cannot be reached. Offline progress is never
 * merged into a newer server profile implicitly: that would let an old device overwrite
 * coins and counters earned elsewhere.
 */

import type { GameRules } from '../engine/rules';
import type { Progression } from '../engine/progression';
import { createProgression, parseProgression } from '../engine/progression';
import type { KeyValueStore } from './client';
import { defaultStore } from './client';

const STORAGE_NAMESPACE = 'swb';
const PROGRESS_KEY = `${STORAGE_NAMESPACE}.progress.v1`;
const REVISION_KEY = `${STORAGE_NAMESPACE}.progress-revision.v1`;
const DEFEATED_BARONS_KEY = `${STORAGE_NAMESPACE}.defeated-barons.v1`;

export interface ProgressionStore {
  read(rules: GameRules): Progression;
  write(progression: Progression): void;
  revision(): number | null;
  writeRevision(revision: number): void;
  defeatedBarons(): string[];
  writeDefeatedBarons(ids: readonly string[]): void;
}

export function createProgressionStore(store: KeyValueStore = defaultStore()): ProgressionStore {
  return {
    read(rules) {
      const raw = store.getItem(PROGRESS_KEY);
      if (raw === null) {
        return createProgression(rules);
      }
      try {
        return parseProgression(rules, JSON.parse(raw) as unknown);
      } catch {
        return createProgression(rules);
      }
    },
    write(progression) {
      try {
        store.setItem(PROGRESS_KEY, JSON.stringify(progression));
      } catch {
        // A full or read-only store costs the cache, not the session.
      }
    },
    revision() {
      const raw = store.getItem(REVISION_KEY);
      if (raw === null) {
        return null;
      }
      const revision = Number(raw);
      return Number.isInteger(revision) && revision >= 0 ? revision : null;
    },
    writeRevision(revision) {
      try {
        store.setItem(REVISION_KEY, String(revision));
      } catch {
        // Without the revision the next online write safely re-reads instead.
      }
    },
    defeatedBarons() {
      const raw = store.getItem(DEFEATED_BARONS_KEY);
      if (raw === null) {
        return [];
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
      } catch {
        return [];
      }
    },
    writeDefeatedBarons(ids) {
      try {
        store.setItem(DEFEATED_BARONS_KEY, JSON.stringify([...new Set(ids)]));
      } catch {
        // Losing this cache only means the next server sync must restore the campaign.
      }
    },
  };
}
