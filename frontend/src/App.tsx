/**
 * The application shell: one screen at a time, chosen by the game's state machine.
 *
 * The machine owns the flow, so a screen can only be reached through a legal transition,
 * and this component only decides what each state renders. Three things live here because
 * they outlive a single screen: the API client, the sound engine and the progression
 * profile.
 *
 * The flow is title → Battleworld → one hero → that hero's card → the real-time fight →
 * the result → Battleworld. A hero is picked once and stays picked for the whole run:
 * mid-fight switching is not part of this flow.
 *
 * A run is server-seeded whenever the player has an online profile. With no backend the
 * game still plays, from a local seed, and every result it produces is labelled unverified
 * — the client never claims a score the server has not recomputed.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from './api/client';
import type { Profile, RtFinishMatchResponse } from './api/client';
import { createProgressionStore } from './api/progressStore';
import { soundEngine } from './audio/soundEngine';
import { HealthPanel } from './components/HealthPanel';
import { findVillain, rules } from './engine/rules';
import type { EntrySide } from './engine/rules';
import {
  applyFight,
  applyTaskGame,
  buyAttackLevel,
  buyTool,
  buyUpgrade,
  heroProgress,
  levelUp,
  parseProgression,
  tierForLevel,
  toolsForFight,
} from './engine/progression';
import type { FightReward, Progression } from './engine/progression';
import { RT_ENGINE_VERSION, decodeRtReplay } from './engine/rtReplay';
import {
  createGameMachine,
  transition,
  tryTransition,
} from './engine/stateMachine';
import type { GameEvent, GameMachine } from './engine/stateMachine';
import type { RtResult } from './game/rtCombat';
import { BattleworldMap } from './ui/BattleworldMap';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { GameBackdrop } from './ui/GameBackdrop';
import { HeroCard } from './ui/HeroCard';
import { HeroSelect } from './ui/HeroSelect';
import { LeaderboardPanel } from './ui/LeaderboardPanel';
import { RealtimeScreen } from './ui/RealtimeScreen';
import { RtResultScreen } from './ui/RtResultScreen';
import { StoreScreen } from './ui/StoreScreen';
import { TrialTaskGameScreen } from './ui/TrialTaskGameScreen';
import { TitleScreen } from './ui/TitleScreen';
import { TrialScreen } from './ui/TrialScreen';

/** What a fight needs before it can start. */
interface MatchSetup {
  readonly seed: number;
  readonly matchId?: string;
  readonly sessionToken?: string;
  /** The side, tools and upgrades the fight is actually opened with. */
  readonly side: EntrySide;
  readonly tools: readonly string[];
  readonly upgrades: readonly string[];
  /** Levels authorized for this opening state. */
  readonly attackLevels: Readonly<Record<'basic' | 'skill' | 'ult', number>>;
}

/** A dedicated hero task game, opened from the hero card. */
interface TaskGameSetup {
  readonly seed: number;
  readonly gameId: string;
  readonly taskId: string;
  readonly taskName: string;
  readonly sessionToken?: string;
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
  const store = useMemo(() => createProgressionStore(), []);
  const defaultDifficulty = rules.difficulty[0]?.id ?? 'STANDARD';
  const defaultVillainId = rules.villains.find((villain) => villain.baron)?.id ?? '';

  const [machine, setMachine] = useState<GameMachine>(() =>
    createGameMachine(rules, store.defeatedBarons()),
  );
  const machineRef = useRef(machine);
  machineRef.current = machine;

  const [profile, setProfile] = useState<Profile | null>(() => client.profile());
  const [showRegistration, setShowRegistration] = useState(() =>
    new URLSearchParams(window.location.search).has('new'),
  );
  const [progression, setProgression] = useState<Progression>(() => store.read(rules));
  const [profileNotice, setProfileNotice] = useState<string | null>(null);

  // A token saved against a replaced or reset server cannot authenticate. Remove it up front
  // so the player gets the callsign form instead of repeated "Invalid bearer token" errors.
  useEffect(() => {
    const stored = client.profile();
    if (stored === null || !stored.online) {
      return;
    }
    let cancelled = false;
    void client.validateStoredProfile().then((status) => {
      if (cancelled || status !== 'invalid') {
        return;
      }
      setProfile(null);
      setShowRegistration(true);
      setProfileNotice('Your saved profile is no longer valid on this server. Create a new callsign.');
    });
    return () => {
      cancelled = true;
    };
  }, [client]);
  const progressionRef = useRef(progression);
  progressionRef.current = progression;

