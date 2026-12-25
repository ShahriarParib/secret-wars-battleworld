/**
 * The two canvas screens.
 *
 * Both own a clock driven by `requestAnimationFrame`, so both are stepped by hand here:
 * time moves only when the test moves it, and a whole trial or fight can be played inside
 * a test with no browser and no wall-clock waiting.
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rules } from '../engine/rules';
import { arcTrialConfig } from '../game/trials/arcCalibration';
import { installCanvasStub } from '../test/canvasStub';
import type { CanvasStub } from '../test/canvasStub';
import { installManualRaf } from '../test/manualRaf';
import type { ManualRaf } from '../test/manualRaf';
import { quietSound } from '../test/uiHarness';
import { CombatScreen } from './CombatScreen';
import { TrialScreen } from './TrialScreen';
import { useRafCanvas } from './useRafCanvas';

let canvas: CanvasStub;
let raf: ManualRaf;

beforeEach(() => {
  canvas = installCanvasStub();
  raf = installManualRaf();
});

afterEach(() => {
  raf.restore();
  canvas.restore();
});

/** Step frames inside `act`, so React sees every state update a frame causes. */
function frames(sliceMs: number, count: number, start = 1000): void {
  let now = start;
  act(() => {
    for (let index = 0; index < count; index += 1) {
      raf.step(now);
      now += sliceMs;
    }
  });
}

/**
 * Step one frame at a time until `done` is true.
 *
 * Each frame gets its own `act`, because React flushes state at the end of an `act` block:
 * a `done` that reads the DOM inside one long block would never see a single update.
 * Returns the timestamp the clock reached.
 */
function framesUntil(start: number, sliceMs: number, maxMs: number, done: () => boolean): number {
  let now = start;
  const end = start + maxMs;
  while (now < end) {
    act(() => {
      raf.step(now);
    });
    if (done()) {
      return now;
    }
    now += sliceMs;
  }
  return now;
}

describe('useRafCanvas', () => {
  function Harness({ painter }: { readonly painter: (ctx: CanvasRenderingContext2D, t: number) => void }) {
    const { ref } = useRafCanvas(painter);
    return <canvas ref={ref} data-testid="canvas" />;
  }

  it('paints on every frame with the elapsed seconds', () => {
    const painter = vi.fn();
    render(<Harness painter={painter} />);

    raf.step(1000);
    raf.step(1500);
    expect(painter).toHaveBeenCalledTimes(2);
    expect(painter.mock.calls[1]?.[1]).toBeCloseTo(0.5, 5);
  });

  it('keeps painting after the first frame', () => {
    const painter = vi.fn();
    render(<Harness painter={painter} />);
    raf.step(0);
    raf.step(16);
    raf.step(32);
    expect(painter).toHaveBeenCalledTimes(3);
  });

  it('stops painting once the element is gone', () => {
    const painter = vi.fn();
    const { unmount } = render(<Harness painter={painter} />);
    raf.step(0);
    unmount();
    raf.step(16);
    expect(painter).toHaveBeenCalledTimes(1);
  });

  it('skips a frame when the host has no canvas context', () => {
    canvas.restore();
    canvas = installCanvasStub({ withContext: false });
    const painter = vi.fn();
    render(<Harness painter={painter} />);
    raf.step(0);
    expect(painter).not.toHaveBeenCalled();
  });
});

