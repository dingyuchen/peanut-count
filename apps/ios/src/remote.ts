// The edge API beyond auth: sync (C2), the account's inbound address, and the inbox,
// settings and activity endpoints (C4). A server without C4 answers 404, which the screens
// show as "not available on this server" instead of an error.

import type { Account } from './auth';
import { HttpError } from './net';
import type { Op } from './ops';
import type { PullPage, PushRequest, PushResponse, Transport } from './sync/engine';

export class HttpTransport implements Transport {
  readonly deviceId: string;
  private readonly account: Account;

  constructor(account: Account, deviceId: string) {
    this.account = account;
    this.deviceId = deviceId;
  }

  pull(since: number, limit: number): Promise<PullPage> {
    return this.account.call<PullPage>(`/v1/sync?since=${since}&limit=${limit}`);
  }

  push(body: PushRequest): Promise<PushResponse> {
    return this.account.call<PushResponse>('/v1/sync', { method: 'POST', body });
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
export interface Resolution {
  op_id: string;
  date?: string;
  amount?: string;
  currency?: string;
  merchant?: string;
  account?: string;
  category?: string;
}

// What Remote needs from the signed-in account (Account.call).
export interface Caller {
  call<T>(path: string, options?: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown }): Promise<T>;
}

// Pages followed before giving up, so a server bug can't loop forever.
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

  // Every open inbox item, page by page.
  async inbox(): Promise<Inbox> {
    const inbox: Inbox = { emails: [], gmail_confirmations: [] };
    await this.pages<{ emails?: UnparsedEmail[]; gmail_confirmations?: GmailConfirmation[]; next_cursor?: string | null }>('/v1/inbox?limit=200', (page) => {
      inbox.emails.push(...(page.emails ?? []));
      inbox.gmail_confirmations.push(...(page.gmail_confirmations ?? []));
    });
    return inbox;
  }

  // Marks an email resolved by the entry `op_id`. The op must already be on the server,
  // otherwise this fails with 409 stale_target (see ResolutionQueue).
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

  async activity(): Promise<ActivityItem[]> {
    const items: ActivityItem[] = [];
    await this.pages<{ items?: ActivityItem[]; next_cursor?: string | null }>('/v1/activity', (page) => { items.push(...(page.items ?? [])); });
    return items;
  }

  private async pages<T extends { next_cursor?: string | null }>(path: string, take: (page: T) => void): Promise<void> {
    let cursor: string | null | undefined = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const separator = path.includes('?') ? '&' : '?';
      const value: T = await this.account.call<T>(cursor ? `${path}${separator}cursor=${encodeURIComponent(cursor)}` : path);
      take(value);
      cursor = value.next_cursor;
      if (!cursor) return;
    }
  }
}

// Email resolutions waiting for their entry to reach the server. C4's resolve answers
// 409 stale_target until the entry's op is synced, so a filled-in email is resolved after
// the sync that pushes it, and kept across restarts until then.
export interface Store {
  get(): Promise<string | undefined>;
  set(value: string | null): Promise<void>;
}

export class ResolutionQueue {
  private readonly store: Store;
  private readonly remote: Pick<Remote, 'resolveEmail'>;
  private flushing: Promise<void> | null = null;

  constructor(store: Store, remote: Pick<Remote, 'resolveEmail'>) {
    this.store = store;
    this.remote = remote;
  }

  async waiting(): Promise<Record<string, Resolution>> {
    const value = await this.store.get();
    return value ? JSON.parse(value) as Record<string, Resolution> : {};
  }

  async add(fingerprint: string, resolution: Resolution): Promise<void> {
    await this.store.set(JSON.stringify({ ...(await this.waiting()), [fingerprint]: resolution }));
  }

  // Sends each resolution whose op is synced. A 409 (not there yet) or a network failure
  // keeps it for the next sync; any other refusal drops it, since retrying can't help.
  flush(synced: (opId: string) => Promise<boolean>): Promise<void> {
    this.flushing ??= this.send(synced).finally(() => { this.flushing = null; });
    return this.flushing;
  }

  private async send(synced: (opId: string) => Promise<boolean>): Promise<void> {
    const waiting = await this.waiting();
    const done: string[] = [];
    for (const [fingerprint, resolution] of Object.entries(waiting)) {
      if (!(await synced(resolution.op_id))) continue;
      try {
        await this.remote.resolveEmail(fingerprint, resolution);
        done.push(fingerprint);
      } catch (error) {
        if (error instanceof HttpError && error.status !== 409 && error.status < 500) done.push(fingerprint);
      }
    }
    if (!done.length) return;
    const rest = await this.waiting();
    for (const fingerprint of done) delete rest[fingerprint];
    await this.store.set(Object.keys(rest).length ? JSON.stringify(rest) : null);
  }
}
