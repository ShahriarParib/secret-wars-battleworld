/**
 * The always-moving world behind every menu.
 *
 * Menus still need to feel like part of a game, so the shell paints a slow parallax field
 * of comic speed lines, drifting energy motes and a perspective floor. It is presentation
 * only: nothing here reads game state or changes a decision.
 */

import { useRafCanvas } from './useRafCanvas';
import { RIG_PALETTE, hexToRgba } from '../game/vfx/vectorRigs';
import styles from './GameBackdrop.module.css';

const MOTES = 46;
const SPEED_LINES = 14;

function seeded(index: number, salt: number): number {
  const raw = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
  return raw - Math.floor(raw);
}

export function GameBackdrop() {
  const { ref } = useRafCanvas((ctx, time) => {
    ctx.clearRect(0, 0, 1280, 720);

    // A breathing horizon glow gives every screen a focal point.
    const glow = ctx.createRadialGradient(640, 300, 20, 640, 300, 620);
    glow.addColorStop(0, hexToRgba(RIG_PALETTE.ultronViolet, 0.2 + Math.sin(time * 0.7) * 0.04));
    glow.addColorStop(0.55, hexToRgba(RIG_PALETTE.capBlue, 0.08));
    glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, 1280, 720);

    // Speed lines sweep across the frame like a comic panel in motion.
    ctx.save();
    ctx.lineCap = 'round';
    for (let index = 0; index < SPEED_LINES; index += 1) {
      const speed = 180 + seeded(index, 1) * 320;
      const length = 90 + seeded(index, 2) * 260;
      const y = seeded(index, 3) * 720;
      const x = 1400 - ((time * speed + seeded(index, 4) * 1700) % 1700);
      ctx.strokeStyle = hexToRgba(
        index % 4 === 0 ? RIG_PALETTE.arcCyan : RIG_PALETTE.cream,
        0.05 + seeded(index, 5) * 0.09,
      );
      ctx.lineWidth = 1 + seeded(index, 6) * 3;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + length, y - length * 0.08);
      ctx.stroke();
    }
    ctx.restore();

    // Energy motes drift upward and wrap, with a deterministic twinkle.
    for (let index = 0; index < MOTES; index += 1) {
      const speed = 12 + seeded(index, 7) * 34;
      const x = seeded(index, 8) * 1280 + Math.sin(time * 0.6 + index) * 18;
      const y = 740 - ((time * speed + seeded(index, 9) * 760) % 760);
      const radius = 1.5 + seeded(index, 10) * 4;
      const alpha = 0.2 + (Math.sin(time * (1.2 + seeded(index, 11) * 2) + index) + 1) * 0.25;
      ctx.fillStyle = hexToRgba(
        index % 3 === 0 ? RIG_PALETTE.ironGold : index % 3 === 1 ? RIG_PALETTE.arcCyan : RIG_PALETTE.cream,
        alpha,
      );
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }

    // A perspective floor keeps the eye travelling into the world.
    const horizon = 500;
    ctx.save();
    ctx.strokeStyle = hexToRgba(RIG_PALETTE.arcCyan, 0.13);
    ctx.lineWidth = 2;
    for (let row = 0; row < 9; row += 1) {
      const progress = ((row + (time * 0.35) % 1) / 9) ** 2;
      const y = horizon + progress * 240;
      ctx.globalAlpha = 0.25 + progress * 0.75;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(1280, y);
      ctx.stroke();
    }
    for (let column = -12; column <= 12; column += 1) {
      ctx.globalAlpha = 0.3;
      ctx.beginPath();
      ctx.moveTo(640 + column * 26, horizon);
      ctx.lineTo(640 + column * 170, 720);
      ctx.stroke();
    }
    ctx.restore();
  });

  return <canvas ref={ref} className={styles.backdrop} aria-hidden="true" />;
}