  const [difficultyId, setDifficultyId] = useState(defaultDifficulty);
  const difficultyRef = useRef(difficultyId);
  difficultyRef.current = difficultyId;

  /** Which side of the villain the hero enters from. */
  const [side, setSide] = useState<EntrySide>(rules.combat.realtime.entry.default_side);
  const sideRef = useRef(side);
  sideRef.current = side;
  /** The hero whose upgrades the store shelf is showing. */
  const [storeHeroId, setStoreHeroId] = useState<string>(rules.heroes[0]?.id ?? '');
  const [storeNotice, setStoreNotice] = useState<string | null>(null);
  /** Whether the store was opened from a hero card, so `BACK` returns there. */
  const [storeFromCard, setStoreFromCard] = useState(false);

  const [match, setMatch] = useState<MatchSetup | null>(null);
  const [taskGame, setTaskGame] = useState<TaskGameSetup | null>(null);
  const matchRef = useRef(match);
  matchRef.current = match;

  const [introError, setIntroError] = useState<string | null>(null);
  const [result, setResult] = useState<RtResult | null>(null);
  const [reward, setReward] = useState<FightReward | null>(null);
  const [verification, setVerification] = useState<RtFinishMatchResponse | null>(null);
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

  const selectedHeroId = machine.context.selected_hero_id;
  const selectedVillainId = machine.context.selected_villain_id ?? defaultVillainId;
  const heroTier = useMemo(() => {
    const record = selectedHeroId === null ? undefined : heroProgress(progression, selectedHeroId);
    return tierForLevel(record?.level ?? 1);
  }, [progression, selectedHeroId]);

  const setDefeatedBarons = useCallback((ids: readonly string[]) => {
    const unique = [...new Set(ids)];
    store.writeDefeatedBarons(unique);
    const next = {
      ...machineRef.current,
      context: { ...machineRef.current.context, defeated_baron_ids: unique },
    };
    machineRef.current = next;
    setMachine(next);
  }, [store]);

  const setDemoUnlock = useCallback((enabled: boolean) => {
    const next = {
      ...machineRef.current,
      context: { ...machineRef.current.context, demo_unlock_all_domains: enabled },
    };
    machineRef.current = next;
    setMachine(next);
  }, []);

  /** Replace the local cache with the server's document and remember its revision. */
  const adoptServerProgression = useCallback(
    (document: {
      readonly progression: unknown;
      readonly revision: number;
      readonly barons_defeated: readonly string[];
      readonly demo_unlock_all_domains?: boolean;
    }) => {
      const next = parseProgression(rules, document.progression);
      progressionRef.current = next;
      setProgression(next);
      store.write(next);
      store.writeRevision(document.revision);
      setDefeatedBarons(document.barons_defeated);
      if (typeof document.demo_unlock_all_domains === 'boolean') {
        setDemoUnlock(document.demo_unlock_all_domains);
      }
    },
    [setDefeatedBarons, setDemoUnlock, store],
  );

  /** Pull the authoritative profile. A failure leaves the cached profile playable. */
  const syncProgression = useCallback(async (): Promise<boolean> => {
    const current = client.profile();
    if (current === null || !current.online) {
      return false;
    }
    const response = await client.progression();
    if (!response.ok) {
      return false;
    }
    adoptServerProgression(response.value);
    return true;
  }, [adoptServerProgression, client]);

