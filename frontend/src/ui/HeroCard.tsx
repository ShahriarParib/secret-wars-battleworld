/**
 * The hero card: everything a player has built with one hero, and the way into the fight.
 *
 * It shows the level and the tier that level buys, the points the hero has earned, that
 * hero's tasks with their progress, and the coin upgrade that takes the hero up a level.
 * Every number is read from `engine/progression`, which reads the contract; the card only
 * offers the purchase and lets the engine accept or refuse it.
 *
 * The threat level is chosen here too, because it scales the score and not the enemy, and
 * the fight that follows needs it.
 */

import type { AbilitySlot, EntrySide, GameRules } from '../engine/rules';
import { ENTRY_SIDES } from '../engine/rules';
import type { Progression } from '../engine/progression';
import {
  canLevelUp,
  heroProgress,
  levelUpCost,
  roundTasks,
  taskClaimed,
  taskRoundFor,
  tierForLevel,
  toolsForFight,
} from '../engine/progression';
import styles from './HeroCard.module.css';
import { heroRigKind } from '../game/vfx/vectorRigs';
import { RigPortrait } from './RigPortrait';
import { AttackUpgradeCards } from './AttackUpgradeCards';

export interface HeroCardProps {
  readonly rules: GameRules;
  readonly progression: Progression;
  readonly heroId: string;
  readonly villainName: string;
  readonly difficultyId: string;
  /** Which side of the villain the hero enters from. */
  readonly side: EntrySide;
  readonly onSide: (side: EntrySide) => void;
  readonly onDifficulty: (difficultyId: string) => void;
  readonly onLevelUp: (heroId: string) => void;
  readonly onBuyAttackLevel: (heroId: string, slot: AbilitySlot) => void;
  readonly onStore: () => void;
  /** Open one task's dedicated mini-game. */
  readonly onTask: (taskId: string) => void;
  readonly onFight: () => void;
  readonly onBack: () => void;
  /** The latest task-game result or refusal, shown where the task was opened. */
  readonly notice: string | null;
}

