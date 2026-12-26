/**
 * The real-time duel screen.
 *
 * One hero stands in its fixed entry zone, one villain stands in its own, and the two
 * trade attacks on a shared clock. The screen owns an `RtCombat`, advances it with the
 * real frame clock and renders it three ways: the HUD as DOM, the arena on a canvas, and
 * the input as a short row of buttons that say the same thing as their keys.
 *
 * Keyboard: `W`/`↑`/`Space` jumps, `S`/`↓`/`C` toggles the crouch, `1`–`3` select the
 * hero's contract attacks, `Enter` fires the selected attack, `4`–`6` spend the tools the
 * hero carried in, and `Escape` leaves the fight. Clicking the villain marks the body part
 * under the pointer. Selection and targeting are presentation state until Enter records one
 * tick-indexed cast.
 *
 * Nothing here decides damage. Every input is offered to `RtCombat`, which records it
 * against the tick it lands on and lets the engine accept or refuse it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AbilitySlot, EntrySide, GameRules } from '../engine/rules';
import { findBodyPartByRegion } from '../engine/rules';
import type { SoundEngine } from '../audio/soundEngine';
import { computeViewport, toLogicalPoint } from '../engine/canvasViewport';
import type { RtReplay } from '../engine/rtReplay';
import type { RtCombat, RtResult, RtView } from '../game/rtCombat';
import { RtCombat as RtCombatPresenter } from '../game/rtCombat';
import { rigRegionAt } from '../game/vfx/vectorRigs';
import { drawRtStage, villainPlacement, villainRigKind } from '../game/rtStage';
import { Meter } from './Meter';
import { useRafCanvas } from './useRafCanvas';
import styles from './RealtimeScreen.module.css';

export interface RealtimeScreenProps {
  readonly rules: GameRules;
  readonly sound: SoundEngine;
  readonly villainId: string;
  readonly difficultyId: string;
  /** The one hero on the field. */
  readonly heroId: string;
  readonly heroTier: number;
  /** Which side of the villain the hero enters from. */
  readonly side: EntrySide;
  /** Consumable tools carried into this fight. */
  readonly tools: readonly string[];
  /** Permanent upgrades the hero owns. */
  readonly upgrades: readonly string[];
  /** Levels authorized for this opening state. */
  readonly attackLevels: Readonly<Record<AbilitySlot, number>>;
  readonly seed: number;
  /** Play a recorded fight back instead of accepting input. */
  readonly replay?: RtReplay;
  readonly onFinished: (result: RtResult) => void;
  readonly onAbandon: () => void;
}

/** Longest frame the stage will simulate, in milliseconds. */
const MAX_FRAME_MS = 50;

const SLOT_KEYS: Readonly<Record<string, AbilitySlot>> = {
  Digit1: 'basic',
  Digit2: 'skill',
  Digit3: 'ult',
  Numpad1: 'basic',
  Numpad2: 'skill',
  Numpad3: 'ult',
};

const JUMP_KEYS: Readonly<Record<string, boolean>> = {
  KeyW: true,
  ArrowUp: true,
  Space: true,
  KeyL: true,
};

const CROUCH_KEYS: Readonly<Record<string, boolean>> = {
  KeyS: true,
  ArrowDown: true,
  KeyC: true,
};

/** Keys `4`–`6` spend the first three tools the hero carried in. */
const TOOL_KEYS: readonly string[] = ['Digit4', 'Digit5', 'Digit6'];

