/**
 * Purchase cards for one hero's contract attacks.
 *
 * Every price, maximum and damage preview comes from the contract and the progression
 * record. The cards only offer the purchase; the engine (offline) or server (online)
 * accepts or refuses it and returns the authoritative profile.
 */

import type { AbilitySlot, GameRules } from '../engine/rules';
import type { Progression } from '../engine/progression';
import {
  attackLevel,
  attackLevelCost,
  canBuyAttackLevel,
  heroProgress,
} from '../engine/progression';
import styles from './AttackUpgradeCards.module.css';

const SLOTS: readonly AbilitySlot[] = ['basic', 'skill', 'ult'];

function levelPower(ability: GameRules['heroes'][number]['kit']['basic'], level: number): number {
  return Math.floor(
    (ability.power_pct * (100 + (level - 1) * ability.level_power_bonus_pct)) / 100,
  );
}

export interface AttackUpgradeCardsProps {
  readonly rules: GameRules;
  readonly progression: Progression;
  readonly heroId: string;
  readonly onBuy: (heroId: string, slot: AbilitySlot) => void;
}

export function AttackUpgradeCards({
  rules,
  progression,
  heroId,
  onBuy,
}: AttackUpgradeCardsProps) {
  const hero = rules.heroes.find((entry) => entry.id === heroId);
  const record = heroProgress(progression, heroId);
  if (hero === undefined || record === undefined) {
    return null;
  }

  return (
    <ul className={styles.cards} data-testid={`attack-upgrades-${heroId}`}>
      {SLOTS.map((slot) => {
        const ability = hero.kit[slot];
        const level = attackLevel(progression, heroId, slot);
        const cost = attackLevelCost(rules, progression, heroId, slot);
        const nextPower = levelPower(ability, level + 1);
        return (
          <li key={slot} className={styles.card} data-testid={`attack-card-${slot}`}>
            <span className={styles.slot}>{slot}</span>
            <strong className={styles.name}>{ability.name}</strong>
            <span className={styles.meta} data-testid={`attack-level-${slot}`}>
              Level {level} / {ability.max_level}
            </span>
            <span className={styles.meta} data-testid={`attack-damage-${slot}`}>
              Power {levelPower(ability, level)}%
              {cost === null ? '' : ` → ${String(nextPower)}%`}
            </span>
            <span className={styles.meta}>
              {ability.charges} charge{ability.charges === 1 ? '' : 's'} · reload{' '}
              {String(ability.reload_ticks)} ticks
            </span>
            <button
              type="button"
              className="comic-button"
              disabled={!canBuyAttackLevel(rules, progression, heroId, slot)}
              onClick={() => {
                onBuy(heroId, slot);
              }}
              data-testid={`buy-attack-${slot}`}
            >
              {cost === null ? 'Max level' : `Upgrade · ${String(cost)} coins`}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
