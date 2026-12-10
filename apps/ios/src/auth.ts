// Sign-in with passkeys or an emailed magic link, and the session that authorizes sync
// (services/edge/src/auth.ts, CONTRACTS C2 amendments).
//
// - Magic links are PKCE-bound: the app keeps a random verifier in the Keychain, sends
//   its SHA-256 as `code_challenge`, and sends the verifier back with the link's token.
//   A link forwarded to someone else signs nobody in.
// - Access tokens last 15 minutes. Each refresh returns a new refresh token, which is
//   stored before it is used. A 401 on refresh means the session family was revoked:
//   the user must sign in again. Their ledger stays on the device.

import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { HttpError, request, serverUrl, type Fetch } from './net';

export interface Session {
  server: string;
  userId: string;
  deviceId: string;
  email?: string;
  accessToken: string;
  // Milliseconds since the epoch.
  accessExpiresAt: number;
  refreshToken: string;
}

interface PendingLink {
  server: string;
  email: string;
  verifier: string;
  requestedAt: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  device_id: string;
  user_id: string;
  email?: string;
}

// The native passkey module (modules/passkey): JSON options in, JSON credential out, in
// the WebAuthn JSON forms that @simplewebauthn/server produces and verifies.
export interface Passkeys {
  register(options: string): Promise<string>;
  authenticate(options: string): Promise<string>;
}

export class SignedOutError extends Error {
  constructor(message = 'Your session has ended. Sign in again to keep syncing.') {
    super(message);
  }
}

const SESSION_ITEM = 'peanut.session';
const LINK_ITEM = 'peanut.magic-link';
const DEVICE_ITEM = 'peanut.device';
const keychain: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };
// A magic link lives 15 minutes on the server.
const LINK_TTL_MS = 15 * 60 * 1000;
// Refresh this long before the access token expires.
const REFRESH_MARGIN_MS = 60 * 1000;

const base64url = (base64: string): string => base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function bytesToBase64url(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const chunk = (bytes[index] << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);
    const chars = index + 2 < bytes.length ? 4 : index + 1 < bytes.length ? 3 : 2;
    for (let position = 0; position < chars; position++) out += alphabet[(chunk >> (18 - 6 * position)) & 63];
  }
  return out;
}

// A 43-character verifier (32 random bytes) and its S256 challenge.
export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = bytesToBase64url(Crypto.getRandomBytes(32));
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 });
  return { verifier, challenge: base64url(digest) };
}

// The token in a magic link: `https://<app domain>/v1/auth/magic/verify#token=<token>`.
export function linkToken(link: string): string | null {
  const hash = link.trim().split('#')[1];
  if (!hash) return null;
  const token = hash.split('&').map((part) => part.split('=')).find(([key]) => key === 'token')?.[1];
  return token ? decodeURIComponent(token) : null;
}

export const isMagicLink = (url: string): boolean => /\/v1\/auth\/magic\/verify#/.test(url) && linkToken(url) !== null;

export class Account {
  private readonly fetch: Fetch;
  private readonly passkeys: Passkeys | null;
  private readonly now: () => number;
  private current: Session | null = null;
  private refreshing: Promise<Session> | null = null;
  private readonly listeners = new Set<(session: Session | null) => void>();

  constructor(fetch: Fetch, passkeys: Passkeys | null, now: () => number = Date.now) {
    this.fetch = fetch;
    this.passkeys = passkeys;
    this.now = now;
  }

  get session(): Session | null {
    return this.current;
  }