export function HeroCard({
  rules,
  progression,
  heroId,
  villainName,
  difficultyId,
  side,
  onSide,
  onDifficulty,
  onLevelUp,
  onBuyAttackLevel,
  onStore,
  onTask,
  onFight,
  onBack,
  notice,
}: HeroCardProps) {
  const hero = rules.heroes.find((entry) => entry.id === heroId);
  const record = heroProgress(progression, heroId);
  if (hero === undefined || record === undefined) {
    return (
      <section className={styles.screen}>
        <p role="alert">That hero is not in the roster.</p>
        <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
          Back
        </button>
      </section>
    );
  }

  const tier = tierForLevel(record.level);
  const stats = hero.tiers.find((entry) => entry.tier === tier) ?? hero.tiers[0];
  const cost = levelUpCost(rules, record.level);
  const affordable = canLevelUp(rules, progression, heroId);
  const round = taskRoundFor(rules, progression, heroId);
  const tasks = roundTasks(rules, round);
  const loadout = toolsForFight(rules, progression);

  return (
    <section className={styles.screen} aria-labelledby="hero-card-heading">
      <header className={styles.head}>
        <p className="comic-caption">
          {hero.title} · versus {villainName}
        </p>
        <h1 id="hero-card-heading" className={styles.title} data-testid="hero-card-name">
          {hero.name}
        </h1>
        <p className={styles.coins} data-testid="hero-card-coins">
          {progression.coins} coins
        </p>
      </header>

      {notice !== null && (
        <p className={styles.notice} role="status" data-testid="hero-card-notice">
          {notice}
        </p>
      )}

      <div className={`comic-panel ${styles.showcase}`}>
        <RigPortrait kind={heroRigKind(hero.id)} tier={tier} className={styles.portrait} />
        <div className={styles.showcaseCopy}>
          <p className="comic-caption">Combat ready</p>
          <h2 className={styles.cardTitle}>{hero.title}</h2>
          <p className={styles.statLine}>{hero.tags.join(' · ')}</p>
          <p className={styles.statLine}>
            {stats === undefined
              ? 'Kit calibrated for the domain.'
              : `HP ${stats.hp} · ATK ${stats.atk} · DEF ${stats.def} · SPD ${stats.spd} · CRIT ${stats.crit}%`}
          </p>
        </div>
      </div>

      <div className={styles.columns}>
        <article className={`comic-panel ${styles.card}`}>
          <h2 className={styles.cardTitle}>Level</h2>
          <dl className={styles.stats}>
            <div>
              <dt>Level</dt>
              <dd data-testid="hero-card-level">{record.level}</dd>
            </div>
            <div>
              <dt>Tier</dt>
              <dd data-testid="hero-card-tier">{tier}</dd>
            </div>
            <div>
              <dt>Points</dt>
              <dd data-testid="hero-card-points">{record.points}</dd>
            </div>
            <div>
              <dt>Wins</dt>
              <dd>{record.wins}</dd>
            </div>
          </dl>
          {stats !== undefined && (
            <p className={styles.statLine}>
              HP {stats.hp} · ATK {stats.atk} · DEF {stats.def} · SPD {stats.spd} · CRIT{' '}
              {stats.crit}%
            </p>
          )}
          <button
            type="button"
            className="comic-button"
            disabled={!affordable}
            onClick={() => {
              onLevelUp(heroId);
            }}
            data-testid="hero-card-level-up"
          >
            {cost === null ? 'Max level' : `Level up · ${String(cost)} coins`}
          </button>
        </article>

        <article className={`comic-panel ${styles.card}`}>
          <h2 className={styles.cardTitle}>Attack levels</h2>
          <p className={styles.statLine}>Task coins raise one attack at a time.</p>
          <AttackUpgradeCards
            rules={rules}
            progression={progression}
            heroId={heroId}
            onBuy={onBuyAttackLevel}
          />
        </article>

        <article className={`comic-panel ${styles.card}`}>
          <h2 className={styles.cardTitle}>Kit</h2>
          <ul className={styles.kit}>
            {(['basic', 'skill', 'ult'] as const).map((slot) => {
              const ability = hero.kit[slot];
              return (
                <li key={slot}>
                  <span className={styles.kitName}>{ability.name}</span>
                  <span className={styles.kitMeta}>
                    {ability.power_pct}% · {ability.break_pips} pip
                    {ability.break_pips === 1 ? '' : 's'}
                    {ability.cooldown_turns > 0 ? ` · ${String(ability.cooldown_turns)} turn CD` : ''}
                    {ability.energy_cost > 0 ? ` · ${String(ability.energy_cost)} energy` : ''}
                    {ability.energy_gain > 0 ? ` · +${String(ability.energy_gain)} energy` : ''}
                  </span>
                </li>
              );
            })}
          </ul>
        </article>

        <article className={`comic-panel ${styles.card}`}>
          <h2 className={styles.cardTitle}>Task round {round.round}</h2>
          <p className={styles.statLine}>
            Clear all {tasks.length} to earn{' '}
            {rules.progression.task_rounds.round_clear_bonus_coins} coins and{' '}
            {rules.progression.task_rounds.round_clear_bonus_points} points. The next round
            deals new tasks.
          </p>
          {tasks.length === 0 ? (
            <p className={styles.statLine}>No tasks for this hero yet.</p>
          ) : (
            <ul className={styles.tasks} data-testid="hero-card-tasks">
              {tasks.map((task) => {
                const claimed = taskClaimed(round, task);
                return (
                  <li key={task.id} className={claimed ? styles.taskDone : styles.task}>
                    <span className={styles.kitName}>{task.name}</span>
                    <span className={styles.kitMeta}>{task.description}</span>
                    <span className={styles.kitMeta} data-testid={`task-progress-${task.id}`}>
                      {claimed ? 'Complete' : `${String(task.reward_coins)} coins`}
                    </span>
                    {!claimed && (
                      <button
                        type="button"
                        className="comic-button"
                        onClick={() => {
                          onTask(task.id);
                        }}
                        data-testid={`task-play-${task.id}`}
                      >
                        Play task game
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <p className={styles.statLine} data-testid="hero-card-loadout">
            Carrying:{' '}
            {loadout.length === 0
              ? 'no tools'
              : loadout
                  .map((id) => rules.progression.store.tools.find((tool) => tool.id === id)?.name ?? id)
                  .join(', ')}
          </p>
          <button
            type="button"
            className="comic-button comic-button--ghost"
            onClick={onStore}
            data-testid="hero-card-store"
          >
            Store &amp; upgrades
          </button>
        </article>
      </div>

      <div className={styles.difficulty} role="group" aria-label="Entry side">
        {ENTRY_SIDES.map((entry) => (
          <button
            key={entry}
            type="button"
            className={styles.threat}
            aria-pressed={entry === side}
            onClick={() => {
              onSide(entry);
            }}
            data-testid={`side-${entry}`}
          >
            <span className={styles.kitName}>Enter {entry}</span>
            <span className={styles.kitMeta}>
              Strikes the villain’s {rules.combat.realtime.entry.entry_attack_part[entry]} on entry
            </span>
          </button>
        ))}
      </div>

      <div className={styles.difficulty} role="group" aria-label="Threat level">
        {rules.difficulty.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className={styles.threat}
            aria-pressed={entry.id === difficultyId}
            onClick={() => {
              onDifficulty(entry.id);
            }}
            data-testid={`difficulty-${entry.id}`}
          >
            <span className={styles.kitName}>{entry.id}</span>
            <span className={styles.kitMeta}>×{entry.multiplier.toFixed(2)} score</span>
          </button>
        ))}
      </div>

      <div className={styles.actions}>
        <button type="button" className="comic-button comic-button--ghost" onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          className="comic-button comic-button--danger"
          onClick={onFight}
          data-testid="hero-card-fight"
        >
          Enter the domain
        </button>
      </div>
    </section>
  );
}
