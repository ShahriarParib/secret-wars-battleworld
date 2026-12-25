/**
 * The Hall of Records: a live leaderboard panel.
 *
 * The board is seeded from the API client and then kept current by the SSE stream at
 * `/api/v1/leaderboard/stream`. The panel always says which of the three states it is in —
 * connecting, live, or offline with cached data — so a stale board is never mistaken for a
 * current one, and a locally recorded run is always marked unverified.
 */

import { useState } from 'react';
import type { ApiClient } from '../api/client';
import { useLeaderboardStream } from '../api/leaderboardStream';
import styles from './LeaderboardPanel.module.css';

export interface LeaderboardPanelProps {
  readonly client: ApiClient;
  readonly villainId: string;
  readonly difficultyId: string;
  readonly villainName: string;
  /** Where the panel was opened from, so the way back says where it leads. */
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly embedded?: boolean;
}

export function LeaderboardPanel({
  client,
  villainId,
  difficultyId,
  villainName,
  backLabel,
  onBack,
  embedded = false,
}: LeaderboardPanelProps) {
  const [difficulty, setDifficulty] = useState(difficultyId);
  // One subscription, for whichever board the tabs have selected.
  const board = useLeaderboardStream({
    client,
    villainId,
    difficultyId: difficulty,
    limit: 10,
  });

  const statusLabel =
    board.status === 'live' ? 'LIVE' : board.status === 'connecting' ? 'CONNECTING' : 'OFFLINE';

  return (
    <section
      className={`${styles.panel} ${embedded ? styles.embedded : ''}`}
      aria-labelledby="leaderboard-heading"
      data-testid="leaderboard"
    >
      <header className={styles.head}>
        <p className="comic-caption">{villainName}</p>
        <h1 id="leaderboard-heading" className={styles.title}>
          Hall of Records
        </h1>
        <p className={styles.status} data-testid="leaderboard-status" data-status={board.status}>
          <span className={`${styles.dot} ${styles[board.status]}`} aria-hidden="true" />
          {statusLabel}
          {board.status === 'offline' ? ' — showing cached records' : ''}
        </p>
        {board.error !== null && (
          <p className={styles.error} role="status">
            {board.error}
          </p>
        )}
      </header>

      <div className={styles.tabs} role="group" aria-label="Difficulty">
        {['STANDARD', 'HEROIC', 'INCURSION'].map((id) => (
          <button
            key={id}
            type="button"
            className={`${styles.tab} ${difficulty === id ? styles.tabActive : ''}`}
            aria-pressed={difficulty === id}
            onClick={() => {
              setDifficulty(id);
            }}
          >
            {id}
          </button>
        ))}
      </div>

      {board.entries.length === 0 ? (
        <p className={styles.empty} data-testid="leaderboard-empty">
          No verified runs on this board yet. Be the first.
        </p>
      ) : (
        <ol className={styles.rows} data-testid="leaderboard-rows">
          {board.entries.map((entry) => (
            <li key={entry.match_id} className={styles.row}>
              <span className={styles.position}>#{entry.position}</span>
              <span className={styles.name}>
                {entry.display_name}
                {entry.local && <span className={styles.unverified}>UNVERIFIED</span>}
              </span>
              <span className={styles.rank}>{entry.rank}</span>
              <span className={styles.score}>{entry.score}</span>
              <span className={styles.meta}>
                {entry.turns_taken} turns · {(entry.clear_ms / 1000).toFixed(1)}s
              </span>
            </li>
          ))}
        </ol>
      )}

      <footer className={styles.foot}>
        <button type="button" className="comic-button comic-button--ghost" onClick={board.refresh}>
          Refresh
        </button>
        {!embedded && (
          <button type="button" className="comic-button" onClick={onBack}>
            {backLabel}
          </button>
        )}
      </footer>
    </section>
  );
}
