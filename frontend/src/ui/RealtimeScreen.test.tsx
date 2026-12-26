/**
 * Real-time combat interaction.
 *
 * These tests drive the screen through the controls a player uses. They assert the
 * presentation contract: a card or number key only selects, while a primary press on a
 * villain body part marks it and fires the selected attack. Enter and the Attack control
 * fire the selected attack at the marked or contract-default part.
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rules } from '../engine/rules';
import { installCanvasStub } from '../test/canvasStub';
import type { CanvasStub } from '../test/canvasStub';
import { installManualRaf } from '../test/manualRaf';
import type { ManualRaf } from '../test/manualRaf';
import { quietSound } from '../test/uiHarness';
import { RealtimeScreen } from './RealtimeScreen';

let canvas: CanvasStub;
let raf: ManualRaf;

beforeEach(() => {
  vi.useFakeTimers();
  // Installed after the fake clock: fake timers otherwise replace requestAnimationFrame.
  canvas = installCanvasStub();
  raf = installManualRaf();
});

afterEach(() => {
  vi.useRealTimers();
  raf.restore();
  canvas.restore();
});

function renderFight() {
  const { engine } = quietSound();
  const onFinished = vi.fn();
  render(
    <RealtimeScreen
      rules={rules}
      sound={engine}
      villainId="ultron_prime"
      difficultyId="STANDARD"
      heroId="iron_man_mk85"
      heroTier={3}
      side="left"
      tools={[]}
      upgrades={[]}
      attackLevels={{ basic: 1, skill: 1, ult: 1 }}
      seed={7}
      onFinished={onFinished}
      onAbandon={vi.fn()}
    />,
  );
  return { onFinished };
}

function startFight(): void {
  act(() => {
    vi.advanceTimersByTime(3_000);
  });
  expect(screen.queryByTestId('rt-countdown')).not.toBeInTheDocument();
  act(() => {
    raf.step(0);
    raf.step(17);
    // Carry the opening through the entry strike so the hero's shared cast lock is open.
    for (let frame = 34; frame < 1_200; frame += 17) {
      raf.step(frame);
    }
  });
}

describe('RealtimeScreen attack loadout', () => {
  it('does not attack from a card or a number key', () => {
    renderFight();
    startFight();

    fireEvent.click(screen.getByTestId('skill-skill'));
    fireEvent.keyDown(window, { code: 'Digit3' });

    expect(screen.getByTestId('skill-skill')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('skill-ult')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('rt-banner')).not.toHaveTextContent('Charged Repulsor');
  });

  it('fires the selected attack at a villain body part with a primary press', () => {
    renderFight();
    startFight();
    const stage = screen.getByTestId('rt-canvas');
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      toJSON: () => ({}),
    });

    fireEvent.click(screen.getByTestId('skill-basic'));
    fireEvent.pointerDown(stage, { button: 0, clientX: 640, clientY: 250 });
    act(() => {
      for (let frame = 1_217; frame < 2_500; frame += 17) {
        raf.step(frame);
      }
    });

    expect(screen.getByTestId('rt-aim')).toHaveTextContent('Target:');
    expect(screen.getByTestId('rt-screen')).toHaveAttribute('data-casts', '1');
    expect(screen.getByTestId('skill-basic')).toHaveTextContent('2/3 charges');
  });

  it('does not attack from a secondary mouse button', () => {
    renderFight();
    startFight();
    const stage = screen.getByTestId('rt-canvas');
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(stage, { button: 2, clientX: 640, clientY: 250 });
    act(() => {
      for (let frame = 1_217; frame < 1_400; frame += 17) {
        raf.step(frame);
      }
    });

    expect(screen.getByTestId('rt-screen')).toHaveAttribute('data-casts', '0');
  });

  it('offers the same cast through the touch Attack control', () => {
    renderFight();
    startFight();

    fireEvent.click(screen.getByTestId('skill-basic'));
    expect(screen.getByTestId('rt-attack')).toBeEnabled();
    fireEvent.click(screen.getByTestId('rt-attack'));
    act(() => {
      for (let frame = 1_217; frame < 2_500; frame += 17) {
        raf.step(frame);
      }
    });

    expect(screen.getByTestId('rt-screen')).toHaveAttribute('data-casts', '1');
    expect(screen.getByTestId('skill-basic')).toHaveTextContent('2/3 charges');
  });

  it('blocks attack input during countdown and pause', () => {
    renderFight();
    expect(screen.getByTestId('rt-attack')).toBeDisabled();

    startFight();
    fireEvent.click(screen.getByTestId('rt-pause'));
    expect(screen.getByTestId('rt-attack')).toBeDisabled();
    fireEvent.keyDown(window, { code: 'Enter' });
    expect(screen.getByTestId('rt-banner')).not.toHaveTextContent('Repulsor Burst');

    fireEvent.keyDown(window, { code: 'KeyP' });
    expect(screen.getByTestId('rt-attack')).toBeEnabled();
  });

  it('shows level, damage, charges and the default target', () => {
    renderFight();

    expect(screen.getByTestId('skill-basic')).toHaveTextContent('Level 1');
    expect(screen.getByTestId('skill-basic')).toHaveTextContent('100%');
    expect(screen.getByTestId('skill-basic')).toHaveTextContent('3/3 charges');
    expect(screen.getByTestId('rt-aim')).toHaveTextContent('contract default (chest)');
  });
});
