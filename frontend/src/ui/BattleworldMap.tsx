/**
 * Battleworld map: the campaign's nodes.
 *
 * Every hero trial the contract ships is playable. The Ultron-Prime domain is the fight
 * this slice ships; the other Barons and the Doomstadt dome show as locked panels, so the
 * shape of the campaign is visible without pretending they are playable. The Doomstadt
 * lock reads its message from the contract and the gate is evaluated by the engine's own
 * `isDoomstadtUnlocked`, so the map can never disagree with what a fight will allow.
 */

import type { GameRules } from '../engine/rules';
import { isDoomstadtUnlocked, missingBarons } from '../engine/rules';
import { doomstadtLockMessage } from '../engine/stateMachine';
import { playableTrialIds, trialModule } from '../game/trials';
import styles from './BattleworldMap.module.css';

export interface BattleworldMapProps {
  readonly rules: GameRules;
  readonly defeatedBaronIds: readonly string[];
  readonly onTrial: (trialId: string) => void;
  readonly onDomain: (villainId: string) => void;
  readonly onLeaderboard: () => void;
  readonly onBack: () => void;
  readonly notice: string | null;
}

export function BattleworldMap({
  rules,
  defeatedBaronIds,
  onTrial,
  onDomain,
  onLeaderboard,
  onBack,
  notice,
}: BattleworldMapProps) {
  const trials = rules.trials.filter((trial) => playableTrialIds(rules.trials).includes(trial.id));
  const barons = rules.villains.filter((villain) => villain.baron);
  const doom = rules.villains.find((villain) => !villain.baron);
  const unlocked = isDoomstadtUnlocked(rules, defeatedBaronIds);
  const missing = missingBarons(rules, defeatedBaronIds);
  // Only the Ultron-Prime domain ships a fight in this slice.
  const playableBaronId = barons.find((baron) => baron.id === 'ultron_prime')?.id;

  return (
    <section className={styles.screen} aria-labelledby="map-heading">
      <header className={styles.head}>
        <p className="comic-caption">Battleworld</p>
        <h1 id="map-heading" className={styles.title}>
          The domains await
        </h1>
        <p className={styles.lede}>
          Clear a trial to earn your stripes, then take the fight to Ultron-Prime. The dome opens
          when every Baron has fallen.
        </p>
      </header>

      {notice !== null && (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      )}

      <div className={styles.grid}>
        {trials.map((trial) => (
          <article key={trial.id} className={`comic-panel halftone-corners ${styles.node}`}>
            <p className="comic-caption">Trial</p>
            <h2 className={styles.nodeTitle}>{trial.name}</h2>
            <p className={styles.nodeBody}>{trialModule(trial.id)?.howToPlay ?? ''}</p>
            <dl className={styles.stats}>
              <div>
                <dt>Rank S</dt>
                <dd>{trial.rank_cutoffs.S}</dd>
              </div>
              <div>
                <dt>Rank A</dt>
                <dd>{trial.rank_cutoffs.A}</dd>
              </div>
              <div>
                <dt>Rank B</dt>
                <dd>{trial.rank_cutoffs.B}</dd>
              </div>
            </dl>
            <button
              type="button"
              className="comic-button"
              data-testid={`trial-${trial.id}`}
              onClick={() => {
                onTrial(trial.id);
              }}
            >
              Start trial
            </button>
          </article>
        ))}

        {barons.map((baron) => {
          const playable = baron.id === playableBaronId;
          const defeated = defeatedBaronIds.includes(baron.id);
          return (
            <article
              key={baron.id}
              className={`comic-panel ${styles.node} ${playable ? '' : styles.locked}`}
            >
              <p className="comic-caption">{defeated ? 'Cleared' : 'Domain'}</p>
              <h2 className={styles.nodeTitle}>{baron.name}</h2>
              <p className={styles.nodeBody}>
                {playable
                  ? 'A Baron of Battleworld. Break the armor, stagger it, finish it.'
                  : 'Sealed in this slice. The domain opens in a later build.'}
              </p>
              <dl className={styles.stats}>
                <div>
                  <dt>HP</dt>
                  <dd>{baron.hp}</dd>
                </div>
                <div>
                  <dt>Armor</dt>
                  <dd>{baron.break_pips}</dd>
                </div>
                <div>
                  <dt>Par</dt>
                  <dd>{baron.par_turns}</dd>
                </div>
              </dl>
              <button
                type="button"
                className="comic-button comic-button--danger"
                disabled={!playable}
                onClick={() => {
                  onDomain(baron.id);
                }}
              >
                {playable ? 'Assault' : 'Locked'}
              </button>
            </article>
          );
        })}

        {doom !== undefined && (
          <article className={`comic-panel ${styles.node} ${styles.doom}`}>
            <p className="comic-caption">{unlocked ? 'Dome open' : 'Dome sealed'}</p>
            <h2 className={styles.nodeTitle}>{doom.name}</h2>
            <p className={styles.nodeBody}>
              {unlocked ? 'Three phases. One collapsing sky.' : doomstadtLockMessage(rules)}
            </p>
            <dl className={styles.stats}>
              <div>
                <dt>Phases</dt>
                <dd>{doom.phases.length}</dd>
              </div>
              <div>
                <dt>HP</dt>
                <dd>{doom.hp}</dd>
              </div>
              <div>
                <dt>Barons left</dt>
                <dd>{missing.length}</dd>
              </div>
            </dl>
            <button type="button" className="comic-button comic-button--ghost" disabled>
              {unlocked ? 'Coming in the next slice' : 'Sealed'}
            </button>
          </article>
        )}
      </div>

      <footer className={styles.foot}>
        <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
          Back
        </button>
        <button type="button" className="comic-button comic-button--ghost" onClick={onLeaderboard}>
          Hall of Records
        </button>
      </footer>
    </section>
  );
}