  subscribe(listener: (session: Session | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<Session | null> {
    const stored = await SecureStore.getItemAsync(SESSION_ITEM, keychain);
    this.current = stored ? JSON.parse(stored) as Session : null;
    return this.current;
  }

  // This device's id, created once. It is the op-log author of everything it pushes.
  async deviceId(): Promise<string> {
    const stored = await SecureStore.getItemAsync(DEVICE_ITEM, keychain);
    if (stored) return stored;
    const id = Crypto.randomUUID();
    await SecureStore.setItemAsync(DEVICE_ITEM, id, keychain);
    return id;
  }

  private async save(session: Session | null): Promise<void> {
    if (session) await SecureStore.setItemAsync(SESSION_ITEM, JSON.stringify(session), keychain);
    else await SecureStore.deleteItemAsync(SESSION_ITEM, keychain);
    this.current = session;
    for (const listener of this.listeners) listener(session);
  }

  private async started(server: string, tokens: TokenResponse, email?: string): Promise<Session> {
    const session: Session = {
      server, userId: tokens.user_id, deviceId: tokens.device_id, email: tokens.email ?? email,
      accessToken: tokens.access_token, accessExpiresAt: this.now() + tokens.expires_in * 1000, refreshToken: tokens.refresh_token,
    };
    await this.save(session);
    return session;
  }

  // Emails a sign-in link. The verifier stays in the Keychain until the link comes back.
  async requestMagicLink(address: string, email: string): Promise<void> {
    const server = serverUrl(address);
    const { verifier, challenge } = await pkcePair();
    await request(this.fetch, server, '/v1/auth/magic/request', { method: 'POST', body: { email: email.trim(), code_challenge: challenge } });
    const pending: PendingLink = { server, email: email.trim().toLowerCase(), verifier, requestedAt: this.now() };
    await SecureStore.setItemAsync(LINK_ITEM, JSON.stringify(pending), keychain);
  }

  async pendingLink(): Promise<{ server: string; email: string } | null> {
    const stored = await SecureStore.getItemAsync(LINK_ITEM, keychain);
    if (!stored) return null;
    const pending = JSON.parse(stored) as PendingLink;
    return this.now() - pending.requestedAt > LINK_TTL_MS ? null : { server: pending.server, email: pending.email };
  }

  // Signs in with the link from the email, opened as a universal link or pasted.
  async completeMagicLink(link: string): Promise<Session> {
    const token = linkToken(link);
    if (!token) throw new Error('This is not a Peanut Count sign-in link.');
    const stored = await SecureStore.getItemAsync(LINK_ITEM, keychain);
    const pending = stored ? JSON.parse(stored) as PendingLink : null;
    if (!pending) throw new Error('Request a new sign-in link on this iPhone, then open the newest email.');
    const tokens = await request<TokenResponse>(this.fetch, pending.server, '/v1/auth/magic/verify', {
      method: 'POST', body: { token, verifier: pending.verifier, device_id: await this.deviceId() },
    }).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 401) {
        throw new Error('This link has expired or was already used. Request a new one.');
      }
      throw error;
    });
    await SecureStore.deleteItemAsync(LINK_ITEM, keychain);
    return this.started(pending.server, tokens, pending.email);
  }

  // Creates an account with a new passkey.
  async passkeySignUp(address: string): Promise<Session> {
    const passkeys = this.requirePasskeys();
    const server = serverUrl(address);
    const { challenge_id, options } = await request<{ challenge_id: string; options: unknown }>(this.fetch, server,
      '/v1/auth/passkey/register/options', { method: 'POST', body: { device_id: await this.deviceId() } });
    const response = JSON.parse(await passkeys.register(JSON.stringify(options))) as unknown;
    const tokens = await request<TokenResponse>(this.fetch, server, '/v1/auth/passkey/register/verify',
      { method: 'POST', body: { challenge_id, response } });
    return this.started(server, tokens);
  }

  async passkeySignIn(address: string): Promise<Session> {
    const passkeys = this.requirePasskeys();
    const server = serverUrl(address);
    const { challenge_id, options } = await request<{ challenge_id: string; options: unknown }>(this.fetch, server,
      '/v1/auth/passkey/login/options', { method: 'POST', body: { device_id: await this.deviceId() } });
    const response = JSON.parse(await passkeys.authenticate(JSON.stringify(options))) as unknown;
    const tokens = await request<TokenResponse>(this.fetch, server, '/v1/auth/passkey/login/verify',
      { method: 'POST', body: { challenge_id, response } });
    return this.started(server, tokens);
  }

  // Adds a passkey to the signed-in account (for example after a magic-link sign-in).
  async addPasskey(): Promise<void> {
    const passkeys = this.requirePasskeys();
    const session = this.requireSession();
    const { challenge_id, options } = await this.call<{ challenge_id: string; options: unknown }>('/v1/auth/passkey/register/options',
      { method: 'POST', body: { device_id: session.deviceId } });
    const response = JSON.parse(await passkeys.register(JSON.stringify(options))) as unknown;
    const tokens = await this.call<TokenResponse>('/v1/auth/passkey/register/verify', { method: 'POST', body: { challenge_id, response } });
    await this.started(session.server, tokens, session.email);
  }

  private requirePasskeys(): Passkeys {
    if (!this.passkeys) throw new Error('Passkeys are not available on this device. Use an email link instead.');
    return this.passkeys;
  }

  private requireSession(): Session {
    if (!this.current) throw new SignedOutError('Sign in to sync.');
    return this.current;
  }

  // A valid access token, refreshed when it is about to expire. Concurrent callers
  // share one refresh, so a rotated refresh token is never presented twice.
  async accessToken(force = false): Promise<string> {
    const session = this.requireSession();
    if (!force && session.accessExpiresAt - REFRESH_MARGIN_MS > this.now()) return session.accessToken;
    this.refreshing ??= this.refresh(session).finally(() => { this.refreshing = null; });
    return (await this.refreshing).accessToken;
  }

  private async refresh(session: Session): Promise<Session> {
    let tokens: TokenResponse;
    try {
      tokens = await request<TokenResponse>(this.fetch, session.server, '/v1/auth/refresh',
        { method: 'POST', body: { refresh_token: session.refreshToken } });
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        await this.save(null);
        throw new SignedOutError();
      }
      throw error;
    }
    return this.started(session.server, tokens, session.email);
  }

  // An authorized API call. A 401 gets one forced refresh and retry; a second 401 or a
  // device mismatch ends the session.
  async call<T>(path: string, options: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown } = {}): Promise<T> {
    const session = this.requireSession();
    const attempt = async (force: boolean) => request<T>(this.fetch, session.server, path, { ...options, token: await this.accessToken(force) });
    try {
      return await attempt(false);
    } catch (error) {
      if (!(error instanceof HttpError) || (error.status !== 401 && error.code !== 'device_mismatch')) throw error;
      if (error.status === 401) {
        try {
          return await attempt(true);
        } catch (retry) {
          if (!(retry instanceof HttpError) || retry.status !== 401) throw retry;
        }
      }
      await this.save(null);
      throw new SignedOutError();
    }
  }

  // Forgets the session on this device. The ledger stays, and so does the server's copy.
  async signOut(): Promise<void> {
    await this.save(null);
  }
}
