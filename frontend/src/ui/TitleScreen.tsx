/**
 * Title screen.
 *
 * The first thing a player sees: the game's name, a way in, and the one fact that matters
 * for a fan project — the trademark notice. The Iron Man rig hovers behind the title so
 * the slice shows a character immediately rather than a text card.
 *
 * The callsign field doubles as registration. A name is asked for once, stored by the API
 * client, and a server refusal is shown rather than being quietly downgraded to an offline
 * profile. It lives here because the flow has no separate roster step: title, map, hero,
 * fight.
 */

import { useState } from 'react';
import type { GameRules } from '../engine/rules';
import type { ApiClient, ApiResult, Profile } from '../api/client';
import { drawRig, glowSprites } from '../game/vfx/vectorRigs';
import { useRafCanvas } from './useRafCanvas';
import styles from './TitleScreen.module.css';

export interface TitleScreenProps {
  readonly rules: GameRules;
  readonly client: ApiClient;
  readonly onStart: (profile: Profile) => void;
  readonly onLeaderboard: () => void;
  readonly profileName: string | null;
  /** The bearer token another device needs to restore this profile. */
  readonly profileToken: string | null;
  /** Show the callsign form even when this browser already has a profile. */
  readonly showRegistration: boolean;
  readonly onShowRegistration: (show: boolean) => void;
}

const NAME_PATTERN = /^[A-Za-z0-9 _.-]{2,24}$/;

export function TitleScreen({
  rules,
  client,
  onStart,
  onLeaderboard,
  profileName,
  profileToken,
  showRegistration,
  onShowRegistration,
}: TitleScreenProps) {
  const [name, setName] = useState('');
  const [recoveryToken, setRecoveryToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const { ref } = useRafCanvas((ctx, time) => {
    drawRig(
      ctx,
      'iron_man_mk85',
      { action: 'idle', progress: 0, time, tier: 3, flash: 0 },
      { x: 1010, y: 610, scale: 1.9, facing: -1 },
      glowSprites(),
    );
  });

  const start = async (): Promise<void> => {
    if (busy) {
      return;
    }
    const stored = client.profile();
    if (profileName !== null && stored !== null) {
      onStart(stored);
      return;
    }

    const trimmed = name.trim();
    if (!NAME_PATTERN.test(trimmed)) {
      setError('Callsign must be 2–24 letters, digits, spaces, dots, dashes or underscores.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const result: ApiResult<Profile> = await client.register(trimmed);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onStart(result.value);
    } finally {
      setBusy(false);
    }
  };

  const recover = async (): Promise<void> => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await client.restore(recoveryToken);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onStart(result.value);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.screen} aria-labelledby="title-heading">
      <canvas ref={ref} className={styles.canvas} aria-hidden="true" />

      <div className={styles.copy}>
        <p className="comic-caption">{rules.game.title}</p>
        <h1 id="title-heading" className={styles.title}>
          Secret Wars
          <span className={styles.titleAccent}>Battleworld</span>
        </h1>
        <p className={styles.tagline}>
          Four heroes. Four Barons. One locked dome. Clear the domains and break the seal on
          Doomstadt.
        </p>

        {(profileName === null || showRegistration) && (
          <div className={styles.console}>
            <p className={styles.consoleLabel}>Player one</p>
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
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    void start();
                  }
                }}
              />
            </label>
            <details className={styles.recovery}>
              <summary>Recover an existing profile</summary>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>Recovery token</span>
                <input
                  className={styles.input}
                  value={recoveryToken}
                  type="password"
                  autoComplete="off"
                  placeholder="Paste a token from another device"
                  onChange={(event) => {
                    setRecoveryToken(event.target.value);
                  }}
                />
              </label>
              <button
                type="button"
                className="comic-button comic-button--ghost"
                disabled={busy || recoveryToken.trim().length === 0}
                onClick={() => {
                  void recover();
                }}
              >
                Restore profile
              </button>
            </details>
            {profileName !== null && (
              <button
                type="button"
                className="comic-button comic-button--ghost"
                disabled={busy}
                onClick={() => {
                  onShowRegistration(false);
                }}
              >
                Keep {profileName}
              </button>
            )}
          </div>
        )}

        {error !== null && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}

        <div className={styles.actions}>
          <button
            type="button"
            className="comic-button"
            disabled={busy}
            onClick={() => {
              void start();
            }}
          >
            Enter Battleworld
          </button>
          <button
            type="button"
            className="comic-button comic-button--ghost"
            onClick={onLeaderboard}
          >
            Hall of Records
          </button>
        </div>

        <p className={styles.profile}>
          {profileName === null
            ? 'You will be asked for a callsign before your first run.'
            : `Signed in as ${profileName}`}
        </p>
        {profileToken !== null && (
          <details className={styles.recovery}>
            <summary>Use this profile on another device</summary>
            <p>Copy this recovery token. It is the only key to this profile.</p>
            <code data-testid="recovery-token">{profileToken}</code>
          </details>
        )}
        {profileName !== null && !showRegistration && (
          <button
            type="button"
            className="comic-button comic-button--ghost"
            onClick={() => {
              onShowRegistration(true);
            }}
          >
            Play with a new name
          </button>
        )}
      </div>

      <p className={styles.legal}>
        Marvel characters are property of Marvel. This project is an unofficial, non-commercial
        fan work.
      </p>
    </section>
  );
}
