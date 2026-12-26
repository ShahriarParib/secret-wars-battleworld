/**
 * The store: where coins become fighting power.
 *
 * Two shelves, both priced by the contract and applied by `engine/progression`: consumable
 * tools the player keeps in an inventory and carries into a fight, and permanent upgrades
 * that belong to one hero. The screen never decides a price or an effect — it offers the
 * purchase and lets the engine (offline) or the server (online) accept or refuse it.
 *
 * The upgrade shelf is per hero, because an upgrade belongs to the hero that owns it. The
 * hero tabs at the top pick which hero the shelf is showing.
 */

import type { AbilitySlot, GameRules } from '../engine/rules';
import type { Progression } from '../engine/progression';
import {
  canBuyTool,
  canBuyUpgrade,
  heroProgress,
  storeItem,
} from '../engine/progression';
import styles from './StoreScreen.module.css';
import { AttackUpgradeCards } from './AttackUpgradeCards';

export interface StoreScreenProps {
  readonly rules: GameRules;
  readonly progression: Progression;
  /** The hero the upgrade shelf is showing. */
  readonly heroId: string;
  readonly onChooseHero: (heroId: string) => void;
  readonly onBuyTool: (toolId: string) => void;
  readonly onBuyUpgrade: (heroId: string, upgradeId: string) => void;
  readonly onBuyAttackLevel: (heroId: string, slot: AbilitySlot) => void;
  readonly onBack: () => void;
  readonly notice?: string | null;
}

export function StoreScreen({
  rules,
  progression,
  heroId,
  onChooseHero,
  onBuyTool,
  onBuyUpgrade,
  onBuyAttackLevel,
  onBack,
  notice,
}: StoreScreenProps) {
  const store = rules.progression.store;
  const hero = rules.heroes.find((entry) => entry.id === heroId);
  const record = heroProgress(progression, heroId);
  const owned = record?.upgrades ?? [];

  return (
    <section className={styles.screen} aria-labelledby="store-heading">
      <header className={styles.head}>
        <p className="comic-caption">Armory</p>
        <h1 id="store-heading" className={styles.title}>
          Store &amp; upgrades
        </h1>
        <p className={styles.coins} data-testid="store-coins">
          {progression.coins} coins
        </p>
        {notice !== null && notice !== undefined && (
          <p className={styles.notice} role="status" data-testid="store-notice">
            {notice}
          </p>
        )}
        <button
          type="button"
          className="comic-button comic-button--ghost"
          onClick={onBack}
          data-testid="store-back"
        >
          Back
        </button>
      </header>

      <div className={styles.tabs} role="group" aria-label="Hero to shop for">
        {rules.heroes.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className={styles.tab}
            aria-pressed={entry.id === heroId}
            onClick={() => {
              onChooseHero(entry.id);
            }}
            data-testid={`store-hero-${entry.id}`}
          >
            {entry.name}
          </button>
        ))}
      </div>

      <article className={`comic-panel ${styles.card}`}>
        <h2 className={styles.cardTitle}>Attack upgrades</h2>
        <p className={styles.statLine}>
          Coins earned from {hero?.name ?? 'this hero'}&apos;s task games raise one attack level.
        </p>
        <AttackUpgradeCards
          rules={rules}
          progression={progression}
          heroId={heroId}
          onBuy={onBuyAttackLevel}
        />
      </article>

      <div className={styles.columns}>
        <article className={`comic-panel ${styles.card}`}>
          <h2 className={styles.cardTitle}>Tools</h2>
          <p className={styles.statLine}>
            A tool is spent inside a fight. A hero carries the first {store.tools_per_fight} of
            your inventory in.
          </p>
          <p className={styles.statLine} data-testid="store-inventory">
            Inventory:{' '}
            {progression.inventory.length === 0
              ? 'empty'
              : progression.inventory.map((id) => storeItem(rules, id)?.name ?? id).join(', ')}
          </p>
          <ul className={styles.items}>
            {store.tools.map((tool) => (
              <li key={tool.id} className={styles.item}>
                <span className={styles.kitName}>{tool.name}</span>
                <span className={styles.kitMeta}>{tool.description}</span>
                <button
                  type="button"
                  className="comic-button"
                  disabled={!canBuyTool(rules, progression, tool.id)}
                  onClick={() => {
                    onBuyTool(tool.id);
                  }}
                  data-testid={`buy-tool-${tool.id}`}
                >
                  Buy · {tool.price} coins
                </button>
              </li>
            ))}
          </ul>
        </article>

        <article className={`comic-panel ${styles.card}`}>
          <h2 className={styles.cardTitle}>Upgrades</h2>
          <p className={styles.statLine} data-testid="store-upgrade-hero">
            Upgrades for {hero?.name ?? 'this hero'} — permanent, bought once.
          </p>
          <ul className={styles.items}>
            {store.upgrades.map((upgrade) => {
              const has = owned.includes(upgrade.id);
              return (
                <li key={upgrade.id} className={styles.item}>
                  <span className={styles.kitName}>{upgrade.name}</span>
                  <span className={styles.kitMeta}>{upgrade.description}</span>
                  <button
                    type="button"
                    className="comic-button"
                    disabled={has || !canBuyUpgrade(rules, progression, heroId, upgrade.id)}
                    onClick={() => {
                      onBuyUpgrade(heroId, upgrade.id);
                    }}
                    data-testid={`buy-upgrade-${upgrade.id}`}
                  >
                    {has ? 'Owned' : `Buy · ${upgrade.price} coins`}
                  </button>
                </li>
              );
            })}
          </ul>
        </article>
      </div>
    </section>
  );
}