  const openMatch = useCallback(
    async (villainId: string, heroId: string): Promise<MatchSetup | null> => {
      const current = client.profile();
      if (current !== null && current.online) {
        // The server authorizes the tier from its profile. Re-read first so a device with
        // stale cached levels never opens a match the server must reject.
        if (!(await syncProgression())) {
          setIntroError('No verified match — the server profile could not be read.');
          return null;
        }
        const record = heroProgress(progressionRef.current, heroId);
        const authorizedTier = tierForLevel(record?.level ?? 1);
        // The server owns the profile, so the tools and upgrades it will authorize are the
        // ones it just returned — not what this device had cached.
        const upgrades = record?.upgrades ?? [];
        const attackLevels = {
          basic: record?.attack_levels.basic ?? 1,
          skill: record?.attack_levels.skill ?? 1,
          ult: record?.attack_levels.ult ?? 1,
        } as const;
        const tools = toolsForFight(rules, progressionRef.current);
        const started = await client.startRtMatch({
          villain_id: villainId,
          difficulty_id: difficultyRef.current,
          heroes: [
            {
              hero_id: heroId,
              tier: authorizedTier,
              side: sideRef.current,
              tools,
              upgrades,
              attack_levels: [attackLevels.basic, attackLevels.skill, attackLevels.ult],
            },
          ],
        });
        if (!started.ok) {
          setIntroError(`No verified match — ${started.error}`);
          return null;
        }
        return {
          seed: started.value.seed,
          matchId: started.value.match_id,
          sessionToken: "[REDACTED]",
          side: sideRef.current,
          tools,
          upgrades,
          attackLevels,
        };
      }
      const record = heroProgress(progressionRef.current, heroId);
      return {
        seed: localSeed(),
        side: sideRef.current,
        tools: toolsForFight(rules, progressionRef.current),
        upgrades: record?.upgrades ?? [],
        attackLevels: {
          basic: record?.attack_levels.basic ?? 1,
          skill: record?.attack_levels.skill ?? 1,
          ult: record?.attack_levels.ult ?? 1,
        },
      };
    },
    [client, syncProgression],
  );


  // BATTLE_INTRO is where a match is opened: the server issues the seed, or a local one is
  // used when there is no server to ask.
  useEffect(() => {
    if (machine.state !== 'BATTLE_INTRO') {
      return;
    }
    const villainId = machine.context.selected_villain_id;
    const heroId = machine.context.selected_hero_id;
    if (villainId === null || heroId === null) {
      return;
    }
    let cancelled = false;
    const begin = async (): Promise<void> => {
      const setup = await openMatch(villainId, heroId);
      if (cancelled) {
        return;
      }
      if (setup === null) {
        // An online profile never falls back to a local seed: that would produce a run the
        // server cannot verify while the UI still looks like a normal match.
        send({ type: 'BACK' });
        return;
      }
      setMatch(setup);
      send({ type: 'INTRO_DONE' });
    };
    void begin();
    return () => {
      cancelled = true;
    };
  }, [machine.state, machine.context.selected_villain_id, machine.context.selected_hero_id, openMatch, send]);

