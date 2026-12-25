/**
 * Procedural Web Audio sound effects.
 *
 * There are no audio assets: every effect is synthesised from oscillators, noise and
 * envelopes at play time. That keeps the bundle free of media files and lets the pitch of
 * a chime follow the game's state (a longer streak rings higher).
 *
 * Two browser rules shape the API:
 *
 * - An `AudioContext` starts suspended and may only be resumed from a user gesture, so
 *   `unlock()` must be called from a click or key handler. Every play call is a no-op
 *   until then, and a host without Web Audio is simply silent.
 * - Autoplay policies make an unexpected `resume()` reject, so nothing here awaits it or
 *   lets a rejection escape.
 */

/** Every effect the game can play. */
export type SoundName = 'repulsor' | 'perfect' | 'good' | 'miss' | 'explosion' | 'impact' | 'ui';

/** The parts of `AudioContext` this engine uses. */
export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: AudioNode;
  createOscillator(): OscillatorNode;
  createGain(): GainNode;
  createBiquadFilter(): BiquadFilterNode;
  createBufferSource(): AudioBufferSourceNode;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer;
  resume(): Promise<void>;
  close(): Promise<void>;
}

/** Builds the context, or returns null when the host has no Web Audio. */
export type AudioContextFactory = () => AudioContextLike | null;

/** Factory backed by the browser, or null outside one. */
export function browserAudioContextFactory(): AudioContextLike | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const host = window as unknown as {
    AudioContext?: new () => AudioContextLike;
    webkitAudioContext?: new () => AudioContextLike;
  };
  const Ctor = host.AudioContext ?? host.webkitAudioContext;
  if (Ctor === undefined) {
    return null;
  }
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

const MASTER_GAIN = 0.32;
/** Sample rate of the synthesised noise buffer. */
const NOISE_SAMPLE_RATE = 22050;

export class SoundEngine {
  private readonly factory: AudioContextFactory;
  private context: AudioContextLike | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private mutedState = false;
  /** Serialises noise generation so two overlapping plays cannot double-build the buffer. */
  private noisePromise: Promise<AudioBuffer | null> | null = null;

  constructor(factory: AudioContextFactory = browserAudioContextFactory) {
    this.factory = factory;
  }

  /** Whether sound is switched off. */
  get muted(): boolean {
    return this.mutedState;
  }

  /** Whether a context exists and has been resumed. */
  get ready(): boolean {
    return this.context !== null && this.master !== null && this.context.state === 'running';
  }

  /**
   * Create and resume the context. Call from a user gesture.
   *
   * Safe to call repeatedly: a context that already exists is only resumed. Returns
   * whether the engine can play afterwards.
   */
  unlock(): boolean {
    if (this.context === null) {
      this.context = this.factory();
      if (this.context === null) {
        return false;
      }
      const master = this.context.createGain();
      master.gain.value = this.mutedState ? 0 : MASTER_GAIN;
      master.connect(this.context.destination);
      this.master = master;
    }

    if (this.context.state !== 'running') {
      void this.context.resume().catch(() => {
        // A resume outside a user gesture is rejected by policy; the next gesture retries.
      });
    }
    return true;
  }

  /** Switch sound off or on. A muted engine still builds its graph, so unmuting is instant. */
  setMuted(muted: boolean): void {
    this.mutedState = muted;
    if (this.context !== null && this.master !== null) {
      this.master.gain.setValueAtTime(muted ? 0 : MASTER_GAIN, this.context.currentTime);
    }
  }

  /** Toggle mute and return the new state. */
  toggleMuted(): boolean {
    this.setMuted(!this.mutedState);
    return this.mutedState;
  }

  /**
   * Play an effect.
   *
   * `intensity` (0..1) scales loudness and brightness, and `pitch` shifts the effect
   * upwards in semitone steps, so a rising streak can climb. Both are optional.
   */
  play(name: SoundName, options: { readonly intensity?: number; readonly pitch?: number } = {}): void {
    if (this.mutedState || !this.ready || this.context === null || this.master === null) {
      return;
    }
    const intensity = Math.min(1, Math.max(0.15, options.intensity ?? 0.8));
    const semitones = options.pitch ?? 0;

    switch (name) {
      case 'repulsor':
        this.playRepulsor(intensity, semitones);
        break;
      case 'perfect':
        this.playChime(intensity, semitones, [0, 4, 7, 12]);
        break;
      case 'good':
        this.playChime(intensity, semitones, [0, 7]);
        break;
      case 'miss':
        this.playMiss(intensity);
        break;
      case 'explosion':
        this.playExplosion(intensity);
        break;
      case 'impact':
        this.playImpact(intensity, semitones);
        break;
      case 'ui':
        this.playBlip(intensity, semitones);
        break;
    }
  }

  /** Release the context. The engine can be unlocked again afterwards. */
  dispose(): void {
    const context = this.context;
    this.context = null;
    this.master = null;
    this.noise = null;
    this.noisePromise = null;
    if (context !== null) {
      void context.close().catch(() => {
        // Closing an already-closed context rejects; nothing to recover.
      });
    }
  }

  // --- Building blocks -----------------------------------------------------

