import { useEffect, useState } from 'react';
import { fetchHealth, type HealthState } from '../api/health';
import styles from './HealthPanel.module.css';

export function HealthPanel() {
  const [state, setState] = useState<HealthState>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();

    void fetchHealth(controller.signal)
      .then((health) => {
        setState({ kind: 'ready', health });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') {
          return;
        }
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : 'Unknown error',
        });
      });

    return () => {
      controller.abort();
    };
  }, []);

  return (
    <section className={styles.panel} aria-labelledby="health-heading">
      <h2 id="health-heading" className={styles.heading}>
        API status
      </h2>

      {state.kind === 'loading' && <p className={styles.muted}>Checking…</p>}

      {state.kind === 'ready' && (
        <p className={styles.ok} data-testid="health-status">
          {state.health.status}
        </p>
      )}

      {state.kind === 'error' && (
        <p className={styles.error} role="alert" data-testid="health-error">
          {state.message}
        </p>
      )}
    </section>
  );
}