  const beginDomain = useCallback(
    (villainId: string) => {
      setResult(null);
      setReward(null);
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
    (finished: RtResult) => {
      setResult(finished);

      const setup = matchRef.current;
      const villainId = machineRef.current.context.selected_villain_id;
      const heroId = machineRef.current.context.selected_hero_id;
      if (heroId === null) {
        send({ type: 'FIGHT_ENDED' });
        return;
      }

      const online = setup?.matchId !== undefined && setup.sessionToken !== undefined;
      if (!online) {
        // Offline progression is applied locally and explicitly remains unverified.
        const applied = applyFight(rules, progressionRef.current, {
          hero_id: heroId,
          status: finished.status,
          score: finished.score,
          dodges: finished.dodges,
          jumps: finished.jumps,
          crouches: finished.crouches,
          casts: finished.casts,
          perfect: finished.perfect,
          entry_attack: finished.entryAttack,
        });
        progressionRef.current = applied.progression;
        setProgression(applied.progression);
        store.write(applied.progression);
        setReward(applied.reward);
        const villain = findVillain(rules, villainId ?? defaultVillainId);
        if (finished.status === 'won' && villain?.baron === true) {
          setDefeatedBarons([...machineRef.current.context.defeated_baron_ids, villain.id]);
        }
      } else {
        // An online run is credited only from the replayed server state. Showing a local
        // reward first would let a flagged run appear to have paid before the verdict.
        setReward(null);
      }
      send({ type: 'FIGHT_ENDED' });

      if (finished.status !== 'won') {
        // A lost fight produces no score, so there is nothing to submit or to record.
        return;
      }

      if (online) {
        setVerifying(true);
        void client
          .finishRtMatch(setup.matchId, {
            session_token: setup.sessionToken,
            replay: finished.replay,
            engine_version: RT_ENGINE_VERSION,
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
            const verdict = response.value;
            setVerification(verdict);
            if (verdict.progression !== null && verdict.progression_revision !== null) {
              adoptServerProgression({
                progression: verdict.progression,
                revision: verdict.progression_revision,
                barons_defeated: verdict.barons_defeated,
              });
              const completed = new Set(verdict.reward?.completed_tasks ?? []);
              setReward({
                coins: verdict.reward?.coins ?? 0,
                points: verdict.reward?.points ?? 0,
                completed_tasks: rules.progression.tasks.filter((task) => completed.has(task.id)),
                round_cleared: verdict.reward?.round_cleared === true,
              });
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
    [adoptServerProgression, client, defaultVillainId, send, setDefeatedBarons, store],
  );

  /**
   * Buy one store item. Offline the local engine applies the purchase; online the server
   * re-derives the price and returns the profile it wrote, so a stale device cannot spend
   * coins it no longer has.
   */
  const purchase = useCallback(
    (kind: 'tool' | 'upgrade' | 'attack-level', heroId: string, itemId: string) => {
      const current = client.profile();
      const apply = (next: Progression): void => {
        progressionRef.current = next;
        setProgression(next);
        store.write(next);
        sound.play('perfect', { intensity: 0.7 });
        setStoreNotice('Purchased.');
      };
      if (current?.online !== true) {
        const next =
          kind === 'tool'
            ? buyTool(rules, progressionRef.current, itemId)
            : kind === 'upgrade'
              ? buyUpgrade(rules, progressionRef.current, heroId, itemId)
              : buyAttackLevel(rules, progressionRef.current, heroId, itemId);
        if (next === progressionRef.current) {
          setStoreNotice('That purchase is not available.');
          return;
        }
        apply(next);
        return;
      }
      const revision = store.revision();
      if (revision === null) {
        setStoreNotice('The server profile has not been loaded yet. Try again.');
        void syncProgression();
        return;
      }
      const request =
        kind === 'tool'
          ? client.buyTool(itemId, revision)
          : kind === 'upgrade'
            ? client.buyUpgrade(heroId, itemId, revision)
            : client.buyAttackLevel(heroId, itemId, revision);
      void request.then((response) => {
        if (!response.ok) {
          setStoreNotice(response.error);
          if (response.status === 409) {
            void syncProgression();
          }
          return;
        }
        adoptServerProgression(response.value);
        sound.play('perfect', { intensity: 0.7 });
        setStoreNotice('Purchased.');
      });
    },
    [adoptServerProgression, client, sound, store, syncProgression],
  );

  const openTaskGame = useCallback(
    async (taskId: string): Promise<void> => {
      const heroId = machineRef.current.context.selected_hero_id;
      const task = rules.progression.tasks.find((entry) => entry.id === taskId);
      if (heroId === null || task === undefined) {
        setNotice('That task is not available.');
        return;
      }
      if (client.profile()?.online !== true) {
        setTaskGame({ seed: localSeed(), gameId: task.game_id, taskId, taskName: task.name });
        send({ type: 'TASK_SELECTED', task_id: taskId });
        return;
      }
      const started = await client.startTaskGame(heroId, taskId);
      if (!started.ok) {
        setNotice(`The task game could not open — ${started.error}`);
        return;
      }
      setTaskGame({
        seed: started.value.seed,
        gameId: started.value.game_id,
        taskId,
        taskName: task.name,
        sessionToken: started.value.session_token,
      });
      send({ type: 'TASK_SELECTED', task_id: taskId });
    },
    [client, send],
  );

  const finishTaskGame = useCallback(
    async (replay: string, completed: boolean, score: number): Promise<void> => {
      const setup = taskGame;
      const heroId = machineRef.current.context.selected_hero_id;
      if (setup === null || heroId === null) {
        send({ type: 'TASK_DONE' });
        return;
      }
      if (setup.sessionToken === undefined) {
        const applied = applyTaskGame(rules, progressionRef.current, heroId, setup.taskId);
        if (completed) {
          progressionRef.current = applied.progression;
          setProgression(applied.progression);
          store.write(applied.progression);
        }
        setNotice(
          completed
            ? `Task complete — ${String(applied.reward.coins)} coins (unverified offline result).`
            : `Task game over — ${String(score)} points.`,
        );
        send({ type: 'TASK_DONE' });
        return;
      }
      const response = await client.finishTaskGame(setup.sessionToken, replay);
      if (!response.ok) {
        setNotice(`Task result was not verified — ${response.error}`);
        send({ type: 'TASK_DONE' });
        return;
      }
      const next = parseProgression(rules, response.value.progression);
      progressionRef.current = next;
      setProgression(next);
      store.write(next);
      store.writeRevision(response.value.revision);
      setNotice(
        response.value.completed
          ? `Task complete — ${String(response.value.reward.coins)} coins verified by the server.`
          : `Task game over — ${String(score)} points.`,
      );
      send({ type: 'TASK_DONE' });
    },
    [client, send, store, taskGame],
  );

  const boardVillainName = findVillain(rules, selectedVillainId)?.name ?? 'Battleworld';
  const heroName = rules.heroes.find((hero) => hero.id === selectedHeroId)?.name ?? 'Hero';

  const screen = (() => {
    switch (machine.state) {
      case 'TITLE':
        return (
          <>
            <TitleScreen
              rules={rules}
              client={client}
              profileName={profile?.display_name ?? null}
              profileToken={profile?.online === true ? profile.token : null}
              showRegistration={showRegistration}
              onShowRegistration={setShowRegistration}
              onStart={(nextProfile) => {
                setProfile(nextProfile);
                setProfileNotice(null);
                setShowRegistration(false);
                setNotice(null);
                const enterBattleworld = (): void => {
                  send({ type: 'START' });
                };
                if (!nextProfile.online) {
                  enterBattleworld();
                  return;
                }
                // The map's domain gates come from the server profile, so do not render a
                // sealed Doomstadt while that authoritative document is still in flight.
                void syncProgression().then((synced) => {
                  if (!synced) {
                    setNotice('The server profile could not be loaded. Showing this device’s cache.');
                  }
                  enterBattleworld();
                });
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

      case 'BATTLEWORLD':
        return (
          <BattleworldMap
            rules={rules}
            defeatedBaronIds={machine.context.defeated_baron_ids}
            doomstadtUnlocked={machine.context.demo_unlock_all_domains}
            notice={notice}
            onDomain={beginDomain}
            onLeaderboard={() => {
              setBoardFromMap(true);
              send({ type: 'SHOW_LEADERBOARD' });
            }}
            onStore={() => {
              setStoreNotice(null);
              setStoreFromCard(false);
              send({ type: 'SHOW_STORE' });
            }}
            onBack={() => {
              send({ type: 'BACK' });
            }}
          />
        );

      case 'HERO_SELECT':
        return (
          <HeroSelect
            rules={rules}
            progression={progression}
            villainName={boardVillainName}
            onChoose={(heroId) => {
              setNotice(null);
              send({ type: 'HERO_SELECTED', hero_id: heroId });
            }}
            onBack={() => {
              send({ type: 'BACK' });
            }}
          />
        );

      case 'HERO_CARD':
        return selectedHeroId === null ? null : (
          <HeroCard
            rules={rules}
            progression={progression}
            heroId={selectedHeroId}
            villainName={boardVillainName}
            difficultyId={difficultyId}
            side={side}
            onSide={setSide}
            onDifficulty={setDifficultyId}
            onStore={() => {
              setStoreNotice(null);
              setStoreHeroId(selectedHeroId);
              setStoreFromCard(true);
              send({ type: 'SHOW_STORE' });
            }}
            onLevelUp={(heroId) => {
              const current = client.profile();
              const revision = store.revision();
              if (current?.online !== true) {
                const next = levelUp(rules, progressionRef.current, heroId);
                if (next !== progressionRef.current) {
                  progressionRef.current = next;
                  setProgression(next);
                  store.write(next);
                  sound.play('perfect', { intensity: 0.7 });
                }
                return;
              }
              if (revision === null) {
                setNotice('The server profile has not been loaded yet. Try again.');
                void syncProgression();
                return;
              }
              void client.levelUp(heroId, revision).then((response) => {
                if (!response.ok) {
                  setNotice(response.error);
                  // A conflict means another device won the race. Re-reading is the only safe
                  // response; retrying the old revision would overwrite that device's state.
                  if (response.status === 409) {
                    void syncProgression();
                  }
                  return;
                }
                adoptServerProgression(response.value);
                sound.play('perfect', { intensity: 0.7 });
              });
            }}
            onBuyAttackLevel={(heroId, slot) => {
              purchase('attack-level', heroId, slot);
            }}
            onTask={(taskId) => {
              void openTaskGame(taskId);
            }}
            notice={notice}
            onFight={() => {
              setNotice(null);
              send({ type: 'CARD_CONFIRMED' });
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

      case 'TASK_GAME':
        return taskGame === null || selectedHeroId === null ? null : (
          <TrialTaskGameScreen
            rules={rules}
            sound={sound}
            gameId={taskGame.gameId}
            heroId={selectedHeroId}
            taskId={taskGame.taskId}
            taskName={taskGame.taskName}
            seed={taskGame.seed}
            onFinished={(replay, completed, score) => {
              void finishTaskGame(replay, completed, score);
            }}
            onBack={() => {
              send({ type: 'BACK' });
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
        return match === null || selectedHeroId === null ? null : (
          <RealtimeScreen
            rules={rules}
            sound={sound}
            villainId={selectedVillainId}
            difficultyId={difficultyId}
            heroId={selectedHeroId}
            heroTier={heroTier}
            side={match.side}
            tools={match.tools}
            upgrades={match.upgrades}
            attackLevels={match.attackLevels}
            seed={match.seed}
            onFinished={handleFinished}
            onAbandon={() => {
              send({ type: 'FIGHT_ABORTED' });
            }}
          />
        );

      case 'RESULT':
        return result === null ? null : (
          <RtResultScreen
            result={result}
            reward={
              reward === null
                ? null
                : {
                    coins: reward.coins,
                    points: reward.points,
                    completedTasks: reward.completed_tasks,
                  }
            }
            villainName={boardVillainName}
            villainId={selectedVillainId ?? ''}
            heroName={heroName}
            heroId={selectedHeroId ?? ''}
            difficultyId={difficultyId}
            verification={verification}
            verificationError={verificationError}
            verifying={verifying}
            onWatchReplay={() => {
              send({ type: 'WATCH_REPLAY' });
            }}
            onRetry={() => {
              beginDomain(selectedVillainId);
            }}
            onBack={() => {
              setNotice(introError);
              send({ type: 'BACK' });
            }}
          />
        );

      case 'REPLAY': {
        if (result === null || selectedHeroId === null) {
          return null;
        }
        let replay;
        try {
          replay = decodeRtReplay(result.replay);
        } catch (error: unknown) {
          return (
            <section className="app-intro">
              <p className="comic-caption">Replay</p>
              <p className="app-intro-text">
                {error instanceof Error ? error.message : 'The recorded fight could not be read.'}
              </p>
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
        }
        const replayHero = replay.setup.heroes[0];
        return (
          <RealtimeScreen
            key={`replay-${String(match?.seed ?? 0)}`}
            rules={rules}
            sound={sound}
            villainId={replay.setup.villain_id}
            difficultyId={replay.setup.difficulty_id}
            heroId={selectedHeroId}
            heroTier={replayHero?.tier ?? heroTier}
            side={replayHero?.side ?? rules.combat.realtime.entry.default_side}
            tools={replayHero?.tools ?? []}
            upgrades={replayHero?.upgrades ?? []}
            attackLevels={{
              basic: replayHero?.attack_levels?.basic ?? 1,
              skill: replayHero?.attack_levels?.skill ?? 1,
              ult: replayHero?.attack_levels?.ult ?? 1,
            }}
            seed={replay.setup.seed}
            replay={replay}
            onFinished={() => {
              // Playback is presentation only: the finished run was already reported once.
            }}
            onAbandon={() => {
              send({ type: 'REPLAY_DONE' });
            }}
          />
        );
      }

      case 'STORE':
        return (
          <StoreScreen
            rules={rules}
            progression={progression}
            heroId={storeHeroId}
            onChooseHero={(heroId) => {
              setStoreHeroId(heroId);
            }}
            onBuyTool={(toolId) => {
              purchase('tool', storeHeroId, toolId);
            }}
            onBuyUpgrade={(heroId, upgradeId) => {
              purchase('upgrade', heroId, upgradeId);
            }}
            onBuyAttackLevel={(heroId, slot) => {
              purchase('attack-level', heroId, slot);
            }}
            notice={storeNotice}
            onBack={() => {
              setStoreNotice(null);
              // A store opened from a hero card goes back to that card; the map's store
              // goes back to the map.
              send({ type: storeFromCard ? 'BACK_TO_CARD' : 'BACK' });
            }}
          />
        );

      case 'LEADERBOARD':
        return (
          <LeaderboardPanel
            client={client}
            villainId={selectedVillainId}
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
      {machine.state !== 'FIGHT' && machine.state !== 'REPLAY' && machine.state !== 'TASK_GAME' && (
        <GameBackdrop />
      )}
      <ErrorBoundary>
        {/* Keyed by state so each transition replays the panel entrance instead of
            swapping one static document for another. */}
        <div key={machine.state} className="app-screen" data-screen={machine.state}>
          {screen}
        </div>
        {profileNotice !== null && (
          <p className="app-intro-error" role="status">
            {profileNotice}
          </p>
        )}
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
