/**
 * The Mark 85 Arc Calibration trial screen.
 *
 * The simulation lives in `game/trials/arcCalibration.ts` and is pure; this component owns
 * only the clock and the input. Each animation frame advances the trial by the real
 * elapsed milliseconds (clamped, so a background tab cannot skip the whole run), and a
 * click, tap or Space locks the active arc.
 *
 * The seed is drawn once per run from the Web Crypto API. Trials are not submitted for
 * verification in this slice, so a client seed is honest: nothing here claims a score the
 * server has not seen.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GameRules } from '../engine/rules';
import type { SoundEngine } from '../audio/soundEngine';
import {
  arcTrialConfig,
  createTrial,
  drawTrial,
  isOverdrive,
  pressTrial,
  stepTrial,
  summariseTrial,
  timeRemainingMs,
} from '../game/trials/arcCalibration';
import type { TrialState } from '../game/trials/arcCalibration';
import { glowSprites } from '../game/vfx/vectorRigs';
import { Meter } from './Meter';
import { useRafCanvas } from './useRafCanvas';
import styles from './TrialScreen.module.css';

export interface TrialScreenProps {
  readonly rules: GameRules;
  readonly sound: SoundEngine;
  readonly onDone: (summary: { readonly score: number; readonly rank: string }) => void;
  readonly onBack: () => void;
}

/** Longest frame the trial will simulate, in milliseconds. */
const MAX_FRAME_MS = 50;

function newSeed(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buffer = new Uint32Array(1);
    crypto.getRandomValues(buffer);
    return buffer[0] ?? 1;
  }
  return (Date.now() >>> 0) || 1;
}

export function TrialScreen({ rules, sound, onDone, onBack }: TrialScreenProps) {
  const config = useMemo(() => arcTrialConfig(rules.trials), [rules]);
  const stateRef = useRef<TrialState>(createTrial(config, newSeed()));
  const lastRef = useRef<number | null>(null);
  const finishedRef = useRef(false);
  const [, setTick] = useState(0);
  const [summary, setSummary] = useState<ReturnType<typeof summariseTrial> | null>(null);

  const { ref } = useRafCanvas((ctx) => {
    drawTrial(ctx, stateRef.current, glowSprites());
  });

  // The clock. Painting is already driven by useRafCanvas; this effect advances the
  // simulation and refreshes the HUD at the same cadence.
  useEffect(() => {
    let frame = 0;

    const tick = (now: number): void => {
      const last = lastRef.current;
      lastRef.current = now;
      if (last !== null && !finishedRef.current) {
        const dt = Math.min(MAX_FRAME_MS, Math.max(0, now - last));
        stateRef.current = stepTrial(stateRef.current, dt);
        if (stateRef.current.phase === 'finished') {
          finishedRef.current = true;
          setSummary(summariseTrial(stateRef.current));
        }
        setTick((value) => (value + 1) % 100000);
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, []);

  const lock = useCallback(() => {
    const current = stateRef.current;
    if (current.phase !== 'running' || current.rearmMs > 0) {
      return;
    }
    const streakBefore = current.streak;
    const next = pressTrial(current);
    stateRef.current = next;
    const result = next.lastLock;
    if (result === null) {
      return;
    }
    if (result.grade === 'perfect') {
      sound.play('perfect', { intensity: 0.9, pitch: Math.min(12, streakBefore) });
    } else if (result.grade === 'good') {
      sound.play('good', { intensity: 0.8, pitch: Math.min(8, streakBefore) });
    } else {
      sound.play('miss', { intensity: 0.8 });
    }
    setTick((value) => (value + 1) % 100000);
  }, [sound]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.code === 'Space' || event.code === 'Enter') {
        event.preventDefault();
        lock();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [lock]);

  const state = stateRef.current;
  const remaining = timeRemainingMs(state);
  const overdrive = isOverdrive(config.arc, state.streak);

  return (
    <section className={styles.screen} aria-labelledby="trial-heading">
      <header className={styles.head}>
        <p className="comic-caption">{config.name}</p>
        <h1 id="trial-heading" className={styles.title}>
          Calibrate the arc reactor
        </h1>
        <p className={styles.lede}>
          Press <kbd className={styles.key}>Space</kbd> or click when the needle crosses the gold
          band. Four hits in a row ignite Overdrive.
        </p>
      </header>

      <div className={styles.hud}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Time</span>
          <span className={styles.statValue} data-testid="trial-time">
            {(remaining / 1000).toFixed(1)}s
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Score</span>
          <span className={styles.statValue} data-testid="trial-score">
            {state.score}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Streak</span>
          <span className={`${styles.statValue} ${overdrive ? styles.overdrive : ''}`}>
            {state.streak}
            {overdrive ? ' ⚡' : ''}
          </span>
        </div>
        <Meter
          label="Heat"
          tone="heat"
          value={state.heat}
          max={config.arc.heat_max_pct}
          text={`${String(state.heat)}%`}
          testId="trial-heat"
        />
      </div>

      <div className={styles.stage}>
        <canvas
          ref={ref}
          className={styles.canvas}
          aria-hidden="true"
          onPointerDown={() => {
            lock();
          }}
        />
        <button
          type="button"
          className={styles.lockButton}
          onClick={() => {
            lock();
          }}
          disabled={state.phase !== 'running'}
          data-testid="trial-lock"
        >
          LOCK
        </button>

        {state.lastLock !== null && (
          <p className={`${styles.grade} ${styles[state.lastLock.grade]}`} aria-live="polite">
            {state.lastLock.grade.toUpperCase()}
            {state.lastLock.overdrive ? ' ×OVERDRIVE' : ''}
          </p>
        )}
      </div>

      {summary !== null ? (
        <div className={`comic-panel ${styles.summary}`} data-testid="trial-summary">
          <p className="comic-caption">Trial complete</p>
          <h2 className={styles.summaryTitle}>
            Rank {summary.rank} — {summary.score} pts
          </h2>
          <p className={styles.summaryBody}>
            {summary.perfects} perfect · {summary.goods} good · {summary.misses} miss · best streak{' '}
            {summary.bestStreak}
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              className="comic-button"
              onClick={() => {
                onDone({ score: summary.score, rank: summary.rank });
              }}
            >
              Back to Battleworld
            </button>
          </div>
        </div>
      ) : (
        <footer className={styles.actions}>
          <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
            Abandon trial
          </button>
        </footer>
      )}
    </section>
  );
}
