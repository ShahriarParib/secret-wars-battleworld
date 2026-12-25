/**
 * The application shell: one screen at a time, chosen by the game's state machine.
 *
 * The machine owns the flow, so a screen can only be reached through a legal transition,
 * and this component only decides what each state renders. Two things live here because
 * they outlive a single screen: the API client and the sound engine.
 *
 * A run is server-seeded whenever the player has an online profile. With no backend the
 * game still plays, from a local seed, and every result it produces is labelled unverified
 * — the client never claims a score the server has not recomputed.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from './api/client';
import type { FinishMatchResponse, Profile } from './api/client';
import { soundEngine } from './audio/soundEngine';
import { HealthPanel } from './components/HealthPanel';
import { ENGINE_VERSION } from './engine/replayRecorder';
import { findVillain, rules } from './engine/rules';
import type { GameRules, Hero } from './engine/rules';
import {
  createGameMachine,
  recordBaronDefeat,
  transition,
  tryTransition,
} from './engine/stateMachine';
import type { GameEvent, GameMachine } from './engine/stateMachine';
import type { LiveResult } from './game/liveCombat';
import { BattleworldMap } from './ui/BattleworldMap';
import { CombatScreen } from './ui/CombatScreen';
import { DifficultySelect } from './ui/DifficultySelect';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { LeaderboardPanel } from './ui/LeaderboardPanel';
import { ResultScreen } from './ui/ResultScreen';
import { TitleScreen } from './ui/TitleScreen';
import { TrialScreen } from './ui/TrialScreen';

/** What a fight needs before it can start. */
interface MatchSetup {
  readonly seed: number;
  readonly matchId?: string;
  readonly sessionToken?: string;
}

/** The party this slice ships: every contract hero, up to the contract's party limit. */
function partyHeroes(gameRules: GameRules): readonly Hero[] {
  const heroes = gameRules.heroes.slice(0, gameRules.game.max_heroes_per_run);
  if (heroes.length === 0) {
    throw new Error('contract has no heroes');
  }
  return heroes;
}

/** The highest tier the contract defines for a hero. */
function topTier(hero: Hero): number {
  return hero.tiers.reduce((best, entry) => Math.max(best, entry.tier), 0);
}

/** A local seed for an offline run. Presentation-side only: the engine takes it as input. */
function localSeed(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buffer = new Uint32Array(1);
    crypto.getRandomValues(buffer);
    return buffer[0] ?? 1;
  }
  return (Date.now() >>> 0) || 1;
}

