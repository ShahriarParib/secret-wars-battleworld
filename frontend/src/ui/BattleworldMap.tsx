/**
 * Battleworld map: the campaign's nodes.
 *
 * Every hero trial the contract ships is playable, and so is every Baron domain. The
 * Doomstadt dome is the one gated node: it opens only when the engine's own
 * `isDoomstadtUnlocked` says every Baron has fallen, so the map can never disagree with
 * what a fight will allow.
 */

import type { GameRules } from '../engine/rules';
import { missingBarons } from '../engine/rules';
import { doomstadtLockMessage } from '../engine/stateMachine';
import { villainRigKind } from '../game/rtStage';
import { RigPortrait } from './RigPortrait';
import styles from './BattleworldMap.module.css';

export interface BattleworldMapProps {
  readonly rules: GameRules;
  readonly defeatedBaronIds: readonly string[];
  /** Whether the server explicitly opened every domain for a development showcase. */
  readonly doomstadtUnlocked?: boolean;
  readonly onDomain: (villainId: string) => void;
  readonly onLeaderboard: () => void;
  readonly onStore: () => void;
  readonly onBack: () => void;
  readonly notice: string | null;
}

export function BattleworldMap({
  rules,
  defeatedBaronIds,
  doomstadtUnlocked,
  onDomain,
  onLeaderboard,
  onStore,
  onBack,
  notice,
}: BattleworldMapProps) {
  const barons = rules.villains.filter((villain) => villain.baron);
  const doom = rules.villains.find((villain) => !villain.baron);
  const missing = missingBarons(rules, defeatedBaronIds);
  const unlocked = doomstadtUnlocked || missing.length === 0;

  return (
    <section className={styles.screen} aria-labelledby="map-heading">
      <header className={styles.head}>
        <p className="comic-caption">Battleworld</p>
        <h1 id="map-heading" className={styles.title}>
          The domains await
        </h1>
        <p className={styles.lede}>
          Take the fight to the Barons. Hero task games live on each hero card. The dome opens
          when every Baron has fallen.
        </p>
      </header>

      <nav className={styles.foot} aria-label="Battleworld actions">
        <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
          Back
        </button>
        <button type="button" className="comic-button comic-button--ghost" onClick={onLeaderboard}>
          Hall of Records
        </button>
        <button
          type="button"
          className="comic-button comic-button--ghost"
          onClick={onStore}
          data-testid="map-store"
        >
          Store &amp; upgrades
        </button>
      </nav>

      {notice !== null && (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      )}

      <div className={styles.grid}>
        {barons.map((baron) => {
          const defeated = defeatedBaronIds.includes(baron.id);
          return (
            <article key={baron.id} className={`comic-panel ${styles.node}`}>
              <RigPortrait kind={villainRigKind(baron.id)} tier={3} facing={-1} className={styles.portrait} />
              <p className="comic-caption">{defeated ? 'Cleared' : 'Domain'}</p>
              <h2 className={styles.nodeTitle}>{baron.name}</h2>
              <p className={styles.nodeBody}>
                {defeated
                  ? 'This domain is cleared. Run it again for a better score.'
                  : 'A Baron of Battleworld. Break the armor, stagger it, finish it.'}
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
                onClick={() => {
                  onDomain(baron.id);
                }}
              >
                {defeated ? 'Run again' : 'Assault'}
              </button>
            </article>
          );
        })}

        {doom !== undefined && (
          <article className={`comic-panel ${styles.node} ${styles.doom}`}>
            <RigPortrait kind={villainRigKind(doom.id)} tier={3} facing={-1} className={styles.portrait} />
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
            <button
              type="button"
              className="comic-button comic-button--danger"
              disabled={!unlocked}
              onClick={() => {
                onDomain(doom.id);
              }}
            >
              {unlocked ? 'Storm Doomstadt' : 'Sealed'}
            </button>
          </article>
        )}
      </div>

    </section>
  );
}
