// The edge API beyond auth: sync (C2), the account's inbound address, and the inbox,
// settings and activity endpoints (C4). A server without C4 answers 404, which the screens
// show as "not available on this server" instead of an error.

import type { Account, Credentials } from './auth';
import type { ResolutionFields } from './db/schema';
import { HttpError } from './net';
import type { Op } from './ops';
import type { PullPage, PushRequest, PushResponse, Transport } from './sync/engine';

// Sync for one credential generation: once that account signs out or another signs in,
// every request fails with StaleSessionError before it is sent, and a late answer is
// dropped, so one account's outbox never travels with another account's token.
export class HttpTransport implements Transport {
  readonly deviceId: string;
  readonly credentials: Credentials;
  private readonly account: Pick<Account, 'callAs'>;

  constructor(account: Pick<Account, 'callAs'>, credentials: Credentials) {
    this.account = account;
    this.credentials = credentials;
    this.deviceId = credentials.deviceId;
  }

  pull(since: number, limit: number, signal?: AbortSignal): Promise<PullPage> {
    return this.account.callAs<PullPage>(this.credentials.generation, `/v1/sync?since=${since}&limit=${limit}`, { signal });
  }

  push(body: PushRequest, signal?: AbortSignal): Promise<PushResponse> {
    return this.account.callAs<PushResponse>(this.credentials.generation, '/v1/sync', { method: 'POST', body, signal });
  }
}

export interface AccountHint {
  bank: string;
  card_last4: string;
  account: string;
}

export interface CategoryRule {
  id: string;
  priority: number;
  // Text matched against the merchant.
  match: string;
  account: string;
}

export interface Settings {
  auto_merge: boolean;
  allowed_senders: string[];
  account_hints: AccountHint[];
  category_rules: CategoryRule[];
}

// An inbox email the server could not turn into an entry on its own.
export interface UnparsedEmail {
  fingerprint: string;
  received_at: string;
  sender: string;
  subject: string | null;
  snippet: string;
  // Open items are `needs_review`.
  status: string;
  review_reason?: string | null;
}

export interface GmailConfirmation {
  fingerprint: string;
  received_at: string;
  code?: string | null;
  link?: string | null;
}

export interface Inbox {
  emails: UnparsedEmail[];
  gmail_confirmations: GmailConfirmation[];
  // Where to continue when there are more pages than one load follows.
  next_cursor: string | null;
}

export interface ActivityItem {
  id: string;
  kind: string;
  summary: string;
  created_at: string;
  // The op that undoes it, queued through the outbox like any other edit.
  undo?: Op | null;
}

// Fields the user filled in for an unparsed email. Sent so the server can mark the
// email resolved (and, with the user's opt-in, keep it as a labelled example).
export interface Resolution extends ResolutionFields {
  op_id: string;
}

export interface ActivityPage {
  items: ActivityItem[];
  next_cursor: string | null;
}

// The server sent a page cursor it had already sent: following it would loop.
export class RepeatedCursorError extends Error {
  constructor() {
    super('The server sent the same page twice. Try again later.');
  }
}

// What Remote needs from the signed-in account (Account.call).
// API calls for one credential generation, as HttpTransport makes them: once that account
// signs out or another signs in, a call fails with StaleSessionError before it is sent, and
// a late answer is dropped.
export function callerFor(account: Pick<Account, 'callAs'>, credentials: Credentials): Caller {
  return { call: (path, options) => account.callAs(credentials.generation, path, options) };
}

export interface Caller {
  call<T>(path: string, options?: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal }): Promise<T>;
}

// Pages followed in one load. Past them, the result carries a cursor to load more.
const MAX_PAGES = 20;

// An endpoint this server does not have yet.
export const unavailable = (error: unknown): boolean => error instanceof HttpError && (error.status === 404 || error.status === 501);

export class Remote {
  private readonly account: Caller;

  constructor(account: Caller) {
    this.account = account;
  }

  inboundAddress(): Promise<string> {
    return this.account.call<{ inbound_address: string }>('/v1/me').then((me) => me.inbound_address);
  }

