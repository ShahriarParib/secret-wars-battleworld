/**
 * A hand-cranked `requestAnimationFrame` for tests.
 *
 * The canvas screens advance on real animation frames, so a test that waits on wall time
 * is both slow and flaky. Installing this replaces the browser's scheduler with a queue
 * the test steps itself: every `step(now)` runs the callbacks that were pending, with the
 * timestamp the test chooses. Time therefore moves only when a test moves it.
 */

interface QueuedFrame {
  readonly handle: number;
  readonly callback: FrameRequestCallback;
}

export interface ManualRaf {
  /** Run every callback queued so far, passing `now` as the frame timestamp. */
  step(now: number): void;
  /** How many callbacks are waiting. */
  pending(): number;
  /** Restore the browser's own scheduler. */
  restore(): void;
}

export function installManualRaf(): ManualRaf {
  // Bound, so restoring never depends on which object the callback was read from.
  const originalRequest = window.requestAnimationFrame.bind(window);
  const originalCancel = window.cancelAnimationFrame.bind(window);
  const queue = new Map<number, QueuedFrame>();
  let nextHandle = 1;

  window.requestAnimationFrame = (callback: FrameRequestCallback): number => {
    const handle = nextHandle;
    nextHandle += 1;
    queue.set(handle, { handle, callback });
    return handle;
  };
  window.cancelAnimationFrame = (handle: number): void => {
    queue.delete(handle);
  };

  return {
    step(now: number): void {
      const frames = [...queue.values()];
      queue.clear();
      for (const frame of frames) {
        frame.callback(now);
      }
    },
    pending(): number {
      return queue.size;
    },
    restore(): void {
      window.requestAnimationFrame = originalRequest;
      window.cancelAnimationFrame = originalCancel;
      queue.clear();
    },
  };
}

/**
 * Step the manual clock by fixed slices until `done` is true or the budget runs out.
 *
 * Returns the timestamp the clock reached, so a caller can assert on elapsed stage time.
 */
export function runFrames(
  raf: ManualRaf,
  options: {
    readonly start: number;
    readonly sliceMs: number;
    readonly maxMs: number;
    readonly done: () => boolean;
  },
): number {
  let now = options.start;
  const end = options.start + options.maxMs;
  while (now < end) {
    raf.step(now);
    if (options.done()) {
      return now;
    }
    now += options.sliceMs;
  }
  return now;
}
