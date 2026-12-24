/**
 * Canvas sizing and the fixed-step frame loop.
 *
 * This is the only engine module that touches a rendering surface, and even here it never
 * reaches for a global: the canvas element and the frame clock are injected. That keeps the
 * module testable in Node with a fake clock, and keeps the rest of the engine free of DOM.
 *
 * Sizing rules:
 * - the game is authored in a logical 1280x720 space
 * - that space is letterboxed: it is scaled to fit the container and centred, so the aspect
 *   ratio never stretches and nothing is cropped
 * - the backing store is sized in device pixels (`css size * devicePixelRatio`) so lines are
 *   crisp on high-DPI screens; every draw happens after a single scale transform
 *
 * Timing rules:
 * - simulation advances in fixed 1/60 s steps, so a fight replays identically regardless of
 *   display refresh rate
 * - a long frame (a background tab, a debugger pause) is clamped to `MAX_FRAME_DT`, so the
 *   loop cannot spiral into a burst of catch-up steps
 */

/** Logical width the game is authored in. */
export const LOGICAL_WIDTH = 1280;

/** Logical height the game is authored in. */
export const LOGICAL_HEIGHT = 720;

/** Length of one simulation step, in seconds. */
export const FIXED_STEP = 1 / 60;

/** Longest frame the loop will simulate, in seconds. Anything longer is clamped. */
export const MAX_FRAME_DT = 0.05;

/** Guard against unbounded catch-up if a step somehow costs more than the frame. */
export const MAX_STEPS_PER_FRAME = 8;

/** The parts of a canvas element this module uses. */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): CanvasRenderingContext2D | null;
}

/** Where the letterboxed 1280x720 space sits inside the backing store, in device pixels. */
export interface Viewport {
  /** Backing-store width in device pixels. */
  readonly backing_width: number;
  /** Backing-store height in device pixels. */
  readonly backing_height: number;
  /** Device pixels per CSS pixel. */
  readonly pixel_ratio: number;
  /** Device pixels per logical unit. */
  readonly scale: number;
  /** Left edge of the letterboxed area, in device pixels. */
  readonly offset_x: number;
  /** Top edge of the letterboxed area, in device pixels. */
  readonly offset_y: number;
  /** Width of the letterboxed area, in device pixels. */
  readonly view_width: number;
  /** Height of the letterboxed area, in device pixels. */
  readonly view_height: number;
}

/** A point in the logical 1280x720 space. */
export interface LogicalPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Compute the letterboxed viewport for a CSS-sized container.
 *
 * The scale is the smaller of the two axis ratios, so the whole logical area always fits.
 * Sizes are floored to at least one device pixel so a zero-sized container cannot produce a
 * zero-sized backing store.
 */
export function computeViewport(
  cssWidth: number,
  cssHeight: number,
  pixelRatio: number,
): Viewport {
  const ratio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  const width = Number.isFinite(cssWidth) && cssWidth > 0 ? cssWidth : 0;
  const height = Number.isFinite(cssHeight) && cssHeight > 0 ? cssHeight : 0;

  const backingWidth = Math.max(1, Math.round(width * ratio));
  const backingHeight = Math.max(1, Math.round(height * ratio));
  const scale = Math.min(backingWidth / LOGICAL_WIDTH, backingHeight / LOGICAL_HEIGHT);
  const viewWidth = LOGICAL_WIDTH * scale;
  const viewHeight = LOGICAL_HEIGHT * scale;

  return {
    backing_width: backingWidth,
    backing_height: backingHeight,
    pixel_ratio: ratio,
    scale,
    offset_x: (backingWidth - viewWidth) / 2,
    offset_y: (backingHeight - viewHeight) / 2,
    view_width: viewWidth,
    view_height: viewHeight,
  };
}

/**
 * Resize the backing store and install the logical-space transform.
 *
 * Call this once per frame before drawing. It clears the whole backing store (so the
 * letterbox bars are painted by the caller), then maps logical coordinates onto the
 * letterboxed area.
 */
export function applyViewport(
  canvas: CanvasLike,
  viewport: Viewport,
): CanvasRenderingContext2D | null {
  if (canvas.width !== viewport.backing_width) {
    canvas.width = viewport.backing_width;
  }
  if (canvas.height !== viewport.backing_height) {
    canvas.height = viewport.backing_height;
  }

  const context = canvas.getContext('2d');
  if (context === null) {
    return null;
  }

  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, viewport.backing_width, viewport.backing_height);
  context.setTransform(
    viewport.scale,
    0,
    0,
    viewport.scale,
    viewport.offset_x,
    viewport.offset_y,
  );
  return context;
}

/** Width and height of each letterbox bar, in logical units. A bar of 0 is not drawn. */
export function letterboxBars(viewport: Viewport): {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
} {
  return {
    left: viewport.offset_x / viewport.scale,
    top: viewport.offset_y / viewport.scale,
    right: (viewport.backing_width - viewport.offset_x - viewport.view_width) / viewport.scale,
    bottom: (viewport.backing_height - viewport.offset_y - viewport.view_height) / viewport.scale,
  };
}

