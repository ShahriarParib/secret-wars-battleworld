/**
 * A 2D context for jsdom.
 *
 * jsdom has no canvas, so `getContext('2d')` returns null and every painter bails out
 * early. Installing this returns a permissive recording context instead, so a screen can
 * be rendered — and its frame loop stepped — without pulling in a native canvas package.
 * Nothing here asserts on pixels; the rig and trial renderers have their own tests.
 */

import { recordingContext } from './recordingContext';
import type { RecordingContext } from './recordingContext';

export interface CanvasStub {
  /** Every context handed out, in creation order. */
  readonly contexts: RecordingContext[];
  restore(): void;
}

export interface CanvasStubOptions {
  /** When false, `getContext('2d')` answers null, as a host with no canvas would. */
  readonly withContext?: boolean;
}

export function installCanvasStub(options: CanvasStubOptions = {}): CanvasStub {
  const contexts: RecordingContext[] = [];
  const withContext = options.withContext ?? true;
  // Saved as a descriptor rather than a bound method: restoring the original function
  // verbatim is the only way jsdom's IDL wrapper keeps working on later tests.
  const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext');

  HTMLCanvasElement.prototype.getContext = function stubbed(
    this: HTMLCanvasElement,
    contextId: string,
  ): RenderingContext | null {
    if (contextId !== '2d' || !withContext) {
      return null;
    }
    const context = recordingContext();
    contexts.push(context);
    return context.ctx;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;

  return {
    contexts,
    restore(): void {
      if (descriptor !== undefined) {
        Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', descriptor);
      }
    },
  };
}
