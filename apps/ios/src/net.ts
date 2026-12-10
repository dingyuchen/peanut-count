// JSON over HTTP for the edge API, with the C2 error envelope
// (`{ "error": { "code", "message" } }`). The fetch function is passed in: the app uses
// expo/fetch, and tests use an in-memory server.

export interface FetchResponse {
  status: number;
  ok: boolean;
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

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// The server could not be reached (offline, DNS, TLS, timeout).
export class NetworkError extends Error {}

const TIMEOUT_MS = 20000;

export async function request<T>(fetch: Fetch, server: string, path: string, { method = 'GET', body, token }: {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string;
} = {}): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: FetchResponse;
  try {
    response = await fetch(`${server}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    throw new NetworkError(controller.signal.aborted ? 'The server did not respond in time.'
      : `Could not reach the server. ${error instanceof Error ? error.message : ''}`.trim());
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: { code?: unknown; message?: unknown } } | null;
    const code = typeof payload?.error?.code === 'string' ? payload.error.code : 'http_error';
    const message = typeof payload?.error?.message === 'string' ? payload.error.message : `Server returned HTTP ${response.status}.`;
    throw new HttpError(response.status, code, message);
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