/**
 * Map a point in backing-store pixels (for example a pointer event) into logical space.
 *
 * Points outside the letterboxed area map outside 0..1280 / 0..720, so callers can test
 * bounds themselves.
 */
export function toLogicalPoint(viewport: Viewport, px: number, py: number): LogicalPoint {
  return {
    x: (px - viewport.offset_x) / viewport.scale,
    y: (py - viewport.offset_y) / viewport.scale,
  };
}

/** Whether a logical point lies inside the play area. */
export function containsLogicalPoint(point: LogicalPoint): boolean {
  return point.x >= 0 && point.x <= LOGICAL_WIDTH && point.y >= 0 && point.y <= LOGICAL_HEIGHT;
}

// --- Fixed-step loop -------------------------------------------------------

/** The frame clock, injected so the loop can be driven deterministically in tests. */
export interface FrameClock {
  /** Monotonic time in seconds. */
  now(): number;
  /** Schedule a callback for the next frame; returns a handle. */
  request(callback: () => void): number;
  /** Cancel a scheduled callback. */
  cancel(handle: number): void;
}

/** A loop handle. */
export interface FixedLoop {
  start(): void;
  stop(): void;
  readonly running: boolean;
  /** Total simulation steps run so far. */
  readonly steps: number;
}

/** State a loop carries between frames. */
interface LoopState {
  running: boolean;
  lastTime: number;
  accumulator: number;
  steps: number;
  handle: number | null;
}

/**
 * Run `update` in fixed steps and `render` once per frame.
 *
 * `update` always receives exactly `FIXED_STEP`, so simulation is frame-rate independent.
 * `render` receives the leftover accumulator fraction (0..1) for interpolation.
 */
export function createFixedLoop(
  update: (dt: number) => void,
  render: (alpha: number) => void,
  clock: FrameClock,
): FixedLoop {
  const state: LoopState = {
    running: false,
    lastTime: 0,
    accumulator: 0,
    steps: 0,
    handle: null,
  };

  function frame(): void {
    if (!state.running) {
      return;
    }

    const elapsed = clock.now() - state.lastTime;
    state.lastTime = clock.now();

    // Clamp before accumulating: a long pause must not become a burst of catch-up steps.
    const dt = Math.min(Math.max(elapsed, 0), MAX_FRAME_DT);
    state.accumulator += dt;

    let stepsThisFrame = 0;
    while (state.accumulator >= FIXED_STEP && stepsThisFrame < MAX_STEPS_PER_FRAME) {
      update(FIXED_STEP);
      state.accumulator -= FIXED_STEP;
      state.steps += 1;
      stepsThisFrame += 1;
    }
    if (stepsThisFrame === MAX_STEPS_PER_FRAME) {
      state.accumulator = 0;
    }

    render(state.accumulator / FIXED_STEP);
    state.handle = clock.request(frame);
  }

  return {
    start(): void {
      if (state.running) {
        return;
      }
      state.running = true;
      state.lastTime = clock.now();
      state.accumulator = 0;
      state.handle = clock.request(frame);
    },
    stop(): void {
      if (!state.running) {
        return;
      }
      state.running = false;
      if (state.handle !== null) {
        clock.cancel(state.handle);
        state.handle = null;
      }
    },
    get running(): boolean {
      return state.running;
    },
    get steps(): number {
      return state.steps;
    },
  };
}

/** Something that notifies when the container size or pixel ratio may have changed. */
export interface ResizeSignal {
  subscribe(listener: () => void): () => void;
}

/** A canvas plus the sources of its size, wired into one controller. */
export interface ViewportController {
  /** Recompute the viewport from the current container size and pixel ratio. */
  measure(): Viewport;
  /** The most recently measured viewport. */
  readonly viewport: Viewport;
  /** Begin listening for size changes. Returns an unsubscribe function. */
  observe(signal: ResizeSignal, onChange: (viewport: Viewport) => void): () => void;
}

/**
 * Bind a canvas to its container size.
 *
 * `readSize` and `readPixelRatio` are injected so this stays free of globals; a browser
 * caller passes the container's `clientWidth`/`clientHeight` and `devicePixelRatio`.
 */
export function createViewportController(
  canvas: CanvasLike,
  readSize: () => { readonly width: number; readonly height: number },
  readPixelRatio: () => number,
): ViewportController {
  let current = computeViewport(0, 0, readPixelRatio());

  function measure(): Viewport {
    const size = readSize();
    current = computeViewport(size.width, size.height, readPixelRatio());
    // Resize the backing store as part of measuring, so a caller can never read a viewport
    // that the canvas has not been resized to yet.
    applyViewport(canvas, current);
    return current;
  }

  return {
    measure,
    get viewport(): Viewport {
      return current;
    },
    observe(signal: ResizeSignal, onChange: (viewport: Viewport) => void): () => void {
      return signal.subscribe(() => {
        onChange(measure());
      });
    },
  };
}
