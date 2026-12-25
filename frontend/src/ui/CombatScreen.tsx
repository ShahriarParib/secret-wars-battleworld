/**
 * The live combat screen.
 *
 * Owns a `LiveCombat`, advances it with the real frame clock, and renders it three ways at
 * once: the HUD as DOM (so it is reachable and testable), the rigs, lanes and telegraphs on
 * a canvas, and the input as buttons plus keyboard shortcuts.
 *
 * Keyboard: `W` / `S` or the arrow keys dodge up and down, `Space` or `Shift` guards,
 * `1`–`3` fire the active hero's contract slots, `Q` / `E` / `Tab` hot-swap, `T` fires the
 * Team-Up, and `Escape` leaves the fight. Clicking or tapping a lane moves the active hero
 * there. Every button says the same thing, so the shortcuts are discoverable.
 *
 * Nothing here decides damage. Every input is offered to `LiveCombat`, which records it as
 * a replay action and lets the engine accept or refuse it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AbilitySlot, GameRules } from '../engine/rules';
import { findBodyPartByRegion } from '../engine/rules';
import type { SoundEngine } from '../audio/soundEngine';
import { computeViewport, toLogicalPoint } from '../engine/canvasViewport';
import {
  LIVE_GROUND_Y,
  LIVE_HERO_X,
  LIVE_VILLAIN_X,
  LiveCombat,
  laneGroundY,
} from '../game/liveCombat';
import type { LiveResult, LiveView } from '../game/liveCombat';
import type { RigPlacement } from '../game/vfx/vectorRigs';
import {
  RIG_PALETTE,
  displayFontStack,
  drawRig,
  glowSprites,
  heroRigKind,
  hexToRgba,
  rigRegionAt,
  rigZones,
} from '../game/vfx/vectorRigs';
import { Meter } from './Meter';
import { useRafCanvas } from './useRafCanvas';
import styles from './CombatScreen.module.css';

export interface CombatScreenProps {
  readonly rules: GameRules;
  readonly sound: SoundEngine;
  readonly villainId: string;
  readonly difficultyId: string;
  /** The whole party, in order. Hot-swap moves between them. */
  readonly heroIds: readonly string[];
  readonly heroTier: number;
  readonly seed: number;
  readonly matchId?: string;
  readonly sessionToken?: string;
  readonly onFinished: (result: LiveResult) => void;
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

/** The rig that draws a villain. Only Ultron-Prime ships a rig in this slice. */
function villainRigKind(villainId: string): 'ultron_prime' {
  void villainId;
  return 'ultron_prime';
}

/** Where the villain stands. Aimed hits and the drawn rig must agree on it. */
const VILLAIN_PLACEMENT: RigPlacement = {
  x: LIVE_VILLAIN_X,
  y: LIVE_GROUND_Y,
  scale: 1.4,
  facing: -1,
};

/** The comic backdrop the fight is staged on. Static geometry, redrawn each frame. */
function drawBackdrop(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  ctx.fillStyle = RIG_PALETTE.void;
  ctx.fillRect(0, 0, width, height);

  // Speed lines radiating from the horizon.
  ctx.save();
  ctx.translate(width / 2, LIVE_GROUND_Y - 190);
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
}

