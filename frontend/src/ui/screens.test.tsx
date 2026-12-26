/**
 * Screen tests.
 *
 * Each screen is rendered on its own with the contract behind it, so what is asserted is
 * what a player would see: the names, the numbers and the controls come from the contract,
 * and every way out of a screen leads somewhere.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rules } from '../engine/rules';
import type { ApiResult, Profile } from '../api/client';
import { installCanvasStub } from '../test/canvasStub';
import type { CanvasStub } from '../test/canvasStub';
import { installManualRaf } from '../test/manualRaf';
import type { ManualRaf } from '../test/manualRaf';
import { offlineClient, silentClient } from '../test/uiHarness';
import type { LiveResult } from '../game/liveCombat';
import { BattleworldMap } from './BattleworldMap';
import { DifficultySelect } from './DifficultySelect';
import { ErrorBoundary } from './ErrorBoundary';
import { LeaderboardPanel } from './LeaderboardPanel';
import { Meter } from './Meter';
import { ResultScreen } from './ResultScreen';
import { TitleScreen } from './TitleScreen';

let canvas: CanvasStub;
let raf: ManualRaf;

beforeEach(() => {
  canvas = installCanvasStub();
  raf = installManualRaf();
});

afterEach(() => {
  raf.restore();
  canvas.restore();
  vi.unstubAllGlobals();
});

const noop = (): void => undefined;

describe('Meter', () => {
  it('exposes the value as a meter and writes the fill through the CSSOM', () => {
    render(<Meter label="HP" value={25} max={100} text="25 / 100" testId="hp" />);

    const meter = screen.getByRole('meter', { name: 'HP' });
    expect(meter).toHaveAttribute('aria-valuenow', '25');
    expect(meter).toHaveAttribute('aria-valuemax', '100');
    expect(screen.getByText('25 / 100')).toBeInTheDocument();

    const fill = meter.firstElementChild as HTMLElement;
    expect(fill.style.getPropertyValue('--fill')).toBe('0.2500');
  });

  it('clamps an out-of-range value and survives a zero maximum', () => {
    const { rerender } = render(<Meter label="HP" value={500} max={100} testId="hp" />);
    expect((screen.getByRole('meter').firstElementChild as HTMLElement).style.getPropertyValue('--fill')).toBe(
      '1.0000',
    );

    rerender(<Meter label="HP" value={5} max={0} testId="hp" />);
    expect((screen.getByRole('meter').firstElementChild as HTMLElement).style.getPropertyValue('--fill')).toBe(
      '0.0000',
    );
  });

  it('omits the text when none is given', () => {
    render(<Meter label="Rage" value={1} max={2} />);
    expect(screen.getByText('Rage')).toBeInTheDocument();
  });
});

describe('TitleScreen', () => {
  function renderTitle(profileName: string | null = null) {
    const onStart = vi.fn();
    const onLeaderboard = vi.fn();
    const client = silentClient();
    render(
      <TitleScreen
        rules={rules}
        client={client}
        profileName={profileName}
        profileToken={profileName === null ? null : 'recovery-token'}
        showRegistration={false}
        onShowRegistration={vi.fn()}
        onStart={onStart}
        onLeaderboard={onLeaderboard}
      />,
    );
    return { onStart, onLeaderboard };
  }

  it('shows the game name, the ways in and the trademark notice', () => {
    renderTitle();
    expect(screen.getByRole('heading', { name: /Secret Wars/ })).toBeInTheDocument();
    expect(screen.getByText(/non-commercial/i)).toBeInTheDocument();
    expect(screen.getByText(rules.game.title)).toBeInTheDocument();
  });

  it('asks for a callsign before the first run', () => {
    renderTitle(null);
    expect(screen.getByText(/asked for a callsign/i)).toBeInTheDocument();
  });

  it('greets a returning player by name', () => {
    renderTitle('Tony');
    expect(screen.getByText('Signed in as Tony')).toBeInTheDocument();
  });

  it('registers a callsign and calls back on both buttons', async () => {
    const { onStart, onLeaderboard } = renderTitle();
    fireEvent.change(screen.getByLabelText('Callsign'), { target: { value: 'Tony Stark' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter Battleworld' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hall of Records' }));

    await waitFor(() => {
      expect(onStart).toHaveBeenCalledTimes(1);
    });
    expect(onLeaderboard).toHaveBeenCalledTimes(1);
  });

  it('paints the hero rig on a frame', () => {
    renderTitle();
    raf.step(0);
    raf.step(16);
    expect(canvas.contexts.length).toBeGreaterThan(0);
    expect(canvas.contexts[0]?.called('fill')).toBeGreaterThan(0);
  });

  it('keeps profile recovery out of the main start console until it is opened', () => {
    renderTitle();
    const recovery = screen.getByText('Recover an existing profile').closest('details');
    expect(recovery).not.toHaveAttribute('open');

    fireEvent.click(screen.getByText('Recover an existing profile'));
    expect(recovery).toHaveAttribute('open');
    expect(screen.getByLabelText('Recovery token')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore profile' })).toBeDisabled();
  });
});

describe('DifficultySelect', () => {
  function renderSelect(profile: Parameters<typeof DifficultySelect>[0]['profile'] = null) {
    const onConfirmed = vi.fn();
    const onBack = vi.fn();
    const client = offlineClient();
    render(
      <DifficultySelect
        rules={rules}
        client={client}
        profile={profile}
        onConfirmed={onConfirmed}
        onBack={onBack}
      />,
    );
    return { onConfirmed, onBack, client };
  }

  it('lists every difficulty in the contract with its multiplier', () => {
    renderSelect();
    for (const entry of rules.difficulty) {
      expect(screen.getByText(entry.id)).toBeInTheDocument();
      expect(screen.getByText(`×${entry.multiplier.toFixed(2)}`)).toBeInTheDocument();
    }
  });

  it('rejects a callsign that breaks the pattern', () => {
    const { onConfirmed } = renderSelect();
    fireEvent.change(screen.getByLabelText('Callsign'), { target: { value: '!' } });
    fireEvent.click(screen.getByText('STANDARD'));
    expect(screen.getByRole('alert')).toHaveTextContent('Callsign must be');
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('registers a valid callsign and confirms the difficulty', async () => {
    const { onConfirmed } = renderSelect();
    fireEvent.change(screen.getByLabelText('Callsign'), { target: { value: 'Tony Stark' } });
    fireEvent.click(screen.getByText('STANDARD'));

    await waitFor(() => {
      expect(onConfirmed).toHaveBeenCalledTimes(1);
    });
    expect(onConfirmed.mock.calls[0]?.[0]).toBe('STANDARD');
  });

  it('skips the callsign field for a player who already has one', () => {
    renderSelect({ player_id: 'p1', display_name: 'Tony', token: 't', online: true });
    expect(screen.queryByLabelText('Callsign')).not.toBeInTheDocument();
  });

  it('goes back', () => {
    const { onBack } = renderSelect();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('shows a server refusal rather than going offline quietly', async () => {
    const client = silentClient();
    const refusal: ApiResult<Profile> = { ok: false, error: 'name taken', status: 409 };
    client.register = vi.fn(() => Promise.resolve(refusal));
    render(
      <DifficultySelect
        rules={rules}
        client={client}
        profile={null}
        onConfirmed={noop}
        onBack={noop}
      />,
    );
    fireEvent.change(screen.getByLabelText('Callsign'), { target: { value: 'Tony' } });
    fireEvent.click(screen.getByText('STANDARD'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('name taken');
    });
  });

  it('will not start a second registration while one is running', async () => {
    const { onConfirmed } = renderSelect();
    fireEvent.change(screen.getByLabelText('Callsign'), { target: { value: 'Tony' } });
    const card = screen.getByText('STANDARD');
    fireEvent.click(card);
    fireEvent.click(card);
    await waitFor(() => {
      expect(onConfirmed).toHaveBeenCalledTimes(1);
    });
  });
});

describe('BattleworldMap', () => {
  function renderMap(defeatedBaronIds: readonly string[] = [], notice: string | null = null) {
    const onDomain = vi.fn();
    const onLeaderboard = vi.fn();
    const onStore = vi.fn();
    const onBack = vi.fn();
    render(
      <BattleworldMap
        rules={rules}
        defeatedBaronIds={defeatedBaronIds}
        notice={notice}
        onDomain={onDomain}
        onLeaderboard={onLeaderboard}
        onStore={onStore}
        onBack={onBack}
      />,
    );
    return { onDomain, onLeaderboard, onStore, onBack };
  }

  it('shows every Baron and the sealed dome without separate trial cards', () => {
    renderMap();
    expect(screen.queryByRole('button', { name: 'Start trial' })).not.toBeInTheDocument();
    for (const trial of rules.trials) {
      expect(screen.queryByText(trial.name)).not.toBeInTheDocument();
    }
    for (const baron of rules.villains.filter((villain) => villain.baron)) {
      expect(screen.getByText(baron.name)).toBeInTheDocument();
    }
    expect(screen.getByText('Dome sealed')).toBeInTheDocument();
  });

  it('opens every Baron domain and names the one that was chosen', () => {
    const { onDomain } = renderMap();
    const barons = rules.villains.filter((villain) => villain.baron);
    const assault = screen.getAllByRole('button', { name: 'Assault' });
    expect(assault).toHaveLength(barons.length);

    barons.forEach((baron, index) => {
      fireEvent.click(assault[index] as HTMLElement);
      expect(onDomain).toHaveBeenCalledWith(baron.id);
    });
    expect(onDomain).toHaveBeenCalledTimes(barons.length);
  });

  it('keeps the dome sealed until every Baron has fallen', () => {
    const barons = rules.villains.filter((villain) => villain.baron).map((villain) => villain.id);
    const { rerender } = render(
      <BattleworldMap
        rules={rules}
        defeatedBaronIds={barons.slice(0, 3)}
        notice={null}
        onDomain={noop}
        onLeaderboard={noop}
        onStore={noop}
        onBack={noop}
      />,
    );
    expect(screen.getByText('Dome sealed')).toBeInTheDocument();

    rerender(
      <BattleworldMap
        rules={rules}
        defeatedBaronIds={barons}
        notice={null}
        onDomain={noop}
        onLeaderboard={noop}
        onStore={noop}
        onBack={noop}
      />,
    );
    expect(screen.getByText('Dome open')).toBeInTheDocument();
  });

  it('marks a defeated Baron as cleared', () => {
    renderMap(['ultron_prime']);
    expect(screen.getByText('Cleared')).toBeInTheDocument();
  });

  it('shows a notice when one is given', () => {
    renderMap([], 'Arc Calibration complete — rank S, 1200 pts.');
    expect(screen.getByRole('status')).toHaveTextContent('Arc Calibration complete');
  });

  it('navigates back and to the leaderboard', () => {
    const { onBack, onLeaderboard } = renderMap();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hall of Records' }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onLeaderboard).toHaveBeenCalledTimes(1);
  });
});

describe('ResultScreen', () => {
  const result: LiveResult = {
    status: 'won',
    score: 8000,
    rank: 'B',
    turns: 27,
    durationMs: 65_400,
    replay: 'swb-replay/1',
    dodges: 4,
    guards: 2,
    reflects: 1,
    swaps: 3,
  };

  function renderResult(overrides: Partial<Parameters<typeof ResultScreen>[0]> = {}) {
    const props = {
      result,
      villainName: 'Ultron-Prime',
      difficultyId: 'STANDARD',
      verification: null,
      verificationError: null,
      verifying: false,
      onLeaderboard: vi.fn(),
      onRetry: vi.fn(),
      onBack: vi.fn(),
      ...overrides,
    };
    render(<ResultScreen {...props} />);
    return props;
  }

  it('shows a local run as recorded, with the defence tally kept out of the score', () => {
    renderResult();
    expect(screen.getByTestId('result-title')).toHaveTextContent('Victory');
    expect(screen.getByTestId('result-score')).toHaveTextContent('8000');
    expect(screen.getByTestId('result-rank')).toHaveTextContent('B');
    expect(screen.getByText(/Not part of the score/i)).toBeInTheDocument();
    expect(screen.getByTestId('result-verdict')).toHaveTextContent('Run recorded.');
  });

  it('shows the server numbers for a verified run', () => {
    renderResult({
      verification: {
        match_id: 'm1',
        verification_status: 'verified',
        score: 9100,
        rank: 'A',
        turns_taken: 25,
        flag_reasons: [],
      },
    });
    expect(screen.getByTestId('result-score')).toHaveTextContent('9100');
    expect(screen.getByTestId('result-rank')).toHaveTextContent('A');
    expect(screen.getByTestId('result-verdict')).toHaveTextContent('Verified by the server');
  });

  it('says so when the server refused to rank the run', () => {
    renderResult({
      verification: {
        match_id: 'm1',
        verification_status: 'flagged',
        score: null,
        rank: null,
        turns_taken: null,
        flag_reasons: ['replay too fast'],
      },
    });
    expect(screen.getByTestId('result-verdict')).toHaveTextContent('flagged');
    expect(screen.getByText('replay too fast')).toBeInTheDocument();
  });

  it('waits while the run is being verified', () => {
    renderResult({ verifying: true });
    expect(screen.getByTestId('result-verdict')).toHaveTextContent('Verifying the run');
  });

  it('reports a verification failure', () => {
    renderResult({ verificationError: 'HTTP 500' });
    expect(screen.getByTestId('result-verdict')).toHaveTextContent('HTTP 500');
  });

  it('shows a defeat with no score at all', () => {
    renderResult({ result: { ...result, status: 'lost', score: 0, rank: 'C' } });
    expect(screen.getByTestId('result-title')).toHaveTextContent('Defeated');
    expect(screen.queryByTestId('result-score')).not.toBeInTheDocument();
  });

  it('offers every way on', () => {
    const props = renderResult();
    fireEvent.click(screen.getByRole('button', { name: 'Hall of Records' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run it again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to Battleworld' }));
    expect(props.onLeaderboard).toHaveBeenCalledTimes(1);
    expect(props.onRetry).toHaveBeenCalledTimes(1);
    expect(props.onBack).toHaveBeenCalledTimes(1);
  });
});

describe('LeaderboardPanel', () => {
  function renderPanel(overrides: Partial<Parameters<typeof LeaderboardPanel>[0]> = {}) {
    const onBack = vi.fn();
    const props = {
      client: offlineClient([
        {
          position: 1,
          match_id: 'm1',
          player_id: 'p1',
          display_name: 'Tony',
          score: 1000,
          rank: 'S',
          turns_taken: 20,
          clear_ms: 60_000,
        },
      ]),
      villainId: 'ultron_prime',
      difficultyId: 'STANDARD',
      villainName: 'Ultron-Prime',
      backLabel: 'Back to title',
      onBack,
      ...overrides,
    };
    render(<LeaderboardPanel {...props} />);
    return { ...props, onBack };
  }

  it('shows the board, its status and the way back', async () => {
    const { onBack } = renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId('leaderboard-rows')).toBeInTheDocument();
    });
    expect(screen.getByText('Tony')).toBeInTheDocument();
    expect(screen.getByTestId('leaderboard-status')).toHaveTextContent('OFFLINE');

    fireEvent.click(screen.getByRole('button', { name: 'Back to title' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('says the board is empty rather than showing nothing', async () => {
    renderPanel({ client: offlineClient([]) });
    await waitFor(() => {
      expect(screen.getByTestId('leaderboard-empty')).toBeInTheDocument();
    });
  });

  it('marks a locally recorded run as unverified', async () => {
    const client = offlineClient([]);
    client.recordLocalResult({
      villainId: 'ultron_prime',
      difficultyId: 'STANDARD',
      displayName: 'Local player',
      score: 500,
      rank: 'A',
      turnsTaken: 30,
      clearMs: 90_000,
    });
    renderPanel({ client });

    await waitFor(() => {
      expect(screen.getByText('UNVERIFIED')).toBeInTheDocument();
    });
  });

  it('offers a difficulty tab for every contract difficulty', () => {
    renderPanel();
    for (const entry of rules.difficulty) {
      expect(screen.getByRole('button', { name: entry.id })).toBeInTheDocument();
    }
  });

  it('switches boards when a tab is pressed', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'HEROIC' }));
    expect(screen.getByRole('button', { name: 'HEROIC' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      expect(screen.getByTestId('leaderboard-empty')).toBeInTheDocument();
    });
  });

  it('hides the way back when it is embedded', async () => {
    renderPanel({ embedded: true });
    await waitFor(() => {
      expect(screen.getByTestId('leaderboard')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: 'Back to title' })).not.toBeInTheDocument();
  });
});

describe('ErrorBoundary', () => {
  function Boom(): never {
    throw new Error('rig exploded');
  }

  it('renders its children while nothing is wrong', () => {
    render(
      <ErrorBoundary>
        <p>fine</p>
      </ErrorBoundary>,
    );
    expect(screen.getByText('fine')).toBeInTheDocument();
  });

  it('catches a render error, names it and offers a way out', () => {
    const onError = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(noop);
    render(
      <ErrorBoundary onError={onError}>
        <Boom />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('rig exploded');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('renders a custom fallback and can reset from it', () => {
    vi.spyOn(console, 'error').mockImplementation(noop);
    let broken = true;
    function Flaky(): React.JSX.Element {
      if (broken) {
        throw new Error('nope');
      }
      return <p>recovered</p>;
    }

    render(
      <ErrorBoundary
        fallback={(error, reset) => (
          <button
            type="button"
            onClick={() => {
              broken = false;
              reset();
            }}
          >
            {error.message}
          </button>
        )}
      >
        <Flaky />
      </ErrorBoundary>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'nope' }));
    expect(screen.getByText('recovered')).toBeInTheDocument();
  });
});
