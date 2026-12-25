/**
 * Mulberry32, the only source of randomness in the engine.
 *
 * This is the TypeScript half of a cross-language contract: `backend/app/core/rules_math.py`
 * implements the same generator, and `contracts/parity_vectors.json` pins both to identical
 * outputs. The contract's `formulas.mulberry32` states the algorithm.
 *
 * Every operation is 32-bit unsigned and uses `Math.imul`, so results cannot drift between
 * languages or platforms. Nothing here reads a clock or a global.
 */

/** Largest value representable in 32 unsigned bits. */
export const UINT32_MAX = 0xffffffff;

/** Divisor that maps a uint32 into [0, 1). */
export const FLOAT_DIVISOR = 4294967296;

/** Immutable PRNG state. The caller owns it; nothing here is global. */
export interface PrngState {
  readonly a: number;
}

/** One step of the generator: the next state and the uint32 it produced. */
export interface PrngStep {
  readonly state: PrngState;
  readonly value: number;
}

/** Normalise any integer to a uint32 without relying on 32-bit overflow behaviour. */
function toUint32(value: number): number {
  return value >>> 0;
}

/** `Math.imul` on two uint32 values, returned as a uint32. */
function imul32(a: number, b: number): number {
  return Math.imul(toUint32(a), toUint32(b)) >>> 0;
}

/** Create a generator from a seed. Any integer is accepted and reduced to uint32. */
export function createPrng(seed: number): PrngState {
  return { a: toUint32(seed) };
}

/**
 * Advance the generator by one step.
 *
 * Mirrors `mulberry32_next` in the Python reference, including the order of the
 * shift/xor/multiply operations and the final `>>> 14` mix.
 */
export function nextUint32(state: PrngState): PrngStep {
  const a = toUint32(state.a + 0x6d2b79f5);
  let t = a;
  t = imul32(t ^ (t >>> 15), t | 1);
  t = toUint32(t ^ toUint32(t + imul32(t ^ (t >>> 7), t | 61)));
  const value = toUint32(t ^ (t >>> 14));
  return { state: { a }, value };
}

/** Convert a uint32 output to the canonical float in [0, 1). */
export function mulberry32Float(value: number): number {
  return toUint32(value) / FLOAT_DIVISOR;
}

/** Return `count` steps starting from `seed`, each carrying its state and value. */
export function mulberry32Sequence(seed: number, count: number): PrngStep[] {
  const steps: PrngStep[] = [];
  let state = createPrng(seed);
  for (let index = 0; index < count; index += 1) {
    const step = nextUint32(state);
    steps.push(step);
    state = step.state;
  }
  return steps;
}

/**
 * Draw an integer in `[0, maxExclusive)`.
 *
 * The draw is `value % maxExclusive` on the uint32, which keeps it integer-only and
 * reproducible in Python. Callers that need a uniform float use `mulberry32Float`.
 */
export function nextInt(state: PrngState, maxExclusive: number): PrngStep & { readonly index: number } {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
    throw new RangeError(`maxExclusive must be a positive integer, got ${maxExclusive}`);
  }
  const step = nextUint32(state);
  return { state: step.state, value: step.value, index: step.value % maxExclusive };
}

/**
 * Draw a boolean that is true with probability `percent` (0-100).
 *
 * `roll < percent` with `roll` an integer in [0, 100), so a 0% chance never fires and a
 * 100% chance always does, without any float comparison.
 */
export function nextPercent(state: PrngState, percent: number): PrngStep & { readonly hit: boolean } {
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new RangeError(`percent must be an integer in 0..100, got ${percent}`);
  }
  const step = nextInt(state, 100);
  return { state: step.state, value: step.value, hit: step.index < percent };
}
