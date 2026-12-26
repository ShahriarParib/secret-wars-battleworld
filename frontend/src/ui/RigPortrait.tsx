/**
 * A living character portrait.
 *
 * Hero cards, domain nodes and result screens show the actual articulated rig instead of a
 * text-only tile, so every menu keeps a character on screen and in motion.
 */

import type { RigAction, RigKind } from '../game/vfx/vectorRigs';
import { drawRig, glowSprites } from '../game/vfx/vectorRigs';
import { useRafCanvas } from './useRafCanvas';
import styles from './RigPortrait.module.css';

export interface RigPortraitProps {
  readonly kind: RigKind;
  readonly action?: RigAction;
  readonly tier?: number;
  readonly facing?: 1 | -1;
  readonly className?: string | undefined;
}

export function RigPortrait({ kind, action = 'idle', tier = 0, facing = 1, className }: RigPortraitProps) {
  const { ref } = useRafCanvas((ctx, time) => {
    ctx.clearRect(0, 0, 1280, 720);
    drawRig(
      ctx,
      kind,
      { action, progress: 0.65 + Math.sin(time * 2) * 0.2, time, tier, flash: 0 },
      { x: 640, y: 690, scale: 2.35, facing },
      glowSprites(),
    );
  });

  return <canvas ref={ref} className={`${styles.portrait} ${className ?? ''}`} aria-hidden="true" />;
}
