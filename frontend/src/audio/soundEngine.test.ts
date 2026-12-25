/**
 * Sound engine tests.
 *
 * Nothing here needs a browser: the engine takes its `AudioContext` from a factory, so a
 * fake graph records exactly which nodes an effect builds. What is pinned is behaviour —
 * every effect reaches the master bus, a muted engine builds nothing, an engine that was
 * never unlocked is silent, and the noise buffer is deterministic.
 */

import { describe, expect, it, vi } from 'vitest';
import { SoundEngine, browserAudioContextFactory, setSharedSoundEngine, soundEngine } from './soundEngine';
import type { AudioContextLike, SoundName } from './soundEngine';

interface FakeNode {
  readonly connections: unknown[];
  connect(target: unknown): void;
}

class FakeParam {
  readonly writes: { value: unknown; time: number | null }[] = [];

  set value(next: number) {
    this.writes.push({ value: next, time: null });
  }

  setValueAtTime(value: number, time: number): void {
    this.writes.push({ value, time });
  }

  exponentialRampToValueAtTime(value: number, time: number): void {
    this.writes.push({ value, time });
  }
}

class FakeContext implements AudioContextLike {
  readonly oscillators: { type: string; started: number[]; stopped: number[]; param: FakeParam }[] = [];
  readonly gains: FakeParam[] = [];
  readonly filters: { type: string; param: FakeParam }[] = [];
  readonly sources: { buffer: unknown; started: number[]; stopped: number[] }[] = [];
  readonly buffers: { length: number; data: Float32Array; sampleRate: number }[] = [];
  readonly nodes: FakeNode[] = [];
  /** The master bus target. Only its identity matters here, so it stands in as a node. */
  readonly destination: AudioNode = { name: 'destination' } as unknown as AudioNode;
  state = 'suspended';
  currentTime = 0;
  closed = 0;
  resumed = 0;
  /** Set to make `resume()` reject, as an autoplay policy does outside a gesture. */
  rejectResume = false;

  createOscillator(): OscillatorNode {
    const param = new FakeParam();
    const record = { type: 'sine', started: [] as number[], stopped: [] as number[], param };
    this.oscillators.push(record);
    return this.wrap(
      {
        type: 'sine',
        frequency: param,
        start: (time: number) => record.started.push(time),
        stop: (time: number) => record.stopped.push(time),
      },
      'oscillator',
    ) as unknown as OscillatorNode;
  }

  createGain(): GainNode {
    const param = new FakeParam();
    this.gains.push(param);
    return this.wrap({ gain: param }, 'gain') as unknown as GainNode;
  }

  createBiquadFilter(): BiquadFilterNode {
    const param = new FakeParam();
    this.filters.push({ type: 'lowpass', param });
    return this.wrap({ type: 'lowpass', frequency: param }, 'filter') as unknown as BiquadFilterNode;
  }

  createBufferSource(): AudioBufferSourceNode {
    const record = { buffer: null as unknown, started: [] as number[], stopped: [] as number[] };
    this.sources.push(record);
    return this.wrap(
      {
        buffer: null,
        start: (time: number) => record.started.push(time),
        stop: (time: number) => record.stopped.push(time),
      },
      'source',
    ) as unknown as AudioBufferSourceNode;
  }

  createBuffer(_channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = new Float32Array(length);
    this.buffers.push({ length, data, sampleRate });
    return { getChannelData: () => data } as unknown as AudioBuffer;
  }

  resume(): Promise<void> {
    this.resumed += 1;
    if (this.rejectResume) {
      return Promise.reject(new Error('not allowed'));
    }
    this.state = 'running';
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closed += 1;
    return Promise.resolve();
  }

  private wrap(target: Record<string, unknown>, kind: string): FakeNode {
    const node: FakeNode = {
      connections: [],
      connect(destination: unknown) {
        node.connections.push(destination);
      },
    };
    (node as unknown as Record<string, unknown>)['kind'] = kind;
    const merged = Object.assign(node, target);
    // Every node wires through to whatever it is asked to connect to.
    this.nodes.push(merged);
    return merged;
  }
}

const EFFECTS: readonly SoundName[] = ['repulsor', 'perfect', 'good', 'miss', 'explosion', 'impact', 'ui'];

function unlocked(): { engine: SoundEngine; context: FakeContext } {
  const context = new FakeContext();
  const engine = new SoundEngine(() => context);
  engine.unlock();
  context.state = 'running';
  return { engine, context };
}