  rotateInboundAddress(): Promise<string> {
    return this.account.call<{ inbound_address: string }>('/v1/me/inbound/rotate', { method: 'POST' })
      .then((me) => me.inbound_address);
  }

  settings(): Promise<Settings> {
    return this.account.call<Settings>('/v1/settings');
  }

  setAutoMerge(enabled: boolean): Promise<void> {
    return this.account.call('/v1/settings', { method: 'PATCH', body: { auto_merge: enabled } });
  }

  // Each list is replaced whole; the server returns the list it stored.
  setAllowedSenders(domains: string[]): Promise<string[]> {
    return this.account.call<{ allowed_senders: string[] }>('/v1/settings/allowed_senders',
      { method: 'PUT', body: { allowed_senders: domains } }).then((value) => value.allowed_senders);
  }

  setAccountHints(hints: AccountHint[]): Promise<AccountHint[]> {
    return this.account.call<{ account_hints: AccountHint[] }>('/v1/settings/account_hints',
      { method: 'PUT', body: { account_hints: hints } }).then((value) => value.account_hints);
  }

  setCategoryRules(rules: CategoryRule[]): Promise<CategoryRule[]> {
    return this.account.call<{ category_rules: CategoryRule[] }>('/v1/settings/category_rules',
      { method: 'PUT', body: { category_rules: rules } }).then((value) => value.category_rules);
  }

  // Open inbox items, page by page from `cursor` (the first page when null). Stops after
  // MAX_PAGES pages; `next_cursor` is then where to continue.
  async inbox(cursor: string | null = null): Promise<Inbox> {
    const inbox: Inbox = { emails: [], gmail_confirmations: [], next_cursor: null };
    inbox.next_cursor = await this.pages<{ emails?: UnparsedEmail[]; gmail_confirmations?: GmailConfirmation[]; next_cursor?: string | null }>('/v1/inbox?limit=200', cursor, (page) => {
      inbox.emails.push(...(page.emails ?? []));
      inbox.gmail_confirmations.push(...(page.gmail_confirmations ?? []));
    });
    return inbox;
  }

  // Marks an email resolved by the entry `op_id`. The op must already be on the server,
  // otherwise this fails with 409 stale_target (see Resolutions).
  resolveEmail(fingerprint: string, resolution: Resolution): Promise<void> {
    return this.account.call(`/v1/inbox/${encodeURIComponent(fingerprint)}/resolve`, { method: 'POST', body: resolution });
  }

  // Ignores an email, or clears a Gmail confirmation.
  dismissEmail(fingerprint: string): Promise<void> {
    return this.account.call(`/v1/inbox/${encodeURIComponent(fingerprint)}/dismiss`, { method: 'POST' });
  }

  // Parses the stored email again with the current settings. 404 when no raw copy is kept.
  reparseEmail(fingerprint: string): Promise<{ status: string }> {
    return this.account.call(`/v1/inbox/${encodeURIComponent(fingerprint)}/reparse`, { method: 'POST' });
  }

  async activity(cursor: string | null = null): Promise<ActivityPage> {
    const result: ActivityPage = { items: [], next_cursor: null };
    result.next_cursor = await this.pages<{ items?: ActivityItem[]; next_cursor?: string | null }>('/v1/activity', cursor,
      (page) => { result.items.push(...(page.items ?? [])); });
    return result;
  }

  // Follows next_cursor from `start`. Returns the cursor to continue from, or null after
  // the last page. A cursor the server already sent would repeat pages: that is an error,
  // not the end of the list.
  private async pages<T extends { next_cursor?: string | null }>(path: string, start: string | null, take: (page: T) => void): Promise<string | null> {
    const seen = new Set<string>();
    let cursor = start;
    if (cursor) seen.add(cursor);
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const separator = path.includes('?') ? '&' : '?';
      const value: T = await this.account.call<T>(cursor ? `${path}${separator}cursor=${encodeURIComponent(cursor)}` : path);
      const next = value.next_cursor ?? null;
      if (next !== null && seen.has(next)) throw new RepeatedCursorError();
      take(value);
      if (next === null) return null;
      seen.add(next);
      cursor = next;
    }
    return cursor;
  }
}
