import { resolveBaseUrl } from './client';

export interface Health {
  status: string;
}

export type HealthState =
  | { kind: 'loading' }
  | { kind: 'ready'; health: Health }
  | { kind: 'error'; message: string };

export async function fetchHealth(signal?: AbortSignal): Promise<Health> {
  const response = await fetch(`${resolveBaseUrl()}/v1/healthz`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: signal ?? null,
  });

  if (!response.ok) {
    throw new Error(`Health check failed with HTTP ${String(response.status)}`);
  }

  const payload: unknown = await response.json();

  if (typeof payload !== 'object' || payload === null || !('status' in payload)) {
    throw new Error('Health response is missing "status"');
  }

  const { status } = payload;

  if (typeof status !== 'string') {
    throw new Error('Health response "status" is not a string');
  }

  return { status };
}
