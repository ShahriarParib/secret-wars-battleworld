/**
 * The real-time fight screen.
 *
 * Owns an `RtCombat`, advances it with the real frame clock, and renders it three ways at
 * once: the HUD as DOM (so it is reachable and testable), the arena, rigs, telegraphs and
 * travelling attacks on a canvas, and the input as buttons plus keyboard shortcuts.
 *
 * Keyboard: `WASD` or the arrow keys move, `Shift` or `K` dashes along the held direction,
 * `Space` or `J` guards, `1`–`3` fire the hero's contract slots and `Escape` leaves the
 * fight. Clicking or tapping the villain aims the next ability at the body part under the
 * pointer. Every button says the same thing, so the shortcuts are discoverable.
 *
 * Nothing here decides damage. Every input is offered to `RtCombat`, which records it
 * against the tick it lands on and lets the engine accept or refuse it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AbilitySlot, GameRules } from '../engine/rules';
import { findBodyPartByRegion } from '../engine/rules';
import type { SoundEngine } from '../audio/soundEngine';
import { computeViewport, toLogicalPoint } from '../engine/canvasViewport';
import { fieldHero } from '../engine/realtimeEngine';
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

const MOVE_KEYS: Readonly<Record<string, { readonly dx: -1 | 0 | 1; readonly dy: -1 | 0 | 1 }>> = {
  KeyW: { dx: 0, dy: -1 },
  ArrowUp: { dx: 0, dy: -1 },
  KeyS: { dx: 0, dy: 1 },
  ArrowDown: { dx: 0, dy: 1 },
  KeyA: { dx: -1, dy: 0 },
  ArrowLeft: { dx: -1, dy: 0 },
  KeyD: { dx: 1, dy: 0 },
  ArrowRight: { dx: 1, dy: 0 },
};

const DASH_KEYS: Readonly<Record<string, boolean>> = {
  ShiftLeft: true,
  ShiftRight: true,
  KeyK: true,
};

const GUARD_KEYS: Readonly<Record<string, boolean>> = {
  Space: true,
  KeyJ: true,
};

export function RealtimeScreen(props: RealtimeScreenProps) {
  const { rules, sound, villainId, difficultyId, heroId, heroTier, seed, replay } = props;
  const combat: RtCombat = useMemo(
    () =>
      new RtCombatPresenter({
        rules,
        sound,
        setup: { villainId, difficultyId, heroId, heroTier, seed },
        ...(replay === undefined ? {} : { replay }),
      }),
    [rules, sound, villainId, difficultyId, heroId, heroTier, seed, replay],
  );

  const [view, setView] = useState<RtView>(() => combat.view());
  const finishedRef = useRef(false);
  const lastRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const heldRef = useRef<{ dx: -1 | 0 | 1; dy: -1 | 0 | 1 }>({ dx: 0, dy: 0 });
  // Held in a ref so a parent re-render cannot restart the stage clock mid-fight.
  const onFinishedRef = useRef(props.onFinished);
  onFinishedRef.current = props.onFinished;
  const onAbandonRef = useRef(props.onAbandon);
  onAbandonRef.current = props.onAbandon;

  useEffect(() => combat.subscribe(setView), [combat]);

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
      if (last !== null) {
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

  const cast = useCallback(
    (slot: AbilitySlot) => {
      combat.cast(slot);
    },
    [combat],
  );

  // A pointer on the canvas is a body-part aim when it lands on the villain.
  const pickPart = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (replay !== undefined) {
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
        combat.aim(current.aimedPartId === part.id ? null : part.id);
      }
    },
    [combat, replay, rules, villainId],
  );

  useEffect(() => {
    if (replay !== undefined) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.repeat && (DASH_KEYS[event.code] === true || GUARD_KEYS[event.code] === true)) {
        return;
      }
      if (event.code === 'Escape') {
        onAbandonRef.current();
        return;
      }
      const move = MOVE_KEYS[event.code];
      if (move !== undefined) {
        event.preventDefault();
        heldRef.current = move;
        combat.setMove(move.dx, move.dy);
        return;
      }
      if (DASH_KEYS[event.code] === true) {
        event.preventDefault();
        combat.dash(heldRef.current.dx, heldRef.current.dy);
        return;
      }
      if (GUARD_KEYS[event.code] === true) {
        event.preventDefault();
        combat.guard();
        return;
      }
      const slot = SLOT_KEYS[event.code];
      if (slot !== undefined) {
        cast(slot);
      }
    };

    const onKeyUp = (event: KeyboardEvent): void => {
      const move = MOVE_KEYS[event.code];
      if (move === undefined) {
        return;
      }
      // A released key only stops the hero when no other direction is still held.
      if (heldRef.current.dx === move.dx && heldRef.current.dy === move.dy) {
        heldRef.current = { dx: 0, dy: 0 };
        combat.setMove(0, 0);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [cast, combat, replay]);

  const hero = fieldHero(view.state);
  const villain = view.state.villain;
  const villainShare = villain.max_hp > 0 ? villain.hp / villain.max_hp : 0;
  const dashReady = hero.dash_ticks === 0 && hero.iframe_ticks === 0;
  const guardReady = hero.guard_cooldown === 0;

  return (
    <section className={styles.screen} aria-labelledby="rt-heading">
      <h1 id="rt-heading" className="visually-hidden">
        {hero.name} versus {villain.name}
      </h1>

      <div className={styles.hud}>
        <div className={`comic-panel ${styles.card}`}>
          <p className="comic-caption">
            {hero.name}
            {hero.guard_ticks > 0 ? ' — GUARDING' : ''}
            {hero.iframe_ticks > 0 ? ' — DASH' : ''}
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
        </div>

        <div className={`comic-panel ${styles.card}`}>
          <p className="comic-caption">
            {villain.name}
            {villain.overload_ticks > 0 ? ' — OVERLOAD' : ''}
            {villain.stagger_ticks > 0 ? ' — BROKEN' : ''}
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

        {view.banner !== null && (
          <p className={styles.banner} data-testid="rt-banner" aria-live="polite">
            {view.banner}
          </p>
        )}
      </div>

      {replay === undefined && <div className={styles.aim} role="group" aria-label="Aim at a body part">
        {view.parts.map((part) => (
          <button
            key={part.id}
            type="button"
            className={`${styles.aimPart} ${part.selected ? styles.aimSelected : ''}`}
            aria-pressed={part.selected}
            onClick={() => {
              combat.aim(part.selected ? null : part.id);
            }}
            data-testid={`aim-${part.id}`}
          >
            <span className={styles.skillName}>{part.name}</span>
            <span className={styles.skillMeta}>
              {part.damage_pct}% damage
              {part.extra_break_pips > 0 ? ` · +${String(part.extra_break_pips)} pip` : ''}
            </span>
          </button>
        ))}
      </div>}

      {replay === undefined && <div className={styles.controls}>
        {view.buttons.map((button, index) => (
          <button
            key={button.slot}
            type="button"
            className={styles.skill}
            disabled={!button.enabled}
            onClick={() => {
              cast(button.slot);
            }}
            data-testid={`skill-${button.slot}`}
          >
            <span className={styles.skillKey}>{String(index + 1)}</span>
            <span className={styles.skillName}>{button.name}</span>
            <span className={styles.skillMeta}>
              {button.power_pct}% · {button.break_pips} pip
              {button.break_pips === 1 ? '' : 's'}
              {button.cooldown > 0 ? ` · CD ${String(button.cooldown)}` : ''}
              {button.energy_cost > 0 ? ` · ${String(button.energy_cost)} energy` : ''}
              {button.energy_gain > 0 ? ` · +${String(button.energy_gain)} energy` : ''}
            </span>
          </button>
        ))}
        <button
          type="button"
          className={styles.guard}
          disabled={!guardReady}
          onClick={() => {
            combat.guard();
          }}
          data-testid="rt-guard"
        >
          Guard · Space
        </button>
        <button
          type="button"
          className={styles.skill}
          disabled={!dashReady}
          onClick={() => {
            combat.dash(heldRef.current.dx, heldRef.current.dy);
          }}
          data-testid="rt-dash"
        >
          <span className={styles.skillKey}>⇧</span>
          <span className={styles.skillName}>Dash</span>
          <span className={styles.skillMeta}>Move · WASD</span>
        </button>
        <button
          type="button"
          className="comic-button comic-button--ghost"
          onClick={props.onAbandon}
        >
          Retreat
        </button>
      </div>}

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
