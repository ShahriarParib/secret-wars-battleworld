/**
 * A recording 2D context.
 *
 * Canvas is not available in Node, so the rig and trial renderers are exercised against
 * this stand-in. It answers property reads with real state, so a painter's arithmetic on
 * `globalAlpha` or `lineWidth` behaves as it would in a browser, and turns every method
 * call into a recorded entry. What a test can then assert is behavioural: which calls
 * happened, how often, in what order, and which state was written.
 */

export interface RecordingContext {
  readonly ctx: CanvasRenderingContext2D;
  /** Every method call, as `name(argCount)`. */
  readonly calls: string[];
  /** Every property write, in order, as the property name. */
  readonly writes: string[];
  saveCount(): number;
  restoreCount(): number;
  /** Whether a property was ever written. */
  wrote(property: string): boolean;
  /** How many times a method was called. */
  called(method: string): number;
  /** The current value of a property. */
  value(property: string): unknown;
}

const INITIAL_STATE: Readonly<Record<string, unknown>> = {
  globalAlpha: 1,
  globalCompositeOperation: 'source-over',
  fillStyle: '#000000',
  strokeStyle: '#000000',
  lineWidth: 1,
  lineCap: 'butt',
  lineJoin: 'miter',
  font: '10px sans-serif',
  textAlign: 'start',
  textBaseline: 'alphabetic',
};

interface GradientStub {
  readonly addColorStop: (offset: number, colour: string) => void;
  readonly stops: readonly { readonly offset: number; readonly colour: string }[];
}

/** Build a context over its own state, with an optional sink for gradient stops. */
function build(
  state: Record<string, unknown>,
  calls: string[],
  writes: string[],
): CanvasRenderingContext2D {
  const record = (name: string) => {
    return (...args: readonly unknown[]): undefined => {
      calls.push(`${name}(${String(args.length)})`);
      return undefined;
    };
  };

  const proxy = new Proxy(
    {},
    {
      get(_target, property): unknown {
        if (typeof property !== 'string') {
          return undefined;
        }
        if (property === 'createRadialGradient' || property === 'createLinearGradient') {
          return (...args: readonly unknown[]): GradientStub => {
            calls.push(`${property}(${String(args.length)})`);
            const stops: { offset: number; colour: string }[] = [];
            return {
              stops,
              addColorStop: (offset, colour) => {
                calls.push('addColorStop(2)');
                stops.push({ offset, colour });
              },
            };
          };
        }
        if (property in state) {
          return state[property];
        }
        return record(property);
      },
      set(_target, property, value): boolean {
        if (typeof property === 'string') {
          state[property] = value;
          writes.push(property);
        }
        return true;
      },
    },
  );

  return proxy as unknown as CanvasRenderingContext2D;
}

export function recordingContext(): RecordingContext {
  const state: Record<string, unknown> = { ...INITIAL_STATE };
  const calls: string[] = [];
  const writes: string[] = [];
  const ctx = build(state, calls, writes);

  return {
    ctx,
    calls,
    writes,
    saveCount: () => calls.filter((call) => call.startsWith('save(')).length,
    restoreCount: () => calls.filter((call) => call.startsWith('restore(')).length,
    wrote: (property) => writes.includes(property),
    called: (method) => calls.filter((call) => call.startsWith(`${method}(`)).length,
    value: (property) => state[property],
  };
}

/** The parts of an offscreen canvas this project's sprite cache needs. */
export interface SpriteCanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): CanvasRenderingContext2D | null;
}

/** An offscreen canvas backed by a recording context. */
export function recordingSpriteCanvas(width: number, height: number): {
  readonly canvas: SpriteCanvasLike;
  readonly context: RecordingContext;
} {
  const context = recordingContext();
  return {
    canvas: { width, height, getContext: () => context.ctx },
    context,
  };
}
