/**
 * Hero selection: exactly one hero goes into the domain.
 *
 * The screen lists every contract hero with the progress the profile remembers — level,
 * points, and how many of that hero's tasks are done — so the choice is made on what the
 * player has built, not on a name alone. Nothing here decides a number: the level, the
 * tier and the task counts all come from `engine/progression`.
 */

import type { GameRules } from '../engine/rules';
import type { Progression } from '../engine/progression';
import { heroRigKind } from '../game/vfx/vectorRigs';
import {
  heroProgress,
  roundTasks,
  taskClaimed,
  taskRoundFor,
  tierForLevel,
} from '../engine/progression';
import styles from './HeroSelect.module.css';
import { RigPortrait } from './RigPortrait';

export interface HeroSelectProps {
  readonly rules: GameRules;
  readonly progression: Progression;
  readonly villainName: string;
  readonly onChoose: (heroId: string) => void;
  readonly onBack: () => void;
}

export function HeroSelect({ rules, progression, villainName, onChoose, onBack }: HeroSelectProps) {
  return (
    <section className={styles.screen} aria-labelledby="hero-select-heading">
      <header className={styles.head}>
        <p className="comic-caption">{villainName}</p>
        <h1 id="hero-select-heading" className={styles.title}>
          Choose your hero
        </h1>
        <p className={styles.lede}>
          One hero enters the domain. You fight alone, in real time, with the kit the contract
          gives that hero.
        </p>
        <p className={styles.coins} data-testid="hero-select-coins">
          {progression.coins} coins
        </p>
      </header>

      <ul className={styles.cards}>
        {rules.heroes.map((hero) => {
          const record = heroProgress(progression, hero.id);
          const level = record?.level ?? 1;
          const round = taskRoundFor(rules, progression, hero.id);
          const tasks = roundTasks(rules, round);
          const done = tasks.filter((task) => taskClaimed(round, task)).length;
          return (
            <li key={hero.id}>
              <button
                type="button"
                className={styles.card}
                data-testid={`hero-${hero.id}`}
                onClick={() => {
                  onChoose(hero.id);
                }}
              >
                <span className={styles.portraitFrame}>
                  <RigPortrait kind={heroRigKind(hero.id)} tier={tierForLevel(level)} />
                </span>
                <span className={styles.cardName}>{hero.name}</span>
                <span className={styles.cardTitle}>{hero.title}</span>
                <span className={styles.cardMeta}>
                  Level {level} · Tier {tierForLevel(level)} · {record?.points ?? 0} pts
                </span>
                <span className={styles.cardMeta}>
                  Task round {round.round} · {done} / {tasks.length} cleared
                </span>
                <span className={styles.cardTags}>{hero.tags.join(' · ')}</span>
              </button>
            </li>
          );
        })}
      </ul>

      <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
        Back
      </button>
    </section>
  );
}
