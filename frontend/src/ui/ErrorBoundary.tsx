/**
 * Last line of defence for a render error.
 *
 * A thrown error anywhere below this boundary unmounts the tree, which on a canvas-driven
 * game means a black screen with no way back. The boundary keeps the shell, names what
 * failed, and offers a way out that does not require a reload.
 */

import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import styles from './ErrorBoundary.module.css';

export interface ErrorBoundaryProps {
  readonly children: ReactNode;
  /** Shown instead of the default panel. */
  readonly fallback?: (error: Error, reset: () => void) => ReactNode;
  /** Called once per caught error, for logging. */
  readonly onError?: (error: Error, info: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  readonly error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
  }

  private readonly reset = (): void => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) {
      return this.props.children;
    }
    if (this.props.fallback !== undefined) {
      return this.props.fallback(error, this.reset);
    }
    return (
      <div className={styles.boundary} role="alert">
        <div className={`comic-panel ${styles.panel}`}>
          <p className="comic-caption">Something broke</p>
          <h2 className={styles.title}>The panel cracked</h2>
          <p className={styles.message}>{error.message}</p>
          <div className={styles.actions}>
            <button type="button" className="comic-button" onClick={this.reset}>
              Try again
            </button>
            <button
              type="button"
              className="comic-button comic-button--ghost"
              onClick={() => {
                window.location.assign('/');
              }}
            >
              Back to title
            </button>
          </div>
        </div>
      </div>
    );
  }
}
