// The edge API beyond auth: sync (C2), the account's inbound address, and the email
// ingestion and matcher endpoints.
//
// TODO(M4, M5): the inbox, settings and activity endpoints are not in the edge yet. The
// shapes below are what this client sends and expects; the M4/M5 handoffs should confirm
// or correct them. Until they exist the server answers 404, which the screens show as
// "not available on this server" instead of an error.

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

export interface UnparsedEmail {
  fingerprint: string;
  received_at: string;
  sender: string;
  subject: string | null;
  snippet: string;
}

export interface GmailConfirmation {
  received_at: string;
  code: string | null;
  link: string | null;
}

export interface Inbox {
  emails: UnparsedEmail[];
  gmail_confirmations: GmailConfirmation[];
}

export interface ActivityItem {
  id: string;
  kind: 'auto_merge' | 'auto_categorize';
  at: string;
  directive_id: string;
  summary: string;
  // The op that undoes it, queued through the outbox like any other edit.
  undo: Op | null;
}

// Fields the user filled in for an unparsed email. Sent so the server can mark the
// email resolved (and, with the user's opt-in, keep it as a labelled example).
export interface Resolution {
  op_id: string;
  date: string;
  amount: string;
  currency: string;
  merchant: string;
  account: string;
  category: string;
}

// An endpoint this server does not have yet.
export const unavailable = (error: unknown): boolean => error instanceof HttpError && (error.status === 404 || error.status === 501);

export class Remote {
  private readonly account: Account;

  constructor(account: Account) {
    this.account = account;
  }

  inboundAddress(): Promise<string> {
    return this.account.call<{ inbound_address: string }>('/v1/me').then((me) => me.inbound_address);
  }

  rotateInboundAddress(): Promise<string> {
    return this.account.call<{ inbound_address: string }>('/v1/me/inbound/rotate', { method: 'POST' })
      .then((me) => me.inbound_address);
  }

  async settings(): Promise<Settings> {
    const value = await this.account.call<Partial<Settings>>('/v1/settings');
    return {
      auto_merge: value.auto_merge ?? true,
      allowed_senders: value.allowed_senders ?? [],
      account_hints: value.account_hints ?? [],
      category_rules: value.category_rules ?? [],
    };
  }

  setAutoMerge(enabled: boolean): Promise<void> {
    return this.account.call('/v1/settings', { method: 'PATCH', body: { auto_merge: enabled } });
  }

  // Each list is replaced whole.
  setAllowedSenders(domains: string[]): Promise<void> {
    return this.account.call('/v1/settings/allowed_senders', { method: 'PUT', body: { allowed_senders: domains } });
  }

  setAccountHints(hints: AccountHint[]): Promise<void> {
    return this.account.call('/v1/settings/account_hints', { method: 'PUT', body: { account_hints: hints } });
  }

  setCategoryRules(rules: CategoryRule[]): Promise<void> {
    return this.account.call('/v1/settings/category_rules', { method: 'PUT', body: { category_rules: rules } });
  }

  inbox(): Promise<Inbox> {
    return this.account.call<Partial<Inbox>>('/v1/inbox').then((value) => ({
      emails: value.emails ?? [], gmail_confirmations: value.gmail_confirmations ?? [],
    }));
  }

  resolveEmail(fingerprint: string, resolution: Resolution): Promise<void> {
    return this.account.call(`/v1/inbox/${encodeURIComponent(fingerprint)}/resolve`, { method: 'POST', body: resolution });
  }

  dismissEmail(fingerprint: string): Promise<void> {
    return this.account.call(`/v1/inbox/${encodeURIComponent(fingerprint)}/dismiss`, { method: 'POST' });
  }

  activity(): Promise<ActivityItem[]> {
    return this.account.call<{ items?: ActivityItem[] }>('/v1/activity').then((value) => value.items ?? []);
  }
}