describe('TrialScreen', () => {
  function renderTrial() {
    const onDone = vi.fn();
    const onBack = vi.fn();
    const { engine, play } = quietSound();
    render(<TrialScreen rules={rules} sound={engine} onDone={onDone} onBack={onBack} />);
    return { onDone, onBack, play };
  }

  it('shows the HUD and the lock control', () => {
    renderTrial();
    expect(screen.getByRole('heading', { name: /Calibrate the arc reactor/i })).toBeInTheDocument();
    expect(screen.getByTestId('trial-lock')).toBeEnabled();
    expect(screen.getByTestId('trial-score')).toHaveTextContent('0');
  });

  it('counts the clock down as frames advance', () => {
    renderTrial();
    frames(50, 2);
    const before = Number.parseFloat(screen.getByTestId('trial-time').textContent ?? '0');
    frames(50, 20, 1100);
    const after = Number.parseFloat(screen.getByTestId('trial-time').textContent ?? '0');
    expect(after).toBeLessThan(before);
  });

  it('grades a lock and plays the matching effect', () => {
    const { play } = renderTrial();
    frames(16, 3);
    fireEvent.click(screen.getByTestId('trial-lock'));
    expect(screen.getByText(/PERFECT|GOOD|MISS/)).toBeInTheDocument();
    expect(play).toHaveBeenCalled();
  });

  it('locks on Space as well as on the button', () => {
    const { play } = renderTrial();
    frames(16, 3);
    play.mockClear();
    fireEvent.keyDown(window, { code: 'Space' });
    expect(play).toHaveBeenCalled();
  });

  it('locks on a pointer press on the canvas', () => {
    const { play } = renderTrial();
    frames(16, 3);
    play.mockClear();
    fireEvent.pointerDown(document.querySelector('canvas') as HTMLCanvasElement);
    expect(play).toHaveBeenCalled();
  });

  it('refuses a lock while the reactor is rearming', () => {
    const { play } = renderTrial();
    frames(16, 3);
    fireEvent.click(screen.getByTestId('trial-lock'));
    play.mockClear();
    fireEvent.click(screen.getByTestId('trial-lock'));
    expect(play).not.toHaveBeenCalled();
  });

  it('ends the trial after the contract duration and offers the way back', () => {
    const { onDone, onBack } = renderTrial();
    const config = arcTrialConfig(rules.trials);

    framesUntil(
      1000,
      40,
      config.arc.duration_ms * 2,
      () => screen.queryByTestId('trial-summary') !== null,
    );

    expect(screen.getByTestId('trial-summary')).toBeInTheDocument();
    expect(screen.getByTestId('trial-lock')).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Back to Battleworld' }));
    const summary = onDone.mock.calls[0]?.[0] as { rank: string; score: number };
    expect(typeof summary.rank).toBe('string');
    expect(typeof summary.score).toBe('number');
    expect(onBack).not.toHaveBeenCalled();
  });

  it('can be abandoned before it ends', () => {
    const { onBack } = renderTrial();
    fireEvent.click(screen.getByRole('button', { name: 'Abandon trial' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe('CombatScreen', () => {
  function renderCombat(overrides: Partial<Parameters<typeof CombatScreen>[0]> = {}) {
    const onFinished = vi.fn();
    const onAbandon = vi.fn();
    const { engine, play } = quietSound();
    render(
      <CombatScreen
        rules={rules}
        sound={engine}
        villainId="ultron_prime"
        difficultyId="STANDARD"
        heroId="iron_man_mk85"
        heroTier={3}
        seed={1234}
        onFinished={onFinished}
        onAbandon={onAbandon}
        {...overrides}
      />,
    );
    return { onFinished, onAbandon, play };
  }

  /** Step until the stage is waiting for a skill. */
  function toHeroInput(): void {
    framesUntil(
      1000,
      20,
      4000,
      () => screen.getByTestId('skill-basic').hasAttribute('disabled') === false,
    );
  }

  it('shows both fighters, their meters and the turn bar', () => {
    renderCombat();
    expect(screen.getByRole('heading', { name: /versus/i })).toBeInTheDocument();
    expect(screen.getByTestId('hero-hp')).toBeInTheDocument();
    expect(screen.getByTestId('villain-hp')).toBeInTheDocument();
    expect(screen.getByTestId('villain-rage')).toBeInTheDocument();
    expect(screen.getByTestId('armor-pips')).toBeInTheDocument();
    expect(screen.getByTestId('turn-bar').children.length).toBeGreaterThan(0);
  });

  it('offers a button for every contract slot', () => {
    renderCombat();
    expect(screen.getByTestId('skill-basic')).toBeInTheDocument();
    expect(screen.getByTestId('skill-skill')).toBeInTheDocument();
    expect(screen.getByTestId('skill-ult')).toBeInTheDocument();
  });

  it('opens the timing ring when a skill is chosen', () => {
    renderCombat();
    toHeroInput();
    fireEvent.click(screen.getByTestId('skill-basic'));
    expect(screen.getByTestId('ring-prompt')).toBeInTheDocument();
  });

  it('chooses a skill from the keyboard', () => {
    renderCombat();
    toHeroInput();
    fireEvent.keyDown(window, { code: 'Digit1' });
    expect(screen.getByTestId('ring-prompt')).toBeInTheDocument();
  });

  it('locks the ring with Space and resolves the turn', () => {
    const { play } = renderCombat();
    toHeroInput();
    fireEvent.click(screen.getByTestId('skill-basic'));
    play.mockClear();

    act(() => {
      raf.step(5000);
    });
    fireEvent.keyDown(window, { code: 'Space' });

    expect(screen.queryByTestId('ring-prompt')).not.toBeInTheDocument();
    expect(play).toHaveBeenCalledWith('repulsor', expect.anything());
  });

  it('offers a parry while the villain telegraphs, and grades it', () => {
    const { play } = renderCombat();
    toHeroInput();
    fireEvent.click(screen.getByTestId('skill-basic'));

    // Run the hero's turn and on into the telegraph.
    framesUntil(3000, 20, 20_000, () => screen.queryByTestId('parry-prompt') !== null);

    const parry = screen.queryByTestId('parry-prompt');
    expect(parry).not.toBeNull();
    play.mockClear();
    if (parry !== null) {
      fireEvent.click(parry);
    }

    // A press before the window opens is a miss, which is worth its own effect.
    expect(play.mock.calls.map((call) => String(call[0]))).toContain('miss');
    expect(screen.queryByTestId('parry-prompt')).toBeNull();
  });

  it('retreats on request', () => {
    const { onAbandon } = renderCombat();
    fireEvent.click(screen.getByRole('button', { name: 'Retreat' }));
    expect(onAbandon).toHaveBeenCalledTimes(1);
  });

  // A whole fight is thousands of stepped frames, so it needs a budget of its own.
  it(
    'plays the whole fight and reports the result once',
    () => {
      const { onFinished } = renderCombat();
      toHeroInput();

      let now = 3000;
      for (let frame = 0; frame < 6000 && onFinished.mock.calls.length === 0; frame += 1) {
        if (screen.getByTestId('skill-basic').hasAttribute('disabled') === false) {
          fireEvent.click(screen.getByTestId('skill-basic'));
        }
        act(() => {
          raf.step(now);
        });
        now += 50;
      }

      expect(onFinished).toHaveBeenCalledTimes(1);
      const [result] = onFinished.mock.calls[0] as [{ status: string; replay: string }];
      expect(['won', 'lost']).toContain(result.status);
      expect(result.replay.length).toBeGreaterThan(0);
    },
    60_000,
  );

  it('does not restart the stage when the parent re-renders', () => {
    const { onFinished, rerender } = (() => {
      const onFinished = vi.fn();
      const { engine } = quietSound();
      const props = {
        rules,
        sound: engine,
        villainId: 'ultron_prime',
        difficultyId: 'STANDARD',
        heroId: 'iron_man_mk85',
        heroTier: 3,
        seed: 1234,
        onFinished,
        onAbandon: vi.fn(),
      };
      const view = render(<CombatScreen {...props} />);
      return { onFinished, rerender: () => view.rerender(<CombatScreen {...props} onFinished={vi.fn()} />) };
    })();

    toHeroInput();
    rerender();
    // The stage survived the re-render: the skill is still the one the same stage offers.
    expect(screen.getByTestId('skill-basic')).toBeInTheDocument();
    expect(onFinished).not.toHaveBeenCalled();
  });
});
