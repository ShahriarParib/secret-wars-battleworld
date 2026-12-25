/**
 * Result screen.
 *
 * Shows what the server decided, or — when there is no server — what the engine computed
 * locally, clearly labelled as unverified. The two are never mixed: a verified run shows the
 * server's score and rank, and a local run says so in the same place the number is.
 *
 * The style tally (perfect locks, parries) is shown as flavour and explicitly excluded from
 * the score, because timing is presentation and the engine never sees it.
 */

import type { StageResult } from '../game/stage/combatStage';
import type { FinishMatchResponse } from '../api/client';
import styles from './ResultScreen.module.css';

export interface ResultScreenProps {
  readonly result: StageResult;
  readonly villainName: string;
  readonly difficultyId: string;
  readonly verification: FinishMatchResponse | null;
  readonly verificationError: string | null;
  readonly verifying: boolean;
  readonly onLeaderboard: () => void;
  readonly onRetry: () => void;
  readonly onBack: () => void;
}

export function ResultScreen({
  result,
  villainName,
  difficultyId,
  verification,
  verificationError,
  verifying,
  onLeaderboard,
  onRetry,
  onBack,
}: ResultScreenProps) {
  const won = result.status === 'won';
  const verified = verification !== null && verification.verification_status === 'verified';
  const score = verification?.score ?? result.score;
  const rank = verification?.rank ?? result.rank;

  return (
    <section className={styles.screen} aria-labelledby="result-heading">
      <div className={`comic-panel halftone-corners ${styles.card}`}>
        <p className="comic-caption">{difficultyId}</p>
        <h1
          id="result-heading"
          className={`${styles.title} ${won ? styles.won : styles.lost}`}
          data-testid="result-title"
        >
          {won ? 'Victory' : 'Defeated'}
        </h1>
        <p className={styles.sub}>
          {won ? `${villainName} has fallen.` : `${villainName} still holds the domain.`}
        </p>

        {won ? (
          <dl className={styles.stats}>
            <div>
              <dt>Score</dt>
              <dd data-testid="result-score">{score}</dd>
            </div>
            <div>
              <dt>Rank</dt>
              <dd data-testid="result-rank">{rank}</dd>
            </div>
            <div>
              <dt>Turns</dt>
              <dd>{verification?.turns_taken ?? result.turns}</dd>
            </div>
            <div>
              <dt>Time</dt>
              <dd>{(result.durationMs / 1000).toFixed(1)}s</dd>
            </div>
          </dl>
        ) : null}

        <p className={styles.styleLine}>
          Style {result.style} — {result.perfects} perfect locks, {result.parries} parries. Not part
          of the score.
        </p>

        <p className={styles.verdict} data-testid="result-verdict">
          {verifying && 'Verifying the run on the server…'}
          {!verifying && verified && 'Verified by the server. Your result is on the board.'}
          {!verifying &&
            verification !== null &&
            !verified &&
            `Run recorded as ${verification.verification_status}. It is not ranked.`}
          {!verifying && verification === null && verificationError === null && 'Run recorded.'}
          {!verifying && verification === null && verificationError !== null && verificationError}
        </p>

        {verification !== null && verification.flag_reasons.length > 0 && (
          <ul className={styles.reasons}>
            {verification.flag_reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )}

        <div className={styles.actions}>
          <button type="button" className="comic-button" onClick={onLeaderboard}>
            Hall of Records
          </button>
          <button type="button" className="comic-button comic-button--ghost" onClick={onRetry}>
            Run it again
          </button>
          <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
            Back to Battleworld
          </button>
        </div>
      </div>
    </section>
  );
}