export function RealtimeScreen(props: RealtimeScreenProps) {
  const {
    rules,
    sound,
    villainId,
    difficultyId,
    heroId,
    heroTier,
    side,
    tools,
    upgrades,
    attackLevels,
    seed,
    replay,
  } = props;
  const combat: RtCombat = useMemo(
    () =>
      new RtCombatPresenter({
        rules,
        sound,
        setup: {
          villainId,
          difficultyId,
          heroId,
          heroTier,
          side,
          tools,
          upgrades,
          attackLevels: {
            basic: attackLevels.basic,
            skill: attackLevels.skill,
            ult: attackLevels.ult,
          },
          seed,
        },
        ...(replay === undefined ? {} : { replay }),
      }),
    [
      rules,
      sound,
      villainId,
      difficultyId,
      heroId,
      heroTier,
      side,
      tools,
      upgrades,
      attackLevels.basic,
      attackLevels.skill,
      attackLevels.ult,
      seed,
      replay,
    ],
  );

  const [view, setView] = useState<RtView>(() => combat.view());
  const [countdown, setCountdown] = useState(3);
  const [paused, setPaused] = useState(false);
  const countdownRef = useRef(3);
  const pausedRef = useRef(false);
  const finishedRef = useRef(false);
  const lastRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Held in a ref so a parent re-render cannot restart the stage clock mid-fight.
  const onFinishedRef = useRef(props.onFinished);
  onFinishedRef.current = props.onFinished;
  const onAbandonRef = useRef(props.onAbandon);
  onAbandonRef.current = props.onAbandon;

  useEffect(() => combat.subscribe(setView), [combat]);

  // The engine starts on its own clock, so the screen holds it behind a short countdown.
  // This is presentation only: no tick or recorded action changes because of it.
  useEffect(() => {
    if (replay !== undefined) {
      countdownRef.current = 0;
      setCountdown(0);
      return;
    }
    const timer = window.setInterval(() => {
      const next = Math.max(0, countdownRef.current - 1);
      countdownRef.current = next;
      setCountdown(next);
      if (next === 0) {
        window.clearInterval(timer);
      }
    }, 650);
    return () => {
      window.clearInterval(timer);
    };
  }, [replay]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  // Leaving the tab pauses a live fight, so the player never returns to a lost duel.
  useEffect(() => {
    if (replay !== undefined) {
      return;
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        setPaused(true);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [replay]);

  const { ref } = useRafCanvas((ctx) => {
    const current = combat.view();
    const shake = combat.vfx.shakeOffset;
    drawRtStage(
      ctx,
      rules,
      {
        state: current.state,
        visuals: current.visuals,
        heroPose: current.heroPose,
        villainPose: current.villainPose,
        time: current.time,
        shake,
        aimedPartId: current.aimedPartId,
      },
      (paintCtx) => {
        combat.vfx.draw(paintCtx);
      },
    );
  });

  // The stage clock.
  useEffect(() => {
    let frame = 0;

    const tick = (now: number): void => {
      const last = lastRef.current;
      lastRef.current = now;
      if (last !== null && countdownRef.current === 0 && !pausedRef.current) {
        combat.update(Math.min(MAX_FRAME_MS, Math.max(0, now - last)));
        // A playback stays on its final frame so the result can be reviewed; only a live
        // fight reports a result to the application.
        if (!finishedRef.current && replay === undefined) {
          const result = combat.getResult();
          if (result !== null) {
            finishedRef.current = true;
            onFinishedRef.current(result);
          }
        }
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [combat, replay]);

  const attack = useCallback(() => {
    if (pausedRef.current || countdownRef.current > 0) {
      return;
    }
    combat.cast(combat.selected);
  }, [combat]);

  // A primary press on a villain body part marks it and fires the selected attack.
  const pickPart = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (
        replay !== undefined ||
        event.button !== 0 ||
        pausedRef.current ||
        countdownRef.current > 0
      ) {
        return;
      }
      const canvas = canvasRef.current;
      if (canvas === null) {
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const viewport = computeViewport(
        rect.width || 1,
        rect.height || 1,
        window.devicePixelRatio || 1,
      );
      const point = toLogicalPoint(
        viewport,
        (event.clientX - rect.left) * viewport.pixel_ratio,
        (event.clientY - rect.top) * viewport.pixel_ratio,
      );
      const current = combat.view();
      const region = rigRegionAt(
        villainRigKind(villainId),
        current.villainPose,
        villainPlacement(current.state),
        point,
      );
      if (region === null) {
        return;
      }
      const part = findBodyPartByRegion(rules, region);
      if (part !== undefined) {
        combat.aim(part.id);
        combat.cast(combat.selected);
      }
    },
    [combat, replay, rules, villainId],
  );

  useEffect(() => {
    if (replay !== undefined) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.code === 'Escape') {
        onAbandonRef.current();
        return;
      }
      if (event.code === 'KeyP') {
        setPaused((value) => !value);
        return;
      }
      if (pausedRef.current || countdownRef.current > 0) {
        return;
      }
      if (JUMP_KEYS[event.code] === true) {
        event.preventDefault();
        if (!event.repeat) {
          combat.jump();
        }
        return;
      }
      if (CROUCH_KEYS[event.code] === true) {
        event.preventDefault();
        if (!event.repeat) {
          combat.crouch(!combat.view().state.hero.crouching);
        }
        return;
      }
      const slot = SLOT_KEYS[event.code];
      if (slot !== undefined) {
        combat.select(slot);
        return;
      }
      if (event.code === 'Enter' || event.code === 'NumpadEnter') {
        event.preventDefault();
        if (!event.repeat) {
          combat.cast(combat.selected);
        }
        return;
      }
      const toolIndex = TOOL_KEYS.indexOf(event.code);
      if (toolIndex >= 0) {
        const tool = combat.view().tools[toolIndex];
        if (tool !== undefined) {
          combat.useTool(tool.id);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [combat, replay]);

  const hero = view.state.hero;
  const villain = view.state.villain;
  const villainShare = villain.max_hp > 0 ? villain.hp / villain.max_hp : 0;
  const aimedPart = view.parts.find((part) => part.selected);

  return (
    <section
      className={`${styles.screen} ${hero.hp / hero.max_hp < 0.3 ? styles.danger : ''}`}
      aria-labelledby="rt-heading"
      data-testid="rt-screen"
      data-tick={view.state.tick}
      data-casts={view.state.casts}
    >
      <h1 id="rt-heading" className="visually-hidden">
        {hero.name} versus {villain.name}
      </h1>

      <div className={styles.hud}>
        <div className={`comic-panel ${styles.card}`}>
          <p className="comic-caption">
            {hero.name}
            {hero.jump_ticks > 0 ? ' — JUMPING' : hero.crouching ? ' — CROUCHING' : ''}
          </p>
          <Meter
            label="HP"
            tone="hp"
            value={hero.hp}
            max={hero.max_hp}
            text={`${String(hero.hp)} / ${String(hero.max_hp)}`}
            testId="hero-hp"
          />
          <Meter
            label="Energy"
            tone="energy"
            value={hero.energy}
            max={rules.game.energy_max}
            text={`${String(hero.energy)} / ${String(rules.game.energy_max)}`}
            testId="hero-energy"
          />
          {hero.shield > 0 && <p className={styles.statLine}>Shield {hero.shield}</p>}
        </div>

        <div className={`comic-panel ${styles.card}`}>
          <p className="comic-caption">
            {villain.name}
            {villain.stun_ticks > 0 ? ' — STUNNED' : ''}
            {villain.overload_ticks > 0 ? ' — OVERLOAD' : ''}
            {villain.stagger_ticks > 0 ? ' — ARMOR BROKEN' : ''}
          </p>
          <Meter
            label="HP"
            tone="hp"
            value={villain.hp}
            max={villain.max_hp}
            text={`${String(villain.hp)} / ${String(villain.max_hp)}`}
            testId="villain-hp"
          />
          <div className={styles.pips} aria-label="Armor pips" data-testid="armor-pips">
            <span className={styles.pipLabel}>Armor</span>
            {Array.from({ length: villain.break_pips }, (_, index) => (
              <span
                key={index}
                className={`${styles.pip} ${index < villain.armor_pips ? styles.pipFull : ''}`}
              />
            ))}
          </div>
          <Meter
            label="Rage"
            tone="rage"
            value={villain.rage}
            max={rules.combat.rage.max}
            text={`${String(villain.rage)} / ${String(rules.combat.rage.max)}`}
            testId="villain-rage"
          />
          {villainShare < 0.3 && <p className={styles.warn}>Target is nearly down</p>}
        </div>
      </div>

      <div className={styles.stage}>
        <canvas
          ref={(node) => {
            canvasRef.current = node;
            ref.current = node;
          }}
          className={styles.canvas}
          aria-hidden="true"
          data-testid="rt-canvas"
          onPointerDown={replay === undefined ? pickPart : undefined}
        />

        {view.incoming !== null && (
          <p className={styles.cue} data-testid="rt-cue" aria-live="assertive">
            {view.incoming.posture === 'jump'
              ? 'JUMP — W'
              : view.incoming.posture === 'crouch'
                ? 'CROUCH — S'
                : 'UNBLOCKABLE — KEEP ATTACKING'}
            <span className={styles.cueTime}>
              {(view.incoming.ticksLeft / rules.game.tick_rate_hz).toFixed(1)}s
            </span>
          </p>
        )}

        {view.banner !== null && (
          <p className={styles.banner} data-testid="rt-banner" aria-live="polite">
            {view.banner}
          </p>
        )}

        {view.combo > 1 && (
          <p className={styles.combo} data-testid="rt-combo">
            {view.combo} HIT COMBO
          </p>
        )}

        {countdown > 0 && replay === undefined && (
          <div className={styles.countdown} data-testid="rt-countdown" aria-live="assertive">
            <span>GET READY</span>
            <strong>{countdown}</strong>
          </div>
        )}

        {paused && countdown === 0 && replay === undefined && (
          <button
            type="button"
            className={styles.paused}
            data-testid="rt-paused"
            onClick={() => {
              setPaused(false);
            }}
          >
            <strong>PAUSED</strong>
            <span>Press P or tap to continue</span>
          </button>
        )}
      </div>

      {replay === undefined && (
        <div className={styles.controls}>
          {view.buttons.map((button, index) => (
            <button
              key={button.slot}
              type="button"
              className={`${styles.skill} ${button.selected ? styles.skillSelected : ''} ${button.enabled ? '' : styles.skillWaiting}`}
              aria-pressed={button.selected}
              disabled={paused || countdown > 0}
              onClick={() => {
                combat.select(button.slot);
              }}
              data-testid={`skill-${button.slot}`}
            >
              <span className={styles.skillKey}>{String(index + 1)}</span>
              <span className={styles.skillName}>{button.name}</span>
              <span
                className={styles.chargePips}
                aria-label={`${String(button.charges)} of ${String(button.max_charges)} charges`}
              >
                {Array.from({ length: button.max_charges }, (_, index) => (
                  <span
                    key={index}
                    className={`${styles.chargePip} ${index < button.charges ? styles.chargePipFull : ''}`}
                  />
                ))}
              </span>
              {button.reload_ticks > 0 && (
                <span
                  className={styles.reload}
                  role="progressbar"
                  aria-label={`${button.name} reload`}
                  aria-valuemin={0}
                  aria-valuemax={button.reload_total}
                  aria-valuenow={button.reload_total - button.reload_ticks}
                  data-testid={`reload-${button.slot}`}
                >
                  <span
                    className={styles.reloadFill}
                    style={
                      {
                        '--reload': String(
                          1 - button.reload_ticks / Math.max(1, button.reload_total),
                        ),
                      } as React.CSSProperties
                    }
                  />
                </span>
              )}
              <span className={styles.skillMeta}>
                Level {button.level} · {button.power_pct}% damage · {button.charges}/{button.max_charges} charges
                {button.energy_cost > 0 ? ` · ${String(button.energy_cost)} energy` : ''}
                {button.waiting_reason === null ? '' : ` · ${button.waiting_reason}`}
              </span>
            </button>
          ))}
          <button
            type="button"
            className={styles.attack}
            disabled={paused || countdown > 0 || !view.buttons.find((button) => button.selected)?.enabled}
            onClick={attack}
            data-testid="rt-attack"
          >
            <span className={styles.skillKey}>Enter</span>
            <span className={styles.skillName}>Attack</span>
            <span className={styles.skillMeta}>
              {view.buttons.find((button) => button.selected)?.waiting_reason ?? 'Fire selected attack'}
            </span>
          </button>
          <button
            type="button"
            className={styles.posture}
            disabled={hero.jump_ticks > 0}
            onClick={() => {
              combat.jump();
            }}
            data-testid="rt-jump"
          >
            <span className={styles.skillKey}>W</span>
            <span className={styles.skillName}>Jump</span>
            <span className={styles.skillMeta}>Over slams and volleys</span>
          </button>
          <button
            type="button"
            className={styles.posture}
            aria-pressed={hero.crouching}
            disabled={hero.jump_ticks > 0}
            onClick={() => {
              combat.crouch(!hero.crouching);
            }}
            data-testid="rt-crouch"
          >
            <span className={styles.skillKey}>S</span>
            <span className={styles.skillName}>{hero.crouching ? 'Stand' : 'Crouch'}</span>
            <span className={styles.skillMeta}>Under beams</span>
          </button>
          {view.tools.map((tool, index) => (
            <button
              key={tool.id}
              type="button"
              className={styles.tool}
              disabled={!tool.enabled}
              onClick={() => {
                combat.useTool(tool.id);
              }}
              data-testid={`rt-tool-${tool.id}`}
            >
              <span className={styles.skillKey}>{String(index + 4)}</span>
              <span className={styles.skillName}>{tool.name}</span>
              <span className={styles.skillMeta}>{tool.description}</span>
            </button>
          ))}
          <button
            type="button"
            className={styles.utility}
            aria-pressed={paused}
            onClick={() => {
              setPaused((value) => !value);
            }}
            data-testid="rt-pause"
          >
            <span className={styles.skillKey}>P</span>
            <span className={styles.skillName}>{paused ? 'Resume' : 'Pause'}</span>
          </button>
          <button
            type="button"
            className={styles.utility}
            onClick={props.onAbandon}
          >
            <span className={styles.skillName}>Retreat</span>
          </button>
        </div>
      )}

      {replay === undefined && (
        <p className={styles.aimLine} data-testid="rt-aim">
          {aimedPart === undefined
            ? `No body part marked — Enter uses the contract default (${rules.combat.body_parts.default_id}).`
            : `Target: ${aimedPart.name} — click the villain again to clear.`}
        </p>
      )}

      {replay !== undefined && (
        <div className={styles.controls}>
          <p className="comic-caption" data-testid="rt-replay-status">
            Replay · tick {view.state.tick} of {replay.ticks}
          </p>
          <button
            type="button"
            className="comic-button comic-button--ghost"
            onClick={props.onAbandon}
          >
            Back to the result
          </button>
        </div>
      )}
    </section>
  );
}
