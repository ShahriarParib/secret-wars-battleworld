/**
 * Store screen tests.
 *
 * The hero selector controls every hero-specific shelf, so choosing a hero must change both
 * the attack cards above and the permanent upgrades below.
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createProgression } from '../engine/progression';
import { rules } from '../engine/rules';
import { StoreScreen } from './StoreScreen';

function renderStore() {
  const onChooseHero = vi.fn();
  const onBack = vi.fn();
  render(
    <StoreScreen
      rules={rules}
      progression={createProgression(rules)}
      heroId="iron_man_mk85"
      onChooseHero={onChooseHero}
      onBuyTool={vi.fn()}
      onBuyUpgrade={vi.fn()}
      onBuyAttackLevel={vi.fn()}
      onBack={onBack}
    />,
  );
  return { onChooseHero, onBack };
}

describe('StoreScreen', () => {
  it('puts the hero selector above the attack upgrades', () => {
    renderStore();

    const selector = screen.getByRole('group', { name: 'Hero to shop for' });
    const attackUpgrades = screen.getByRole('heading', { name: 'Attack upgrades' });

    expect(selector.compareDocumentPosition(attackUpgrades) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('keeps the way back visible above the store contents', () => {
    renderStore();

    const back = screen.getByTestId('store-back');
    const attackUpgrades = screen.getByRole('heading', { name: 'Attack upgrades' });

    expect(back).toHaveTextContent('Back');
    expect(back.compareDocumentPosition(attackUpgrades) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('asks the caller to show another hero', () => {
    const { onChooseHero } = renderStore();

    fireEvent.click(screen.getByTestId('store-hero-thor_stormbreaker'));

    expect(onChooseHero).toHaveBeenCalledWith('thor_stormbreaker');
  });

  it('shows the selected hero in both hero-specific shelves', () => {
    const { rerender } = render(
      <StoreScreen
        rules={rules}
        progression={createProgression(rules)}
        heroId="thor_stormbreaker"
        onChooseHero={vi.fn()}
        onBuyTool={vi.fn()}
        onBuyUpgrade={vi.fn()}
        onBuyAttackLevel={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    expect(screen.getByTestId('attack-upgrades-thor_stormbreaker')).toBeInTheDocument();
    expect(screen.getByTestId('store-upgrade-hero')).toHaveTextContent('Upgrades for Thor');

    rerender(
      <StoreScreen
        rules={rules}
        progression={createProgression(rules)}
        heroId="captain_america"
        onChooseHero={vi.fn()}
        onBuyTool={vi.fn()}
        onBuyUpgrade={vi.fn()}
        onBuyAttackLevel={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    expect(screen.getByTestId('attack-upgrades-captain_america')).toBeInTheDocument();
    expect(screen.getByTestId('store-upgrade-hero')).toHaveTextContent(
      'Upgrades for Captain America',
    );
  });
});