export function App() {
  const client = useMemo(() => apiClient(), []);
  const sound = useMemo(() => soundEngine(), []);
  const heroes = useMemo(() => partyHeroes(rules), []);
  const heroIds = useMemo(() => heroes.map((entry) => entry.id), [heroes]);
  const heroTier = useMemo(() => {
    const first = heroes[0];
    if (first === undefined) {
      throw new Error('contract has no heroes');
    }
    return topTier(first);
  }, [heroes]);
  const defaultDifficulty = rules.difficulty[0]?.id ?? 'STANDARD';
  const defaultVillainId = rules.villains.find((villain) => villain.baron)?.id ?? '';

  const [machine, setMachine] = useState<GameMachine>(() => createGameMachine(rules));
  const machineRef = useRef(machine);
  machineRef.current = machine;

  const [profile, setProfile] = useState<Profile | null>(() => client.profile());
  const [difficultyId, setDifficultyId] = useState(defaultDifficulty);
  const difficultyRef = useRef(difficultyId);
  difficultyRef.current = difficultyId;

  const [match, setMatch] = useState<MatchSetup | null>(null);
  const matchRef = useRef(match);
  matchRef.current = match;

  const [introError, setIntroError] = useState<string | null>(null);
  const [result, setResult] = useState<LiveResult | null>(null);
  const [verification, setVerification] = useState<FinishMatchResponse | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [boardFromMap, setBoardFromMap] = useState(false);
  const [muted, setMuted] = useState(() => sound.muted);

  /** Apply an event, refusing an illegal one and reporting why. */
  const send = useCallback((event: GameEvent): boolean => {
    const current = machineRef.current;
    const check = tryTransition(current, event);
    if (!check.ok) {
      setNotice(check.reason);
      return false;
    }
    const next = transition(current, event);
    machineRef.current = next;
    setMachine(next);
    return true;
  }, []);

  // Browsers only allow audio to start from a user gesture.
  useEffect(() => {
    const unlock = (): void => {
      sound.unlock();
    };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, [sound]);

  const openMatch = useCallback(
    async (villainId: string): Promise<MatchSetup> => {
      const current = client.profile();
      if (current !== null && current.online) {
        const started = await client.startMatch({
          villain_id: villainId,
          difficulty_id: difficultyRef.current,
          heroes: heroIds.map((heroId) => ({ hero_id: heroId, tier: heroTier })),
        });
        if (started.ok) {
          return {
            seed: started.value.seed,
            matchId: started.value.match_id,
            sessionToken: started.value.session_token,
          };
        }
        setIntroError(`No verified match — ${started.error}`);
      }
      return { seed: localSeed() };
    },
    [client, heroIds, heroTier],
  );

  // BATTLE_INTRO is where a match is opened: the server issues the seed, or a local one is
  // used when there is no server to ask.
  useEffect(() => {
    if (machine.state !== 'BATTLE_INTRO') {
      return;
    }
    const villainId = machine.context.selected_villain_id;
    if (villainId === null) {
      return;
    }
    let cancelled = false;
    const begin = async (): Promise<void> => {
      const setup = await openMatch(villainId);
      if (cancelled) {
        return;
      }
      setMatch(setup);
      send({ type: 'INTRO_DONE' });
    };
    void begin();
    return () => {
      cancelled = true;
    };
  }, [machine.state, machine.context.selected_villain_id, openMatch, send]);

  const beginDomain = useCallback(
    (villainId: string) => {
      setResult(null);
      setVerification(null);
      setVerificationError(null);
      setVerifying(false);
      setIntroError(null);
      setMatch(null);
      setNotice(null);
      if (machineRef.current.state === 'RESULT') {
        send({ type: 'BACK' });
      }
      send({ type: 'BATTLE_SELECTED', villain_id: villainId });
    },
    [send],
  );

  const handleFinished = useCallback(
    (finished: LiveResult) => {
      setResult(finished);
      send({ type: 'FIGHT_ENDED' });

      const setup = matchRef.current;
      const villainId = machineRef.current.context.selected_villain_id;
      if (finished.status !== 'won') {
        // A lost fight produces no score, so there is nothing to submit or to record.
        return;
      }

      if (setup?.matchId !== undefined && setup.sessionToken !== undefined) {
        setVerifying(true);
        void client
          .finishMatch(setup.matchId, {
            session_token: setup.sessionToken,
            replay: finished.replay,
            engine_version: ENGINE_VERSION,
            claimed_score: finished.score,
            claimed_rank: finished.rank,
            claimed_turns: finished.turns,
            claimed_duration_ms: finished.durationMs,
          })
          .then((response) => {
            setVerifying(false);
            if (!response.ok) {
              setVerificationError(response.error);
              return;
            }
            setVerification(response.value);
            if (response.value.verification_status === 'verified' && villainId !== null) {
              const defeated = recordBaronDefeat(machineRef.current, villainId);
              machineRef.current = defeated;
              setMachine(defeated);
            }
          });
        return;
      }

      // No server: keep the run on the local board, marked unverified.
      client.recordLocalResult({
        villainId: villainId ?? defaultVillainId,
        difficultyId: difficultyRef.current,
        displayName: client.profile()?.display_name ?? 'Local player',
        score: finished.score,
        rank: finished.rank,
        turnsTaken: finished.turns,
        clearMs: finished.durationMs,
      });
    },
    [client, defaultVillainId, send],
  );

  const boardVillainId = machine.context.selected_villain_id ?? defaultVillainId;
  const boardVillainName = findVillain(rules, boardVillainId)?.name ?? 'Battleworld';

  const screen = (() => {
    switch (machine.state) {
      case 'TITLE':
        return (
          <>
            <TitleScreen
              rules={rules}
              profileName={profile?.display_name ?? null}
              onStart={() => {
                setNotice(null);
                send({ type: 'START' });
              }}
              onLeaderboard={() => {
                setBoardFromMap(false);
                send({ type: 'SHOW_LEADERBOARD' });
              }}
            />
            <aside className="app-status" aria-label="Service status">
              <HealthPanel />
            </aside>
          </>
        );

      case 'ROSTER':
        return (
          <DifficultySelect
            rules={rules}
            client={client}
            profile={profile}
            onBack={() => {
              send({ type: 'BACK' });
            }}
            onConfirmed={(chosen, nextProfile) => {
              setDifficultyId(chosen);
              setProfile(nextProfile);
              send({ type: 'PARTY_CONFIRMED' });
            }}
          />
        );

      case 'BATTLEWORLD':
        return (
          <BattleworldMap
            rules={rules}
            defeatedBaronIds={machine.context.defeated_baron_ids}
            notice={notice}
            onTrial={(trialId) => {
              setNotice(null);
              send({ type: 'TRIAL_SELECTED', trial_id: trialId });
            }}
            onDomain={beginDomain}
            onLeaderboard={() => {
              setBoardFromMap(true);
              send({ type: 'SHOW_LEADERBOARD' });
            }}
            onBack={() => {
              send({ type: 'BACK' });
            }}
          />
        );

      case 'TRIAL':
        return (
          <TrialScreen
            rules={rules}
            sound={sound}
            {...(machine.context.selected_trial_id === null
              ? {}
              : { trialId: machine.context.selected_trial_id })}
            onBack={() => {
              send({ type: 'BACK' });
            }}
            onDone={(summary) => {
              setNotice(`Trial complete — rank ${summary.rank}, ${summary.score} pts.`);
              send({ type: 'TRIAL_DONE' });
            }}
          />
        );

      case 'BATTLE_INTRO':
        return (
          <section className="app-intro" aria-live="polite">
            <p className="comic-caption">Domain breach</p>
            <p className="app-intro-text">Opening a match…</p>
          </section>
        );

      case 'FIGHT':
        return match === null ? null : (
          <CombatScreen
            rules={rules}
            sound={sound}
            villainId={machine.context.selected_villain_id ?? defaultVillainId}
            difficultyId={difficultyId}
            heroIds={heroIds}
            heroTier={heroTier}
            seed={match.seed}
            {...(match.matchId === undefined ? {} : { matchId: match.matchId })}
            {...(match.sessionToken === undefined ? {} : { sessionToken: match.sessionToken })}
            onFinished={handleFinished}
            onAbandon={() => {
              send({ type: 'FIGHT_ABORTED' });
            }}
          />
        );

      case 'RESULT':
        return result === null ? null : (
          <ResultScreen
            result={result}
            villainName={boardVillainName}
            difficultyId={difficultyId}
            verification={verification}
            verificationError={verificationError}
            verifying={verifying}
            onLeaderboard={() => {
              setBoardFromMap(true);
              send({ type: 'SHOW_LEADERBOARD' });
            }}
            onRetry={() => {
              beginDomain(machine.context.selected_villain_id ?? defaultVillainId);
            }}
            onBack={() => {
              setNotice(introError);
              send({ type: 'BACK' });
            }}
          />
        );

      case 'REPLAY':
        return (
          <section className="app-intro">
            <p className="comic-caption">Replay</p>
            <p className="app-intro-text">Replay playback arrives in a later slice.</p>
            <button
              type="button"
              className="comic-button"
              onClick={() => {
                send({ type: 'REPLAY_DONE' });
              }}
            >
              Back to the result
            </button>
          </section>
        );

      case 'LEADERBOARD':
        return (
          <LeaderboardPanel
            client={client}
            villainId={boardVillainId}
            difficultyId={difficultyId}
            villainName={boardVillainName}
            backLabel={boardFromMap ? 'Back to Battleworld' : 'Back to title'}
            onBack={() => {
              send({ type: boardFromMap ? 'BACK_TO_MAP' : 'BACK_TO_TITLE' });
            }}
          />
        );
    }
  })();

  return (
    <div className="app-frame">
      <ErrorBoundary>
        {screen}
        {introError !== null && machine.state !== 'TITLE' && (
          <p className="app-intro-error" role="status">
            {introError}
          </p>
        )}
      </ErrorBoundary>

      <button
        type="button"
        className="sound-toggle"
        aria-pressed={muted}
        onClick={() => {
          setMuted(sound.toggleMuted());
        }}
      >
        {muted ? 'Sound off' : 'Sound on'}
      </button>
    </div>
  );
}

export default App;