/** One lane's floor band, its telegraph warning, and the hero's ground line. */
function drawLane(
  ctx: CanvasRenderingContext2D,
  lane: number,
  lanes: number,
  view: LiveView,
): void {
  const y = laneGroundY(lane, lanes);
  const bandHeight = 150 / Math.max(1, lanes - 1);
  const top = y - bandHeight / 2;

  const warned = view.telegraph.active && view.telegraph.lane === lane;
  if (warned) {
    const colour = view.telegraph.beam ? RIG_PALETTE.perfectGold : RIG_PALETTE.ultronCrimson;
    ctx.fillStyle = hexToRgba(colour, 0.18 + 0.22 * view.telegraph.progress);
    ctx.fillRect(0, top, 1280, bandHeight);
    ctx.fillStyle = hexToRgba(colour, 0.9);
    ctx.fillRect(0, y - 3, 1280, 6);
  }

  ctx.fillStyle = hexToRgba(RIG_PALETTE.cream, warned ? 0.5 : 0.2);
  ctx.fillRect(0, y, 1280, 2);

  if (warned) {
    ctx.font = `54px ${displayFontStack()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 10;
    ctx.strokeStyle = RIG_PALETTE.ink;
    const label = view.telegraph.beam ? 'REFLECT!' : 'DODGE!';
    ctx.strokeText(label, 640, y - 26);
    ctx.fillStyle = view.telegraph.beam ? RIG_PALETTE.perfectGold : RIG_PALETTE.ultronCrimson;
    ctx.fillText(label, 640, y - 26);
  }
}

export function CombatScreen(props: CombatScreenProps) {
  const { rules, sound, villainId, difficultyId, heroIds, heroTier, seed } = props;
  const combat = useMemo(
    () =>
      new LiveCombat({
        rules,
        sound,
        setup: { villainId, difficultyId, heroIds, heroTier, seed },
        ...(props.matchId === undefined ? {} : { matchId: props.matchId }),
        ...(props.sessionToken === undefined ? {} : { sessionToken: props.sessionToken }),
      }),
    [rules, sound, villainId, difficultyId, heroIds, heroTier, seed, props.matchId, props.sessionToken],
  );

  const [view, setView] = useState<LiveView>(() => combat.view());
  const finishedRef = useRef(false);
  const lastRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Held in a ref so a parent re-render cannot restart the stage clock mid-fight.
  const onFinishedRef = useRef(props.onFinished);
  onFinishedRef.current = props.onFinished;

  useEffect(() => combat.subscribe(setView), [combat]);

  const { ref } = useRafCanvas((ctx) => {
    const current = combat.view();
    const lanes = current.lanes;
    const shake = combat.vfx.shakeOffset;
    ctx.save();
    ctx.translate(shake.x, shake.y);
    drawBackdrop(ctx, 1280, 720);
    for (let lane = 0; lane < lanes; lane += 1) {
      drawLane(ctx, lane, lanes, current);
    }

    // Heroes stand on their lane's ground line, easing across during a dash.
    current.heroes.forEach((hero) => {
      const from = laneGroundY(hero.fromLane, lanes);
      const to = laneGroundY(hero.lane, lanes);
      const y = from + (to - from) * hero.dash;
      drawRig(
        ctx,
        heroRigKind(hero.hero_id),
        hero.pose,
        { x: LIVE_HERO_X - hero.index * 90, y, scale: hero.active ? 1.35 : 1.15 },
        glowSprites(),
      );
      if (hero.guarding) {
        ctx.beginPath();
        ctx.arc(LIVE_HERO_X - hero.index * 90, y - 130, 90, 0, Math.PI * 2);
        ctx.lineWidth = 5;
        ctx.strokeStyle = RIG_PALETTE.arcCyan;
        ctx.stroke();
      }
    });

    const kind = villainRigKind(villainId);
    drawRig(ctx, kind, current.villain.pose, VILLAIN_PLACEMENT, glowSprites());

    // The parts the next ability can be aimed at, with the current aim lit.
    const selected = current.parts.find((part) => part.selected);
    for (const zone of rigZones(kind, current.villain.pose, VILLAIN_PLACEMENT)) {
      const aimed = selected !== undefined && selected.region === zone.region;
      ctx.fillStyle = hexToRgba(
        aimed ? RIG_PALETTE.perfectGold : RIG_PALETTE.arcCyan,
        aimed ? 0.28 : 0.1,
      );
      ctx.fillRect(zone.x, zone.y, zone.width, zone.height);
      ctx.lineWidth = aimed ? 4 : 2;
      ctx.strokeStyle = hexToRgba(aimed ? RIG_PALETTE.perfectGold : RIG_PALETTE.arcCyan, 0.9);
      ctx.strokeRect(zone.x, zone.y, zone.width, zone.height);
    }

    combat.vfx.draw(ctx);
    ctx.restore();
  });

  // The stage clock.
  useEffect(() => {
    let frame = 0;

    const tick = (now: number): void => {
      const last = lastRef.current;
      lastRef.current = now;
      if (last !== null) {
        combat.update(Math.min(MAX_FRAME_MS, Math.max(0, now - last)));
        if (!finishedRef.current) {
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
  }, [combat]);

  const cast = useCallback(
    (slot: AbilitySlot) => {
      combat.cast(slot);
    },
    [combat],
  );

  // A pointer on the canvas is a body-part aim when it lands on the villain, and a lane
  // choice otherwise: the nearest ground line wins.
  const pickLane = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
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
        current.villain.pose,
        VILLAIN_PLACEMENT,
        point,
      );
      if (region !== null) {
        const part = findBodyPartByRegion(rules, region);
        if (part !== undefined) {
          combat.aim(part.id);
          return;
        }
      }
      const lanes = current.lanes;
      let best = 0;
      for (let lane = 1; lane < lanes; lane += 1) {
        if (
          Math.abs(laneGroundY(lane, lanes) - point.y) < Math.abs(laneGroundY(best, lanes) - point.y)
        ) {
          best = lane;
        }
      }
      combat.setLane(best);
    },
    [combat, rules, villainId],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.code === 'Escape') {
        props.onAbandon();
        return;
      }
      if (event.code === 'KeyW' || event.code === 'ArrowUp') {
        event.preventDefault();
        combat.dodge(-1);
        return;
      }
      if (event.code === 'KeyS' || event.code === 'ArrowDown') {
        event.preventDefault();
        combat.dodge(1);
        return;
      }
      if (event.code === 'Space' || event.code === 'ShiftLeft' || event.code === 'ShiftRight') {
        event.preventDefault();
        combat.guard();
        return;
      }
      if (event.code === 'KeyQ') {
        combat.swapNext(-1);
        return;
      }
      if (event.code === 'KeyE' || event.code === 'Tab') {
        event.preventDefault();
        combat.swapNext(1);
        return;
      }
      if (event.code === 'KeyT') {
        combat.teamUp();
        return;
      }
      const slot = SLOT_KEYS[event.code];
      if (slot !== undefined) {
        cast(slot);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [cast, combat, props]);

  const active = view.heroes[view.activeHeroIndex];
  const villainShare = view.villain.hp / view.villain.max_hp;

  return (
    <section className={styles.screen} aria-labelledby="combat-heading">
      <h1 id="combat-heading" className="visually-hidden">
        {view.heroes.map((hero) => hero.name).join(', ')} versus {view.villain.name}
      </h1>

      {/* The projected turn order, current actor first. CTB still picks who acts. */}
      <ol className={styles.turnBar} aria-label="Turn order" data-testid="turn-bar">
        {view.queue.map((slot, index) => {
          const hero = view.heroes.find((entry) => entry.id === slot.actorId);
          return (
            <li
              key={`${slot.actorId}-${String(index)}`}
              className={`${styles.turnSlot} ${slot.side === 'enemy' ? styles.enemy : styles.party} ${
                slot.current ? styles.current : ''
              }`}
            >
              {slot.side === 'enemy' ? view.villain.name : (hero?.name ?? slot.actorId)}
            </li>
          );
        })}
      </ol>

      <div className={styles.hud}>
        <div className={`comic-panel ${styles.card}`}>
          <p className="comic-caption">
            {active?.name ?? 'Party'}
            {active?.guarding === true ? ' — GUARDING' : ''}
          </p>
          <Meter
            label="HP"
            tone="hp"
            value={active?.hp ?? 0}
            max={active?.max_hp ?? 1}
            text={`${String(active?.hp ?? 0)} / ${String(active?.max_hp ?? 0)}`}
            testId="hero-hp"
          />
          <Meter
            label="Energy"
            tone="energy"
            value={active?.energy ?? 0}
            max={active?.energy_max ?? 1}
            text={`${String(active?.energy ?? 0)} / ${String(active?.energy_max ?? 0)}`}
            testId="hero-energy"
          />
          <Meter
            label="Team-Up"
            tone="shield"
            value={view.synergy}
            max={view.synergy_max}
            text={`${String(view.synergy)} / ${String(view.synergy_max)}`}
            testId="synergy-gauge"
          />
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
        <canvas
          ref={(node) => {
            canvasRef.current = node;
            ref.current = node;
          }}
          className={styles.canvas}
          aria-hidden="true"
          data-testid="combat-canvas"
          onPointerDown={pickLane}
        />

        {view.banner !== null && (
          <p className={styles.banner} data-testid="combat-banner" aria-live="polite">
            {view.banner}
          </p>
        )}

        <ul className={styles.log} aria-label="Combat log">
          {view.log.map((line, index) => (
            <li key={`${String(index)}-${line}`}>{line}</li>
          ))}
        </ul>
      </div>

      <div className={styles.aim} role="group" aria-label="Aim at a body part">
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
      </div>

      <div className={styles.controls}>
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
          onClick={() => {
            combat.guard();
          }}
          data-testid="combat-guard"
        >
          Guard · Space
        </button>
        <button
          type="button"
          className={styles.skill}
          disabled={!view.teamUpReady}
          onClick={() => {
            combat.teamUp();
          }}
          data-testid="combat-team-up"
        >
          <span className={styles.skillKey}>T</span>
          <span className={styles.skillName}>{view.teamUpName ?? 'Team-Up'}</span>
          <span className={styles.skillMeta}>Synergy</span>
        </button>
        <button
          type="button"
          className={styles.skill}
          onClick={() => {
            combat.swapNext(1);
          }}
          data-testid="combat-swap"
        >
          <span className={styles.skillKey}>E</span>
          <span className={styles.skillName}>Hot-swap</span>
          <span className={styles.skillMeta}>Free interrupt</span>
        </button>
        <button type="button" className="comic-button comic-button--ghost" onClick={props.onAbandon}>
          Retreat
        </button>
      </div>
    </section>
  );
}