  private envelope(gain: GainNode, start: number, attack: number, peak: number, decay: number): void {
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), start + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + attack + decay);
  }

  private tone(
    type: OscillatorType,
    fromHz: number,
    toHz: number,
    start: number,
    attack: number,
    peak: number,
    decay: number,
  ): void {
    const context = this.context;
    if (context === null || this.master === null) {
      return;
    }
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(fromHz, start);
    oscillator.frequency.exponentialRampToValueAtTime(Math.max(20, toHz), start + attack + decay);
    this.envelope(gain, start, attack, peak, decay);
    oscillator.connect(gain);
    gain.connect(this.master);
    oscillator.start(start);
    oscillator.stop(start + attack + decay + 0.02);
  }

  private async noiseBuffer(): Promise<AudioBuffer | null> {
    const context = this.context;
    if (context === null) {
      return null;
    }
    if (this.noise !== null) {
      return this.noise;
    }
    this.noisePromise ??= Promise.resolve().then(() => {
      const buffer = context.createBuffer(1, NOISE_SAMPLE_RATE, NOISE_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      // A deterministic LCG rather than Math.random, so a burst sounds the same every time.
      let seed = 0x2545f491;
      for (let index = 0; index < channel.length; index += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        channel[index] = (seed / 0xffffffff) * 2 - 1;
      }
      this.noise = buffer;
      return buffer;
    });
    return this.noisePromise;
  }

  private playNoise(
    filterType: BiquadFilterType,
    fromHz: number,
    toHz: number,
    start: number,
    attack: number,
    peak: number,
    decay: number,
  ): void {
    const context = this.context;
    if (context === null || this.master === null) {
      return;
    }
    void this.noiseBuffer()
      .then((buffer) => {
        if (buffer === null || this.context === null || this.master === null) {
          return;
        }
        const source = this.context.createBufferSource();
        source.buffer = buffer;
        const filter = this.context.createBiquadFilter();
        filter.type = filterType;
        filter.frequency.setValueAtTime(fromHz, start);
        filter.frequency.exponentialRampToValueAtTime(Math.max(30, toHz), start + attack + decay);
        const gain = this.context.createGain();
        this.envelope(gain, start, attack, peak, decay);
        source.connect(filter);
        filter.connect(gain);
        gain.connect(this.master);
        source.start(start);
        source.stop(start + attack + decay + 0.02);
      })
      .catch(() => {
        // A noise layer that fails to build must not take the tonal layers down with it.
      });
  }

  // --- Effects -------------------------------------------------------------

  private playRepulsor(intensity: number, semitones: number): void {
    const context = this.context;
    if (context === null) {
      return;
    }
    const now = context.currentTime;
    const scale = Math.pow(2, semitones / 12);
    // A rising charge whine, then a downward zap as the beam leaves the palm.
    this.tone('sawtooth', 240 * scale, 1500 * scale, now, 0.05, 0.22 * intensity, 0.09);
    this.tone('square', 1500 * scale, 180 * scale, now + 0.05, 0.008, 0.28 * intensity, 0.3);
    this.tone('sine', 90 * scale, 40 * scale, now + 0.05, 0.01, 0.45 * intensity, 0.28);
    this.playNoise('bandpass', 3200, 500, now + 0.05, 0.005, 0.3 * intensity, 0.24);
  }

  private playChime(intensity: number, semitones: number, intervals: readonly number[]): void {
    const context = this.context;
    if (context === null) {
      return;
    }
    const now = context.currentTime;
    const root = 660 * Math.pow(2, semitones / 12);
    intervals.forEach((interval, index) => {
      const start = now + index * 0.055;
      const frequency = root * Math.pow(2, interval / 12);
      this.tone('triangle', frequency, frequency, start, 0.006, 0.3 * intensity, 0.34);
      this.tone('sine', frequency * 2, frequency * 2, start, 0.004, 0.12 * intensity, 0.2);
    });
  }

  private playMiss(intensity: number): void {
    const context = this.context;
    if (context === null) {
      return;
    }
    const now = context.currentTime;
    this.tone('sawtooth', 190, 70, now, 0.01, 0.3 * intensity, 0.26);
    this.tone('square', 96, 48, now, 0.01, 0.2 * intensity, 0.3);
    this.playNoise('lowpass', 900, 180, now, 0.01, 0.22 * intensity, 0.22);
  }

  private playExplosion(intensity: number): void {
    const context = this.context;
    if (context === null) {
      return;
    }
    const now = context.currentTime;
    this.tone('sine', 120, 28, now, 0.01, 0.7 * intensity, 0.7);
    this.tone('triangle', 62, 24, now, 0.02, 0.5 * intensity, 0.9);
    this.playNoise('lowpass', 2600, 120, now, 0.01, 0.6 * intensity, 0.8);
  }

  private playImpact(intensity: number, semitones: number): void {
    const context = this.context;
    if (context === null) {
      return;
    }
    const now = context.currentTime;
    const scale = Math.pow(2, semitones / 12);
    this.tone('square', 210 * scale, 55 * scale, now, 0.004, 0.42 * intensity, 0.16);
    this.tone('sine', 110 * scale, 42 * scale, now, 0.004, 0.55 * intensity, 0.22);
    this.playNoise('highpass', 1800, 900, now, 0.003, 0.35 * intensity, 0.12);
  }

  private playBlip(intensity: number, semitones: number): void {
    const context = this.context;
    if (context === null) {
      return;
    }
    const now = context.currentTime;
    const frequency = 520 * Math.pow(2, semitones / 12);
    this.tone('square', frequency, frequency * 1.3, now, 0.004, 0.14 * intensity, 0.07);
  }
}

/** The engine the app shares. Created lazily so importing this module touches no audio. */
let sharedEngine: SoundEngine | null = null;

export function soundEngine(): SoundEngine {
  sharedEngine ??= new SoundEngine();
  return sharedEngine;
}

/** Test seam: replace the shared engine, or drop it by passing null. */
export function setSharedSoundEngine(engine: SoundEngine | null): void {
  sharedEngine = engine;
}
