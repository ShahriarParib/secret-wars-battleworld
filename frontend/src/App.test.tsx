import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { apiClient } from './api/client';

afterEach(() => {
  vi.unstubAllGlobals();
  apiClient().clearProfile();
});

describe('App', () => {
  it('renders the title and the fan-project notice', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    );

    render(<App />);

    expect(screen.getByRole('heading', { name: /Secret Wars/ })).toBeInTheDocument();
    expect(screen.getByText(/non-commercial/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Enter Battleworld' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hall of Records' })).toBeInTheDocument();
  });

  it('shows the API status once the health check resolves', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      ),
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('health-status')).toHaveTextContent('ok');
    });
  });

  it('surfaces an error when the health check fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('nope', { status: 503 }))),
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('health-error')).toHaveTextContent('HTTP 503');
    });
  });

  it('asks for a new callsign when the server rejects the saved profile', async () => {
    apiClient().setProfile({
      player_id: 'stale-player',
      display_name: 'Stale Player',
      token: 'stale-token',
      online: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/v1/players/me')) {
          return Promise.resolve(new Response('Invalid bearer token', { status: 401 }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByLabelText('Callsign')).toBeInTheDocument();
    });
    expect(screen.getByRole('status')).toHaveTextContent('no longer valid');
    expect(apiClient().profile()).toBeNull();
  });
});
