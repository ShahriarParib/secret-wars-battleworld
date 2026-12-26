/**
 * The verified hero task game.
 *
 * A task's contract `game_id` selects one of the four hero trials. The simulation advances
 * only in fixed contract ticks and records only press ticks; the server rebuilds the run
 * and decides its score, rank, completion and reward.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GameRules } from '../engine/rules';
import type { SoundEngine } from '../audio/soundEngine';
import {
  createTrialTaskRun,
  encodeTrialTaskReplay,
  stepTrialTaskRun,
  type TrialTaskRun,
} from '../engine/trialTaskGame';
import { glowSprites } from '../game/vfx/vectorRigs';
import { Meter } from './Meter';
import { useRafCanvas } from './useRafCanvas';
import styles from './TrialScreen.module.css';

export interface TrialTaskGameScreenProps {
  readonly rules: GameRules;
  readonly sound: SoundEngine;
  readonly gameId: string;
  readonly heroId: string;
  readonly taskId: string;
  readonly taskName: string;
  readonly seed: number;
  readonly onFinished: (replay: string, completed: boolean, score: number) => void;
  readonly onBack: () => void;
}

const MAX_FRAME_MS = 50;
const RESULT_HOLD_MS = 900;
const COUNTDOWN_STEP_MS = 520;
type Phase = 'countdown' | 'playing' | 'paused' | 'over';

export function TrialTaskGameScreen(props: TrialTaskGameScreenProps) {
  const { rules, sound, gameId, heroId, taskId, taskName, seed, onFinished, onBack } = props;
  const tickMs = 1000 / rules.game.tick_rate_hz;
  const runRef = useRef<TrialTaskRun>(createTrialTaskRun(rules, gameId, seed));
  const pendingPressRef = useRef(false);
  const lastRef = useRef<number | null>(null);
  const carryRef = useRef(0);
  const finishedRef = useRef(false);
  const finishTimerRef = useRef<number | null>(null);
  const [phase, setPhase] = useState<Phase>('countdown');
  const phaseRef = useRef<Phase>('countdown');
  phaseRef.current = phase;
  const [count, setCount] = useState(3);
  const [, setViewTick] = useState(0);

  const trialName = useMemo(
    () => rules.trials.find((trial) => trial.id === gameId)?.name ?? gameId,
    [gameId, rules.trials],
  );

  const finish = useCallback(() => {
    const run = runRef.current;
    const result = stepTrialTaskRun(rules, run, false).result;
    const replay = encodeTrialTaskReplay({
      contract_version: rules.contract_version,
      game_id: gameId,
      task_id: taskId,
      hero_id: heroId,
      seed,
      ticks: run.tick,
      presses: run.presses,
    });
    finishedRef.current = true;
    phaseRef.current = 'over';
    setPhase('over');
    sound.play(result.completed ? 'perfect' : 'miss', { intensity: 0.9 });
    finishTimerRef.current = window.setTimeout(() => {
      onFinished(replay, result.completed, result.summary.score);
    }, RESULT_HOLD_MS);
  }, [gameId, heroId, onFinished, rules, seed, sound, taskId]);

  useEffect(
    () => () => {
      if (finishTimerRef.current !== null) {
        window.clearTimeout(finishTimerRef.current);
      }
    },
    [],
  );

  const { ref } = useRafCanvas((ctx) => {
    runRef.current.module.draw(ctx, runRef.current.state, glowSprites());
  });

  useEffect(() => {
    if (phase !== 'countdown') {
      return;
    }
    const timer = window.setTimeout(() => {
      if (count > 1) {
        sound.play('ui', { pitch: -2 });
        setCount(count - 1);
        return;
      }
      sound.play('good', { intensity: 0.9 });
      setCount(0);
      setPhase('playing');
    }, COUNTDOWN_STEP_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [count, phase, sound]);

  const togglePause = useCallback(() => {
    setPhase((current) => (current === 'playing' ? 'paused' : current === 'paused' ? 'playing' : current));
  }, []);

  useEffect(() => {
    const onVisibility = (): void => {
      if (document.hidden && phaseRef.current === 'playing') {
        setPhase('paused');
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    let frame = 0;
    const tick = (now: number): void => {
      const last = lastRef.current;
      lastRef.current = now;
      if (last !== null && !finishedRef.current && phaseRef.current === 'playing') {
        carryRef.current += Math.min(MAX_FRAME_MS, Math.max(0, now - last));
        while (carryRef.current >= tickMs && !finishedRef.current) {
          carryRef.current -= tickMs;
          const press = pendingPressRef.current;
          pendingPressRef.current = false;
          const stepped = stepTrialTaskRun(rules, runRef.current, press);
          runRef.current = stepped;
          if (press) {
            const grade = stepped.module.lastGrade(stepped.state);
            if (grade === 'perfect') {
              sound.play('perfect', { intensity: 0.9 });
            } else if (grade === 'good') {
              sound.play('good', { intensity: 0.8 });
            } else if (grade === 'miss') {
              sound.play('miss', { intensity: 0.8 });
            }
          }
          setViewTick((value) => (value + 1) % 100000);
          if (stepped.module.finished(stepped.state)) {
            finish();
          }
        }
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [finish, rules, sound, tickMs]);

  const press = useCallback(() => {
    if (!finishedRef.current && phaseRef.current === 'playing') {
      pendingPressRef.current = true;
    }
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.code === 'Space' || event.code === 'Enter') {
        event.preventDefault();
        press();
      } else if (event.code === 'KeyP') {
        event.preventDefault();
        togglePause();
      } else if (event.code === 'Escape') {
        onBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onBack, press, togglePause]);

  const run = runRef.current;
  const summary = run.module.summary(run.state);
  const remaining = run.module.timeLeftMs(run.state);
  const gauge = run.module.gauge(run.state);
  const grade = run.module.lastGrade(run.state);
  const accepting = run.module.accepting(run.state) && phase === 'playing';

  return (
    <section
      className={styles.screen}
      aria-labelledby="trial-task-heading"
      data-testid="task-game-screen"
      data-game-id={gameId}
      data-tick={String(run.tick)}
      data-phase={phase}
    >
      <header className={styles.head}>
        <p className="comic-caption">Hero task · {trialName}</p>
        <h1 id="trial-task-heading" className={styles.title}>{taskName}</h1>
        <p className={styles.lede}>{run.module.howToPlay}</p>
      </header>

      <div className={styles.hud}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Time</span>
          <span className={styles.statValue} data-testid="trial-time">{(remaining / 1000).toFixed(1)}s</span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Score</span>
          <span className={styles.statValue} data-testid="trial-score">{summary.score}</span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Rank</span>
          <span className={styles.statValue}>{summary.rank}</span>
        </div>
        <Meter
          label={gauge.label}
          tone="heat"
          value={gauge.value}
          max={gauge.max}
          text={String(Math.round(gauge.value))}
          testId="trial-gauge"
        />
      </div>

      <div className={styles.stage}>
        <canvas
          ref={ref}
          className={styles.canvas}
          aria-hidden="true"
          onPointerDown={press}
        />
        <button
          type="button"
          className={styles.lockButton}
          onClick={press}
          disabled={!accepting}
          data-testid="trial-lock"
        >
          {run.module.actionLabel}
        </button>
        {grade !== null && (
          <p className={`${styles.grade} ${styles[grade]}`} aria-live="polite">
            {grade.toUpperCase()}{run.module.lastBoosted(run.state) ? ' ×BOOST' : ''}
          </p>
        )}
        {phase === 'countdown' && <p className={styles.grade} role="status">{count}</p>}
        {phase === 'paused' && <p className={styles.grade} role="status">PAUSED</p>}
        {phase === 'over' && <p className={styles.grade} role="status">RUN COMPLETE</p>}
      </div>

      <footer className={styles.actions}>
        <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
          Leave task
        </button>
        <button
          type="button"
          className="comic-button comic-button--ghost"
          disabled={phase !== 'playing' && phase !== 'paused'}
          onClick={togglePause}
          data-testid="task-pause"
        >
          {phase === 'paused' ? 'Resume' : 'Pause'}
        </button>
      </footer>
    </section>
  );
}
