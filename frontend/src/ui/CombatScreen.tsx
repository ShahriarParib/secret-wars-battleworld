/**
 * The combat stage screen.
 *
 * Owns a `CombatStage`, advances it with the real frame clock, and renders it three ways
 * at once: the HUD as DOM (so it is reachable and testable), the rigs and feedback on a
 * canvas, and the input as buttons plus keyboard shortcuts.
 *
 * Keyboard: `1` / `2` / `3` pick a skill, `Space` locks the timing ring or parries during
 * the telegraph, and `Escape` leaves the fight. The button labels say the same thing, so
 * the shortcuts are discoverable.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AbilitySlot, GameRules } from '../engine/rules';
import type { SoundEngine } from '../audio/soundEngine';
import { CombatStage, STAGE_GROUND_Y, STAGE_HERO_X, STAGE_VILLAIN_X } from '../game/stage/combatStage';
import type { StageResult, StageView } from '../game/stage/combatStage';
import { RIG_PALETTE, drawRig, glowSprites, hexToRgba } from '../game/vfx/vectorRigs';
import { Meter } from './Meter';
import { useRafCanvas } from './useRafCanvas';
import styles from './CombatScreen.module.css';

export interface CombatScreenProps {
  readonly rules: GameRules;
  readonly sound: SoundEngine;
  readonly villainId: string;
  readonly difficultyId: string;
  readonly heroId: string;
  readonly heroTier: number;
  readonly seed: number;
  readonly matchId?: string;
  readonly sessionToken?: string;
  readonly onFinished: (result: StageResult, stage: CombatStage) => void;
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

/** The comic backdrop the fight is staged on. Static geometry, redrawn each frame. */
function drawBackdrop(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  ctx.fillStyle = RIG_PALETTE.void;
  ctx.fillRect(0, 0, width, height);

  // Speed lines radiating from the horizon.
  ctx.save();
  ctx.translate(width / 2, STAGE_GROUND_Y - 190);
  ctx.fillStyle = hexToRgba(RIG_PALETTE.ultronViolet, 0.16);
  for (let index = 0; index < 26; index += 1) {
    const angle = (index / 26) * Math.PI * 2;
    const inner = 150 + (index % 3) * 34;
    ctx.beginPath();
    ctx.moveTo(Math.cos(angle) * inner, Math.sin(angle) * inner);
    ctx.lineTo(Math.cos(angle - 0.035) * 1400, Math.sin(angle - 0.035) * 1400);
    ctx.lineTo(Math.cos(angle + 0.035) * 1400, Math.sin(angle + 0.035) * 1400);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Floor.
  ctx.fillStyle = RIG_PALETTE.gutter;
  ctx.fillRect(0, STAGE_GROUND_Y, width, height - STAGE_GROUND_Y);
  ctx.fillStyle = hexToRgba(RIG_PALETTE.cream, 0.2);
  ctx.fillRect(0, STAGE_GROUND_Y, width, 3);
}

export function CombatScreen(props: CombatScreenProps) {
  const { rules, sound, villainId, difficultyId, heroId, heroTier, seed } = props;
  const stage = useMemo(
    () =>
      new CombatStage({
        rules,
        sound,
        setup: { villainId, difficultyId, heroId, heroTier, seed },
        ...(props.matchId === undefined ? {} : { matchId: props.matchId }),
        ...(props.sessionToken === undefined ? {} : { sessionToken: props.sessionToken }),
      }),
    [rules, sound, villainId, difficultyId, heroId, heroTier, seed, props.matchId, props.sessionToken],
  );

  const [view, setView] = useState<StageView>(() => stage.view());
  const finishedRef = useRef(false);
  const lastRef = useRef<number | null>(null);
  // Held in a ref so a parent re-render cannot restart the stage clock mid-fight.
  const onFinishedRef = useRef(props.onFinished);
  onFinishedRef.current = props.onFinished;

  useEffect(() => {
    const unsubscribe = stage.subscribe((next) => {
      setView(next);
    });
    return unsubscribe;
  }, [stage]);

  const { ref } = useRafCanvas((ctx) => {
    const current = stage.view();
    const shake = stage.vfx.shakeOffset;
    ctx.save();
    ctx.translate(shake.x, shake.y);
    drawBackdrop(ctx, 1280, 720);

    drawRig(ctx, 'iron_man_mk85', current.heroPose, { x: STAGE_HERO_X, y: STAGE_GROUND_Y, scale: 1.35 }, glowSprites());
    drawRig(
      ctx,
      'ultron_prime',
      current.villainPose,
      { x: STAGE_VILLAIN_X, y: STAGE_GROUND_Y, scale: 1.4, facing: -1 },
      glowSprites(),
    );
    current.dronePoses.forEach((pose, index) => {
      drawRig(
        ctx,
        'repair_drone',
        pose,
        { x: STAGE_VILLAIN_X - 130 + index * 190, y: STAGE_GROUND_Y - 210 - index * 30, scale: 0.9, facing: -1 },
        glowSprites(),
      );
    });

    // The timing ring closes on the hero; the parry telegraph sparks on the villain.
    if (current.ring.active) {
      const radius = 120 - 78 * current.ring.progress;
      ctx.beginPath();
      ctx.arc(STAGE_HERO_X + 40, STAGE_GROUND_Y - 150, radius, 0, Math.PI * 2);
      ctx.lineWidth = 8;
      ctx.strokeStyle = RIG_PALETTE.ink;
      ctx.stroke();
      ctx.lineWidth = 5;
      ctx.strokeStyle = RIG_PALETTE.perfectGold;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(STAGE_HERO_X + 40, STAGE_GROUND_Y - 150, 42, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = RIG_PALETTE.cream;
      ctx.stroke();
    }
    if (current.parry.active) {
      const flare = 10 + 26 * current.parry.progress;
      ctx.beginPath();
      for (let index = 0; index < 16; index += 1) {
        const angle = (index / 16) * Math.PI * 2;
        const radius = index % 2 === 0 ? flare : flare * 0.4;
        const x = STAGE_VILLAIN_X - 90 + Math.cos(angle) * radius;
        const y = STAGE_GROUND_Y - 160 + Math.sin(angle) * radius;
        if (index === 0) {
          ctx.moveTo(x, y);
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.closePath();
      ctx.lineWidth = 4;
      ctx.strokeStyle = RIG_PALETTE.ink;
      ctx.stroke();
      ctx.fillStyle = current.parry.resolved
        ? current.parry.grade === 'miss'
          ? RIG_PALETTE.missRed
          : RIG_PALETTE.perfectGold
        : RIG_PALETTE.ultronCrimson;
      ctx.fill();
    }

    stage.vfx.draw(ctx);
    ctx.restore();
  });

  // The stage clock.
  useEffect(() => {
    let frame = 0;

    const tick = (now: number): void => {
      const last = lastRef.current;
      lastRef.current = now;
      if (last !== null) {
        stage.update(Math.min(MAX_FRAME_MS, Math.max(0, now - last)));
        if (!finishedRef.current) {
          const result = stage.getResult();
          if (result !== null) {
            finishedRef.current = true;
            onFinishedRef.current(result, stage);
          }
        }
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [stage]);

  const choose = useCallback(
    (slot: AbilitySlot) => {
      if (stage.choose(slot)) {
        setView(stage.view());
      }
    },
    [stage],
  );

  const act = useCallback(() => {
    if (stage.lockRing() || stage.parry()) {
      setView(stage.view());
    }
  }, [stage]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.code === 'Space' || event.code === 'Enter') {
        event.preventDefault();
        act();
        return;
      }
      const slot = SLOT_KEYS[event.code];
      if (slot !== undefined) {
        choose(slot);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [act, choose]);

  const heroShare = view.hero.hp / view.hero.max_hp;
  const villainShare = view.villain.hp / view.villain.max_hp;

  return (
    <section className={styles.screen} aria-labelledby="combat-heading">
      <h1 id="combat-heading" className="visually-hidden">
        {view.hero.name} versus {view.villain.name}
      </h1>

      {/* Top CTB turn bar: the projected order, current actor first. */}
      <ol className={styles.turnBar} aria-label="Turn order" data-testid="turn-bar">
        {view.queue.map((slot, index) => (
          <li
            key={`${slot.actorId}-${String(index)}`}
            className={`${styles.turnSlot} ${slot.side === 'enemy' ? styles.enemy : styles.party} ${
              slot.current ? styles.current : ''
            }`}
          >
            {slot.side === 'enemy' ? view.villain.name : view.hero.name}
          </li>
        ))}
      </ol>

      <div className={styles.hud}>
        <div className={`comic-panel ${styles.card}`}>
          <p className="comic-caption">{view.hero.name}</p>
          <Meter
            label="HP"
            tone="hp"
            value={view.hero.hp}
            max={view.hero.max_hp}
            text={`${String(view.hero.hp)} / ${String(view.hero.max_hp)}`}
            testId="hero-hp"
          />
          <Meter
            label="Energy"
            tone="energy"
            value={view.hero.energy}
            max={view.hero.energy_max}
            text={`${String(view.hero.energy)} / ${String(view.hero.energy_max)}`}
            testId="hero-energy"
          />
          <p className={styles.statLine}>
            ATK {view.hero.atk} · DEF {view.hero.def} · SPD {view.hero.spd} · CRIT {view.hero.crit}%
          </p>
          {heroShare < 0.3 && <p className={styles.warn}>Armor integrity critical</p>}
        </div>

        <div className={`comic-panel ${styles.card}`}>
          <p className="comic-caption">
            {view.villain.name}
            {view.villain.overloading ? ' — OVERLOAD' : ''}
            {view.villain.broken ? ' — BROKEN' : ''}
          </p>
          <Meter
            label="HP"
            tone="hp"
            value={view.villain.hp}
            max={view.villain.max_hp}
            text={`${String(view.villain.hp)} / ${String(view.villain.max_hp)}`}
            testId="villain-hp"
          />
          <div className={styles.pips} aria-label="Armor pips" data-testid="armor-pips">
            <span className={styles.pipLabel}>Armor</span>
            {Array.from({ length: view.villain.break_pips }, (_, index) => (
              <span
                key={index}
                className={`${styles.pip} ${index < view.villain.armor_pips ? styles.pipFull : ''}`}
              />
            ))}
          </div>
          <Meter
            label="Rage"
            tone="rage"
            value={view.villain.rage}
            max={view.villain.rage_max}
            text={`${String(view.villain.rage)} / ${String(view.villain.rage_max)}`}
            testId="villain-rage"
          />
          {villainShare < 0.3 && <p className={styles.warn}>Target is nearly down</p>}
        </div>
      </div>

      <div className={styles.stage}>
        <canvas ref={ref} className={styles.canvas} aria-hidden="true" />

        {view.banner !== null && (
          <p className={styles.banner} data-testid="combat-banner" aria-live="polite">
            {view.banner}
          </p>
        )}

        {view.ring.active && (
          <p className={`${styles.prompt} ${styles.ringPrompt}`} data-testid="ring-prompt">
            Press Space to lock the ring
          </p>
        )}
        {view.parry.active && !view.parry.resolved && (
          <button type="button" className={styles.prompt} data-testid="parry-prompt" onClick={act}>
            PARRY!
          </button>
        )}

        <ul className={styles.log} aria-label="Combat log">
          {view.log.map((line, index) => (
            <li key={`${String(index)}-${line}`}>{line}</li>
          ))}
        </ul>
      </div>

      <div className={styles.controls}>
        {view.buttons.map((button, index) => (
          <button
            key={button.slot}
            type="button"
            className={styles.skill}
            disabled={!button.enabled}
            onClick={() => {
              choose(button.slot);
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
          className={styles.lock}
          onClick={act}
          disabled={!view.ring.active && !(view.parry.active && !view.parry.resolved)}
          data-testid="combat-lock"
        >
          Space
        </button>
        <button type="button" className="comic-button comic-button--ghost" onClick={props.onAbandon}>
          Retreat
        </button>
      </div>
    </section>
  );
}
