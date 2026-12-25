/**
 * The hero trial screen.
 *
 * The simulation lives in `game/trials/` and is pure; this component owns only the clock
 * and the input. Each animation frame advances the trial by the real elapsed milliseconds
 * (clamped, so a background tab cannot skip the whole run), and a click, tap or Space
 * presses the trial's one control.
 *
 * Which mini-game runs is decided by the selected trial id, so the screen is the same for
 * all four: the module behind it supplies the rules, the paint and the words.
 *
 * The seed is drawn once per run from the Web Crypto API. Trials are not submitted for
 * verification in this slice, so a client seed is honest: nothing here claims a score the
 * server has not seen.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GameRules } from '../engine/rules';
import type { SoundEngine } from '../audio/soundEngine';
import { trialModule } from '../game/trials';
import type { AnyTrialModule } from '../game/trials';
import type { TrialSummary } from '../game/trials/trialCommon';
import { glowSprites } from '../game/vfx/vectorRigs';
import { Meter } from './Meter';
import { useRafCanvas } from './useRafCanvas';
import styles from './TrialScreen.module.css';

export interface TrialScreenProps {
  readonly rules: GameRules;
  readonly sound: SoundEngine;
  /** The contract trial to run. Defaults to the one this slice shipped with. */
  readonly trialId?: string;
  readonly onDone: (summary: { readonly score: number; readonly rank: string }) => void;
  readonly onBack: () => void;
}

/** Longest frame the trial will simulate, in milliseconds. */
const MAX_FRAME_MS = 50;

const DEFAULT_TRIAL_ID = 'arc_calibration';

function newSeed(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buffer = new Uint32Array(1);
    crypto.getRandomValues(buffer);
    return buffer[0] ?? 1;
  }
  return (Date.now() >>> 0) || 1;
}

function moduleFor(trialId: string): AnyTrialModule {
  const found = trialModule(trialId);
  if (found === undefined) {
    throw new Error(`no trial mini-game for ${trialId}`);
  }
  return found;
}

export function TrialScreen({ rules, sound, trialId, onDone, onBack }: TrialScreenProps) {
  const module = useMemo(() => moduleFor(trialId ?? DEFAULT_TRIAL_ID), [trialId]);
  const config = useMemo(() => module.config(rules.trials, module.id), [module, rules]);
  const trialName = rules.trials.find((trial) => trial.id === module.id)?.name ?? module.id;

  const stateRef = useRef(module.create(config, newSeed()));
  const lastRef = useRef<number | null>(null);
  const finishedRef = useRef(false);
  const [, setTick] = useState(0);
  const [summary, setSummary] = useState<TrialSummary | null>(null);

  const { ref } = useRafCanvas((ctx) => {
    module.draw(ctx, stateRef.current, glowSprites());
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
        stateRef.current = module.step(stateRef.current, dt);
        if (module.finished(stateRef.current)) {
          finishedRef.current = true;
          setSummary(module.summary(stateRef.current));
        }
        setTick((value) => (value + 1) % 100000);
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [module]);

  const press = useCallback(() => {
    const current = stateRef.current;
    if (!module.accepting(current)) {
      return;
    }
    const streakBefore = module.streak(current);
    const next = module.press(current);
    stateRef.current = next;
    const grade = module.lastGrade(next);
    if (grade === null) {
      return;
    }
    if (grade === 'perfect') {
      sound.play('perfect', { intensity: 0.9, pitch: Math.min(12, streakBefore) });
    } else if (grade === 'good') {
      sound.play('good', { intensity: 0.8, pitch: Math.min(8, streakBefore) });
    } else {
      sound.play('miss', { intensity: 0.8 });
    }
    setTick((value) => (value + 1) % 100000);
  }, [module, sound]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.code === 'Space' || event.code === 'Enter') {
        event.preventDefault();
        press();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [press]);

  const state = stateRef.current;
  const remaining = module.timeLeftMs(state);
  const gauge = module.gauge(state);
  const grade = module.lastGrade(state);

  return (
    <section className={styles.screen} aria-labelledby="trial-heading">
      <header className={styles.head}>
        <p className="comic-caption">{trialName}</p>
        <h1 id="trial-heading" className={styles.title}>
          {module.heading}
        </h1>
        <p className={styles.lede}>{module.howToPlay}</p>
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
            {module.summary(state).score}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Streak</span>
          <span className={styles.statValue}>{module.streak(state)}</span>
        </div>
        <Meter
          label={gauge.label}
          tone="heat"
          value={gauge.value}
          max={gauge.max}
          text={`${String(Math.round(gauge.value))}`}
          testId="trial-gauge"
        />
      </div>

      <div className={styles.stage}>
        <canvas
          ref={ref}
          className={styles.canvas}
          aria-hidden="true"
          onPointerDown={() => {
            press();
          }}
        />
        <button
          type="button"
          className={styles.lockButton}
          onClick={() => {
            press();
          }}
          disabled={!module.accepting(state)}
          data-testid="trial-lock"
        >
          {module.actionLabel}
        </button>

        {grade !== null && (
          <p className={`${styles.grade} ${styles[grade]}`} aria-live="polite">
            {grade.toUpperCase()}
            {module.lastBoosted(state) ? ' ×BOOST' : ''}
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
