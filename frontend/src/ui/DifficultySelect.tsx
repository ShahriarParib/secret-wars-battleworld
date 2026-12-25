/**
 * Difficulty select and callsign capture.
 *
 * Difficulty is a contract value: the screen lists what `rules.difficulty` says and shows
 * the multiplier it will apply to the score. Nothing here picks a number.
 *
 * The callsign field doubles as registration. A name is asked for once and stored by the
 * API client; a failed registration with a usable server answer (a rejected name) is shown
 * as an error rather than silently downgraded to an offline profile.
 */

import { useState } from 'react';
import type { GameRules } from '../engine/rules';
import type { ApiClient, ApiResult, Profile } from '../api/client';
import styles from './DifficultySelect.module.css';

export interface DifficultySelectProps {
  readonly rules: GameRules;
  readonly client: ApiClient;
  readonly profile: Profile | null;
  readonly onConfirmed: (difficultyId: string, profile: Profile) => void;
  readonly onBack: () => void;
}

const NAME_PATTERN = /^[A-Za-z0-9 _.-]{2,24}$/;

export function DifficultySelect({
  rules,
  client,
  profile,
  onConfirmed,
  onBack,
}: DifficultySelectProps) {
  const [name, setName] = useState(profile?.display_name ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const choose = async (difficultyId: string): Promise<void> => {
    if (busy) {
      return;
    }
    const trimmed = name.trim();
    if (profile === null && !NAME_PATTERN.test(trimmed)) {
      setError('Callsign must be 2–24 letters, digits, spaces, dots, dashes or underscores.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      let current: Profile | null = profile;
      if (current === null) {
        const result: ApiResult<Profile> = await client.register(trimmed);
        if (!result.ok) {
          setError(result.error);
          return;
        }
        current = result.value;
      }
      onConfirmed(difficultyId, current);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.screen} aria-labelledby="difficulty-heading">
      <header className={styles.head}>
        <p className="comic-caption">Step one</p>
        <h1 id="difficulty-heading" className={styles.title}>
          Choose your threat level
        </h1>
        <p className={styles.lede}>
          Difficulty scales the score, not the enemy. Every Baron fights with the numbers in the
          contract.
        </p>
      </header>

      {profile === null && (
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Callsign</span>
          <input
            className={styles.input}
            value={name}
            maxLength={24}
            autoComplete="off"
            placeholder="Tony Stark"
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
        </label>
      )}

      {error !== null && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}

      <ul className={styles.cards}>
        {rules.difficulty.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              className={styles.card}
              disabled={busy}
              onClick={() => {
                void choose(entry.id);
              }}
            >
              <span className={styles.cardName}>{entry.id}</span>
              <span className={styles.cardMult}>×{entry.multiplier.toFixed(2)}</span>
              <span className={styles.cardNote}>score multiplier {entry.multiplier_pct}%</span>
            </button>
          </li>
        ))}
      </ul>

      <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
        Back
      </button>
    </section>
  );
}