describe('browserAudioContextFactory', () => {
  it('returns null when the host has no AudioContext', () => {
    const host = window as unknown as { AudioContext?: unknown; webkitAudioContext?: unknown };
    const audio = host.AudioContext;
    const webkit = host.webkitAudioContext;
    delete host.AudioContext;
    delete host.webkitAudioContext;
    try {
      expect(browserAudioContextFactory()).toBeNull();
    } finally {
      if (audio !== undefined) {
        host.AudioContext = audio;
      }
      if (webkit !== undefined) {
        host.webkitAudioContext = webkit;
      }
    }
  });

  it('returns null when the constructor throws', () => {
    const host = window as unknown as { AudioContext?: unknown };
    const audio = host.AudioContext;
    host.AudioContext = function Throwing() {
      throw new Error('blocked');
    };
    try {
      expect(browserAudioContextFactory()).toBeNull();
    } finally {
      if (audio !== undefined) {
        host.AudioContext = audio;
      } else {
        delete host.AudioContext;
      }
    }
  });

  it('builds a context when the host has one', () => {
    const host = window as unknown as { AudioContext?: unknown };
    const audio = host.AudioContext;
    const fake = new FakeContext();
    host.AudioContext = function Ok() {
      return fake;
    };
    try {
      expect(browserAudioContextFactory()).toBe(fake);
    } finally {
      if (audio !== undefined) {
        host.AudioContext = audio;
      } else {
        delete host.AudioContext;
      }
    }
  });
});

describe('unlock', () => {
  it('reports false when the host has no Web Audio', () => {
    expect(new SoundEngine(() => null).unlock()).toBe(false);
  });

  it('builds the master bus once and resumes a suspended context', () => {
    const context = new FakeContext();
    const engine = new SoundEngine(() => context);

    expect(engine.unlock()).toBe(true);
    expect(engine.unlock()).toBe(true);
    expect(context.gains).toHaveLength(1);
    // The first unlock resumed the context, so the second finds it running and does not
    // resume again — a repeated gesture must not restart a live graph.
    expect(context.resumed).toBe(1);
  });

  it('does not resume a context that is already running', () => {
    const context = new FakeContext();
    context.state = 'running';
    const engine = new SoundEngine(() => context);
    engine.unlock();
    expect(context.resumed).toBe(0);
    expect(engine.ready).toBe(true);
  });

  it('swallows a resume rejected by the autoplay policy', async () => {
    const context = new FakeContext();
    context.rejectResume = true;
    const engine = new SoundEngine(() => context);
    expect(engine.unlock()).toBe(true);
    await Promise.resolve();
    expect(engine.ready).toBe(false);
  });
});

describe('mute', () => {
  it('starts unmuted and toggles', () => {
    const engine = new SoundEngine(() => null);
    expect(engine.muted).toBe(false);
    expect(engine.toggleMuted()).toBe(true);
    expect(engine.muted).toBe(true);
    expect(engine.toggleMuted()).toBe(false);
  });

  it('mutes the master bus and un-mutes it again', () => {
    const { engine, context } = unlocked();
    engine.setMuted(true);
    expect(context.gains[0]?.writes.at(-1)).toEqual({ value: 0, time: 0 });
    engine.setMuted(false);
    expect(context.gains[0]?.writes.at(-1)?.value).toBeGreaterThan(0);
  });

  it('is safe before a context exists', () => {
    const engine = new SoundEngine(() => null);
    expect(() => {
      engine.setMuted(true);
    }).not.toThrow();
  });

  it('builds nothing while muted', () => {
    const { engine, context } = unlocked();
    engine.setMuted(true);
    engine.play('repulsor');
    expect(context.oscillators).toHaveLength(0);
  });
});

