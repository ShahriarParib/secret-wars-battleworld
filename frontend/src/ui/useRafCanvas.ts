/**
 * A requestAnimationFrame loop that paints into a DPR-aware, letterboxed canvas.
 *
 * Every animated surface in the slice (title, map, trial, combat) is the same shape: size
 * the backing store from the element's CSS box, install the logical transform, hand a
 * context to a painter, repeat. This hook owns that shape so each screen only writes its
 * painter.
 */

import { useEffect, useRef } from 'react';
import { applyViewport, computeViewport } from '../engine/canvasViewport';

/** Receives a context already mapped into the logical 1280x720 space. */
export type FramePainter = (ctx: CanvasRenderingContext2D, timeSeconds: number) => void;

export interface RafCanvas {
  readonly ref: React.RefObject<HTMLCanvasElement | null>;
  /** Paint one frame immediately, outside the loop. Used by tests and screenshots. */
  readonly paintOnce: (timeSeconds: number) => void;
}

export function useRafCanvas(painter: FramePainter): RafCanvas {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const painterRef = useRef(painter);
  painterRef.current = painter;

  const paintOnce = useRef((timeSeconds: number): void => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    const context = applyViewport(
      canvas,
      computeViewport(canvas.clientWidth || 1, canvas.clientHeight || 1, window.devicePixelRatio || 1),
    );
    if (context !== null) {
      painterRef.current(context, timeSeconds);
    }
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    let frame = 0;
    let start: number | null = null;

    const tick = (now: number): void => {
      start ??= now;
      const context = applyViewport(
        canvas,
        computeViewport(canvas.clientWidth || 1, canvas.clientHeight || 1, window.devicePixelRatio || 1),
      );
      if (context !== null) {
        painterRef.current(context, (now - start) / 1000);
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, []);

  return { ref: canvasRef, paintOnce: paintOnce.current };
}
