/**
 * The real-time result screen.
 *
 * It shows what the fight paid — coins, points and the tasks it completed — next to the
 * score the engine computed. The server verdict is shown when there is one, in the same
 * place as the number, so an unverified run is never mistaken for a ranked one.
 */

import type { ProgressionTask } from '../engine/rules';
import type { RtResult } from '../game/rtCombat';
import type { FinishMatchResponse } from '../api/client';
import { heroRigKind } from '../game/vfx/vectorRigs';
import { villainRigKind } from '../game/rtStage';
import { RigPortrait } from './RigPortrait';
import styles from './RtResultScreen.module.css';

export interface RtRewardView {
  readonly coins: number;
  readonly points: number;
  readonly completedTasks: readonly ProgressionTask[];
}

export interface RtResultScreenProps {
  readonly result: RtResult;
  readonly reward: RtRewardView | null;
  readonly villainName: string;
  readonly villainId: string;
  readonly heroName: string;
  readonly heroId: string;
  readonly difficultyId: string;
  readonly verification: FinishMatchResponse | null;
  readonly verificationError: string | null;
  readonly verifying: boolean;
  readonly onWatchReplay: () => void;
  readonly onRetry: () => void;
  readonly onBack: () => void;
}

export function RtResultScreen({
  result,
  reward,
  villainName,
  villainId,
  heroName,
  heroId,
  difficultyId,
  verification,
  verificationError,
  verifying,
  onWatchReplay,
  onRetry,
  onBack,
}: RtResultScreenProps) {
  const won = result.status === 'won';
  const verified = verification !== null && verification.verification_status === 'verified';
  const score = verification?.score ?? result.score;
  const rank = verification?.rank ?? result.rank;

  return (
    <section className={styles.screen} aria-labelledby="rt-result-heading">
      <div className={`comic-panel halftone-corners ${styles.card}`}>
        <div className={styles.duel} aria-hidden="true">
          <RigPortrait
            kind={heroRigKind(heroId)}
            action={won ? 'strike' : 'ko'}
            tier={3}
            className={styles.fighter}
          />
          <span className={styles.versus}>VS</span>
          <RigPortrait
            kind={villainRigKind(villainId)}
            action={won ? 'ko' : 'strike'}
            tier={3}
            facing={-1}
            className={styles.fighter}
          />
        </div>
        <p className="comic-caption">
          {heroName} · {difficultyId}
        </p>
        <h1
          id="rt-result-heading"
          className={`${styles.title} ${won ? styles.won : styles.lost}`}
          data-testid="rt-result-title"
        >
          {won ? 'Victory' : 'Defeated'}
        </h1>
        <p className={styles.sub}>
          {won ? `${villainName} has fallen.` : `${villainName} still holds the domain.`}
        </p>

        {won && (
          <dl className={styles.stats}>
            <div>
              <dt>Score</dt>
              <dd data-testid="rt-result-score">{score}</dd>
            </div>
            <div>
              <dt>Rank</dt>
              <dd data-testid="rt-result-rank">{rank}</dd>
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
        )}

        {reward !== null && (
          <div className={styles.reward}>
            <h2 className={styles.rewardTitle}>Reward</h2>
            <dl className={styles.stats}>
              <div>
                <dt>Coins</dt>
                <dd data-testid="rt-result-coins">+{reward.coins}</dd>
              </div>
              <div>
                <dt>Points</dt>
                <dd data-testid="rt-result-points">+{reward.points}</dd>
              </div>
            </dl>
            {reward.completedTasks.length > 0 && (
              <ul className={styles.tasks} data-testid="rt-result-tasks">
                {reward.completedTasks.map((task) => (
                  <li key={task.id}>
                    {task.name} — {task.reward_coins} coins, {task.reward_points} points
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <p className={styles.styleLine}>
          Defence {result.dodges} — {result.jumps} jumps, {result.crouches} crouches. Not part of
          the score.
        </p>

        <p className={styles.verdict} data-testid="rt-result-verdict">
          {verifying && 'Verifying the run on the server…'}
          {!verifying && verified && 'Verified by the server.'}
          {!verifying &&
            verification !== null &&
            !verified &&
            `Run recorded as ${verification.verification_status}. It is not ranked.`}
          {!verifying && verification === null && verificationError === null && 'Run recorded.'}
          {!verifying && verification === null && verificationError !== null && verificationError}
        </p>

        <div className={styles.actions}>
          <button type="button" className="comic-button" onClick={onWatchReplay}>
            Watch replay
          </button>
          <button type="button" className="comic-button" onClick={onRetry}>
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