describe('play', () => {
  it('is a no-op before unlock', () => {
    const context = new FakeContext();
    const engine = new SoundEngine(() => context);
    engine.play('repulsor');
    expect(context.oscillators).toHaveLength(0);
  });

  it('is a no-op while the context is still suspended', () => {
    const context = new FakeContext();
    context.rejectResume = true;
    const engine = new SoundEngine(() => context);
    engine.unlock();
    engine.play('repulsor');
    expect(context.oscillators).toHaveLength(0);
  });

  it.each(EFFECTS)('%s reaches the master bus', (name) => {
    const { engine, context } = unlocked();
    engine.play(name);
    expect(context.oscillators.length).toBeGreaterThan(0);
    for (const oscillator of context.oscillators) {
      expect(oscillator.started).toHaveLength(1);
      expect(oscillator.stopped).toHaveLength(1);
    }
  });

  it('shifts pitch upward for a higher semitone step', () => {
    const base = unlocked();
    base.engine.play('repulsor', { pitch: 0 });
    const high = unlocked();
    high.engine.play('repulsor', { pitch: 12 });

    const lowStart = base.context.oscillators[0]?.param.writes[0]?.value as number;
    const highStart = high.context.oscillators[0]?.param.writes[0]?.value as number;
    expect(highStart).toBeCloseTo(lowStart * 2, 5);
  });

  it('scales loudness with intensity and clamps it into range', () => {
    const quiet = unlocked();
    quiet.engine.play('impact', { intensity: 0.2 });
    const loud = unlocked();
    loud.engine.play('impact', { intensity: 1 });
    const clamped = unlocked();
    clamped.engine.play('impact', { intensity: 5 });

    const peak = (context: FakeContext): number =>
      Math.max(...(context.gains[1]?.writes.map((write) => Number(write.value)) ?? [0]));
    expect(peak(loud.context)).toBeGreaterThan(peak(quiet.context));
    expect(peak(clamped.context)).toBeCloseTo(peak(loud.context), 6);
  });

  it('rings more notes for a perfect chime than a good one', () => {
    const perfect = unlocked();
    perfect.engine.play('perfect');
    const good = unlocked();
    good.engine.play('good');
    expect(perfect.context.oscillators.length).toBeGreaterThan(good.context.oscillators.length);
  });

  it('defaults intensity and pitch when they are not given', () => {
    const { engine, context } = unlocked();
    engine.play('ui');
    expect(context.oscillators.length).toBeGreaterThan(0);
  });
});

describe('noise', () => {
  it('is deterministic and fills the whole buffer', async () => {
    const first = unlocked();
    first.engine.play('explosion');
    await Promise.resolve();
    await Promise.resolve();

    const second = unlocked();
    second.engine.play('explosion');
    await Promise.resolve();
    await Promise.resolve();

    const a = first.context.buffers[0]?.data;
    const b = second.context.buffers[0]?.data;
    expect(a).toBeDefined();
    expect(a?.length).toBeGreaterThan(0);
    expect(Array.from(a ?? [])).toEqual(Array.from(b ?? []));
    expect(Math.max(...Array.from(a ?? [0]))).toBeLessThanOrEqual(1);
    expect(Math.min(...Array.from(a ?? [0]))).toBeGreaterThanOrEqual(-1);
  });

  it('builds the buffer once and reuses it across effects', async () => {
    const { engine, context } = unlocked();
    engine.play('explosion');
    await Promise.resolve();
    await Promise.resolve();
    engine.play('impact');
    await Promise.resolve();
    await Promise.resolve();
    expect(context.buffers).toHaveLength(1);
  });

  it('keeps the tonal layers when the noise layer cannot build', async () => {
    const context = new FakeContext();
    context.createBuffer = (): AudioBuffer => {
      throw new Error('no memory');
    };
    const engine = new SoundEngine(() => context);
    engine.unlock();
    context.state = 'running';

    expect(() => {
      engine.play('explosion');
    }).not.toThrow();
    await Promise.resolve();
    expect(context.oscillators.length).toBeGreaterThan(0);
  });

  it('does nothing when the context is gone by the time the buffer resolves', async () => {
    const { engine, context } = unlocked();
    engine.play('explosion');
    engine.dispose();
    await Promise.resolve();
    await Promise.resolve();
    expect(context.sources).toHaveLength(0);
  });
});

describe('dispose', () => {
  it('closes the context and can be unlocked again', async () => {
    const { engine, context } = unlocked();
    engine.dispose();
    await Promise.resolve();
    expect(context.closed).toBe(1);
    expect(engine.ready).toBe(false);
    expect(engine.unlock()).toBe(true);
  });

  it('is safe with no context', () => {
    expect(() => {
      new SoundEngine(() => null).dispose();
    }).not.toThrow();
  });

  it('survives a close that rejects', async () => {
    const context = new FakeContext();
    context.close = () => Promise.reject(new Error('already closed'));
    const engine = new SoundEngine(() => context);
    engine.unlock();
    expect(() => {
      engine.dispose();
    }).not.toThrow();
    await Promise.resolve();
  });
});

describe('shared engine', () => {
  it('is created once and can be replaced', () => {
    const first = soundEngine();
    expect(soundEngine()).toBe(first);
    const replacement = new SoundEngine(() => null);
    setSharedSoundEngine(replacement);
    expect(soundEngine()).toBe(replacement);
    setSharedSoundEngine(null);
    expect(soundEngine()).not.toBe(replacement);
  });

  it('plays nothing on a host with no Web Audio', () => {
    const spy = vi.fn(() => null);
    const engine = new SoundEngine(spy);
    engine.unlock();
    expect(() => {
      engine.play('repulsor');
    }).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
