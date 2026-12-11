// JSON over HTTP for the edge API, with the C2 error envelope
// (`{ "error": { "code", "message" } }`). The fetch function is passed in: the app uses
// expo/fetch, and tests use an in-memory server.

import app from '../app.json' with { type: 'json' };

export interface FetchResponse {
  status: number;
  ok: boolean;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type Fetch = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: 'error';
}) => Promise<FetchResponse>;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  // From a Retry-After header: how long the server asks clients to wait, in milliseconds.
  readonly retryAfterMs?: number;

  constructor(status: number, code: string, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

// The server could not be reached (offline, DNS, TLS, timeout).
export class NetworkError extends Error {}

// Work started for a session that has since ended or been replaced (sign-out, another
// account, an erased ledger). It is dropped: nothing is sent and nothing is stored.
export class StaleSessionError extends Error {
  constructor() {
    super('The account on this iPhone changed, so this request was cancelled.');
  }
}

// Retry-After as delta-seconds or an HTTP date.
export function retryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

const TIMEOUT_MS = 20000;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string;
  // Aborting it cancels the request with a StaleSessionError.
  signal?: AbortSignal;
}

export async function request<T>(fetch: Fetch, server: string, path: string, { method = 'GET', body, token, signal }: RequestOptions = {}): Promise<T> {
  if (signal?.aborted) throw new StaleSessionError();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel);
  let response: FetchResponse;
  try {
    response = await fetch(`${server}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        'X-Peanut-Client': `ios/${app.expo.version}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new StaleSessionError();
    throw new NetworkError(controller.signal.aborted ? 'The server did not respond in time.'
      : `Could not reach the server. ${error instanceof Error ? error.message : ''}`.trim());
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
  if (signal?.aborted) throw new StaleSessionError();
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as {
      min_client_version?: unknown; error?: { code?: unknown; message?: unknown };
    } | null;
    if (response.status === 426) {
      const minimum = payload?.min_client_version;
      const message = typeof minimum === 'string' ? `Sync requires app version ${minimum} or later.` : 'Install the latest app to sync.';
      throw new HttpError(426, 'client_too_old', message);
    }
    const code = typeof payload?.error?.code === 'string' ? payload.error.code : 'http_error';
    const message = typeof payload?.error?.message === 'string' ? payload.error.message : `Server returned HTTP ${response.status}.`;
    throw new HttpError(response.status, code, message, retryAfter(response.headers?.get('Retry-After')));
  }
  return (response.status === 204 ? null : await response.json()) as T;
}

// The server's base URL: HTTPS, or plain HTTP to this machine for `wrangler dev`.
export function serverUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('Enter the server address, starting with https://.');
  }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !local) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Enter an HTTPS server address without credentials or query parameters.');
  }
  return url.toString().replace(/\/+$/, '');
}
