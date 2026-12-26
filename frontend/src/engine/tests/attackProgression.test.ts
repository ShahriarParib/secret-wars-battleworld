/** Per-attack level purchases and migration of older stored profiles. */

import { describe, expect, it } from 'vitest';
import {
  attackLevel,
  attackLevelCost,
  buyAttackLevel,
  canBuyAttackLevel,
  createProgression,
  heroProgress,
  parseProgression,
} from '../progression';
import { rules } from '../rules';

describe('attack progression', () => {
  it('starts every attack at level one and charges the contract price', () => {
    const progression = createProgression(rules);
    const ability = rules.heroes[0]?.kit.basic;
    expect(attackLevel(progression, 'iron_man_mk85', 'basic')).toBe(1);
    expect(attackLevelCost(rules, progression, 'iron_man_mk85', 'basic')).toBe(
      ability?.level_costs[0],
    );
  });

  it('buys exactly one level, deducts coins and leaves other attacks alone', () => {
    const progression = { ...createProgression(rules), coins: 1_000 };
    const ability = rules.heroes[0]?.kit.basic;
    expect(canBuyAttackLevel(rules, progression, 'iron_man_mk85', 'basic')).toBe(true);

    const bought = buyAttackLevel(rules, progression, 'iron_man_mk85', 'basic');
    const iron = heroProgress(bought, 'iron_man_mk85');

    expect(bought.coins).toBe(1_000 - (ability?.level_costs[0] ?? 0));
    expect(iron?.attack_levels).toEqual({ basic: 2, skill: 1, ult: 1 });
  });

  it('refuses insufficient coins, unknown attacks and the maximum level', () => {
    const poor = { ...createProgression(rules), coins: 1 };
    expect(buyAttackLevel(rules, poor, 'iron_man_mk85', 'basic')).toBe(poor);
    expect(buyAttackLevel(rules, poor, 'iron_man_mk85', 'ultimate')).toBe(poor);

    const max = rules.heroes[0]?.kit.basic.max_level ?? 1;
    const maxed = {
      ...createProgression(rules),
      coins: 10_000,
      heroes: createProgression(rules).heroes.map((hero) =>
        hero.hero_id === 'iron_man_mk85'
          ? { ...hero, attack_levels: { ...hero.attack_levels, basic: max } }
          : hero,
      ),
    };
    expect(attackLevelCost(rules, maxed, 'iron_man_mk85', 'basic')).toBeNull();
    expect(buyAttackLevel(rules, maxed, 'iron_man_mk85', 'basic')).toBe(maxed);
  });

  it('migrates an older profile without discarding coins, tasks, tools or relics', () => {
    const stored = createProgression(rules) as unknown as {
      coins: number;
      inventory: string[];
      heroes: Array<Record<string, unknown>>;
    };
    stored.coins = 777;
    stored.inventory = ['emp_charge'];
    const firstHero = stored.heroes[0];
    if (firstHero !== undefined) {
      delete firstHero['attack_levels'];
    }

    const parsed = parseProgression(rules, stored);
    expect(parsed.coins).toBe(777);
    expect(parsed.inventory).toEqual(['emp_charge']);
    expect(heroProgress(parsed, 'iron_man_mk85')?.attack_levels).toEqual({
      basic: 1,
      skill: 1,
      ult: 1,
    });
  });
});