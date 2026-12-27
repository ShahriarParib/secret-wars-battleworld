import { describe, expect, it, vi } from 'vitest';
import { fetchHealth } from './health';

describe('fetchHealth', () => {
  it('uses the configured API base URL', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchHealth();

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/healthz', expect.any(Object));
    vi.unstubAllGlobals();
  });

  it('returns the status string from a well-formed payload', async () => {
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

    await expect(fetchHealth()).resolves.toEqual({ status: 'ok' });
    vi.unstubAllGlobals();
  });

  it('throws when the response is not ok', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('', { status: 500 }))));

    await expect(fetchHealth()).rejects.toThrow('HTTP 500');
    vi.unstubAllGlobals();
  });

  it('throws when the payload has no status field', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ healthy: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      ),
    );

    await expect(fetchHealth()).rejects.toThrow('missing "status"');
    vi.unstubAllGlobals();
  });

  it('throws when status is not a string', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ status: 42 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      ),
    );

    await expect(fetchHealth()).rejects.toThrow('not a string');
    vi.unstubAllGlobals();
  });
});
