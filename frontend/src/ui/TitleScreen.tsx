/**
 * Title screen.
 *
 * The first thing a player sees: the game's name, a way in, and the one fact that matters
 * for a fan project — the trademark notice. The Iron Man rig hovers behind the title so
 * the slice shows a character immediately rather than a text card.
 */

import type { GameRules } from '../engine/rules';
import { drawRig, glowSprites } from '../game/vfx/vectorRigs';
import { useRafCanvas } from './useRafCanvas';
import styles from './TitleScreen.module.css';

export interface TitleScreenProps {
  readonly rules: GameRules;
  readonly onStart: () => void;
  readonly onLeaderboard: () => void;
  readonly profileName: string | null;
}

export function TitleScreen({ rules, onStart, onLeaderboard, profileName }: TitleScreenProps) {
  const { ref } = useRafCanvas((ctx, time) => {
    drawRig(
      ctx,
      'iron_man_mk85',
      { action: 'idle', progress: 0, time, tier: 3, flash: 0 },
      { x: 1010, y: 610, scale: 1.9, facing: -1 },
      glowSprites(),
    );
  });

  return (
    <section className={styles.screen} aria-labelledby="title-heading">
      <canvas ref={ref} className={styles.canvas} aria-hidden="true" />

      <div className={styles.copy}>
        <p className="comic-caption">{rules.game.title}</p>
        <h1 id="title-heading" className={styles.title}>
          Secret Wars
          <span className={styles.titleAccent}>Battleworld</span>
        </h1>
        <p className={styles.tagline}>
          Four heroes. Four Barons. One locked dome. Clear the domains and break the seal on
          Doomstadt.
        </p>

        <div className={styles.actions}>
          <button type="button" className="comic-button" onClick={onStart}>
            Enter Battleworld
          </button>
          <button type="button" className="comic-button comic-button--ghost" onClick={onLeaderboard}>
            Hall of Records
          </button>
        </div>

        <p className={styles.profile}>
          {profileName === null
            ? 'You will be asked for a callsign before your first run.'
            : `Signed in as ${profileName}`}
        </p>
      </div>

      <p className={styles.legal}>
        Marvel characters are property of Marvel. This project is an unofficial, non-commercial
        fan work.
      </p>
    </section>
  );
}
