import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

afterEach(() => {
  vi.unstubAllGlobals();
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
});
