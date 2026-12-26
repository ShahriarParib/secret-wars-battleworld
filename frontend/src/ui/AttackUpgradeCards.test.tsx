/**
 * Attack upgrade card tests.
 *
 * The cards must expose the contract price, current and next power, affordability and
 * the maximum-level stop. They only offer a purchase; the callback remains the caller's
 * route to the offline engine or the server.
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { rules } from '../engine/rules';
import { buyAttackLevel, createProgression } from '../engine/progression';
import { AttackUpgradeCards } from './AttackUpgradeCards';

function renderCards(coins: number, maxBasic = false) {
  let progression = { ...createProgression(rules), coins };
  if (maxBasic) {
    const ability = rules.heroes.find((hero) => hero.id === 'iron_man_mk85')?.kit.basic;
    for (let level = 1; level < (ability?.max_level ?? 1); level += 1) {
      progression = buyAttackLevel(rules, progression, 'iron_man_mk85', 'basic');
    }
  }
  const onBuy = vi.fn();
  render(
    <AttackUpgradeCards
      rules={rules}
      progression={progression}
      heroId="iron_man_mk85"
      onBuy={onBuy}
    />,
  );
  return { onBuy };
}

describe('AttackUpgradeCards', () => {
  it('shows the current level, next damage and contract cost', () => {
    renderCards(100);

    expect(screen.getByTestId('attack-level-basic')).toHaveTextContent('Level 1 / 5');
    expect(screen.getByTestId('attack-damage-basic')).toHaveTextContent('Power 100% → 115%');
    expect(screen.getByTestId('buy-attack-basic')).toHaveTextContent('Upgrade · 100 coins');
    expect(screen.getByTestId('buy-attack-basic')).toBeEnabled();
  });

  it('offers exactly one hero attack to the purchase callback', () => {
    const { onBuy } = renderCards(100);
    fireEvent.click(screen.getByTestId('buy-attack-basic'));
    expect(onBuy).toHaveBeenCalledWith('iron_man_mk85', 'basic');
  });

  it('disables a purchase the profile cannot afford', () => {
    renderCards(99);
    expect(screen.getByTestId('buy-attack-basic')).toBeDisabled();
  });

  it('stops at the contract maximum', () => {
    renderCards(10_000, true);
    expect(screen.getByTestId('attack-level-basic')).toHaveTextContent('Level 5 / 5');
    expect(screen.getByTestId('attack-damage-basic')).toHaveTextContent('Power 160%');
    expect(screen.getByTestId('buy-attack-basic')).toHaveTextContent('Max level');
    expect(screen.getByTestId('buy-attack-basic')).toBeDisabled();
  });
});
