// Everything the app holds for one signed-in account on the server: the email settings,
// the inbox, the activity feed, and the email resolutions to send. It belongs to one
// credential generation: every call goes through a caller bound to it (as sync does), so
// once the account signs out or another signs in, nothing more is sent in its name and a
// late answer is dropped. The app replaces it at that boundary, and the screens start empty.

import type { Account, Credentials } from './auth';
import type { Runner } from './db/oplog';
import { StaleSessionError } from './net';
import {
  Remote, callerFor, unavailable,
  type ActivityItem, type GmailConfirmation, type Settings, type UnparsedEmail,
} from './remote';
import { Resolutions, type StoredResolution } from './resolutions';

export const NOT_AVAILABLE = 'Email ingestion isn’t available on this server yet.';

export interface AccountView {
  inboundAddress: string | null;
  settings: Settings | null;
  // Shown instead of the email settings when the server does not have them (yet).
  settingsNote: string | null;
  confirmations: GmailConfirmation[];
  emails: UnparsedEmail[];
  emailsNote: string | null;
  // Where the inbox continues (emails and Gmail confirmations share it), or null.
  inboxMore: string | null;
  activity: ActivityItem[];
  activityNote: string | null;
  activityMore: string | null;
  failedResolutions: StoredResolution[];
}

export const EMPTY_VIEW: AccountView = {
  inboundAddress: null, settings: null, settingsNote: null, confirmations: [], emails: [], emailsNote: null,
  inboxMore: null, activity: [], activityNote: null, activityMore: null, failedResolutions: [],
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Appends `next` to `list`, skipping keys already there.
function merged<T>(list: T[], next: T[], key: (item: T) => string, skip: Set<string> = new Set()): T[] {
  const seen = new Set(list.map(key));
  return [...list, ...next.filter((item) => !seen.has(key(item)) && !skip.has(key(item)))];
}

export class AccountData {
  readonly credentials: Credentials;
  readonly remote: Remote;
  // This ledger's queue of email resolutions. Read and changed only once the ledger is
  // confirmed to be this account's (`bind`): before that it may be another account's.
  private readonly resolutions: Resolutions;
  private current: AccountView = EMPTY_VIEW;
  private closed = false;
  // Sync has started for this account, so the ledger is confirmed to be its own. Until then
  // its resolutions are neither shown, sent, retried nor dismissed.
  private bound = false;
  private readonly listeners = new Set<(view: AccountView) => void>();

  constructor(account: Pick<Account, 'callAs'>, credentials: Credentials, run: Runner) {
    this.credentials = credentials;
    this.remote = new Remote(callerFor(account, credentials));
    this.resolutions = new Resolutions(run, this.remote);
  }

  get view(): AccountView {
    return this.current;
  }

  subscribe(listener: (view: AccountView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // The account signed out, another signed in, or the ledger was erased. Work still running
  // stops at its next call and changes nothing here.
  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  // Sync has started for this account, so this ledger's resolutions are its own: they are
  // shown, and the emails they resolve are hidden from the inbox.
  // Resolves once they are shown; the app does not wait for it.
  async bind(): Promise<void> {
    if (this.bound || this.closed) return;
    this.bound = true;
    try {
      const resolving = await this.resolving();
      this.update((view) => ({ emails: view.emails.filter(({ fingerprint }) => !resolving.has(fingerprint)) }));
      await this.loadResolutions();
    } catch {
      // Shown at the next load.
    }
  }

  get isBound(): boolean {
    return this.bound;
  }

  private update(patch: Partial<AccountView> | ((view: AccountView) => Partial<AccountView>)): void {
    if (this.closed) return;
    this.current = { ...this.current, ...(typeof patch === 'function' ? patch(this.current) : patch) };
    for (const listener of this.listeners) listener(this.current);
  }

  // Runs `work` for this account; a result that arrives after the switch is dropped.
  private async guarded<T>(work: () => Promise<T>): Promise<T | undefined> {
    if (this.closed) return undefined;
    try {
      const result = await work();
      return this.closed ? undefined : result;
    } catch (error) {
      if (error instanceof StaleSessionError || this.closed) return undefined;
      throw error;
    }
  }

  // This ledger's resolutions, once it is confirmed to be this account's; none before.
  private async owned(): Promise<StoredResolution[]> {
    if (!this.bound || this.closed) return [];
    return this.resolutions.all();
  }

  private async resolving(): Promise<Set<string>> {
    return new Set((await this.owned().catch(() => [])).map(({ fingerprint }) => fingerprint));
  }

  // The first page of everything, as a screen that shows it opens.
  async load(): Promise<void> {
    if (this.closed) return;
    const [address, settings, inbox, items] = await Promise.allSettled([
      this.remote.inboundAddress(), this.remote.settings(), this.remote.inbox(), this.remote.activity(),
    ]);
    const failed = await this.owned().catch(() => []);
    const resolving = new Set(failed.map(({ fingerprint }) => fingerprint));
    if (this.closed) return;
    const note = (result: PromiseSettledResult<unknown>) => (result.status === 'rejected'
      ? unavailable(result.reason) ? NOT_AVAILABLE : message(result.reason) : null);
    this.update({
      inboundAddress: address.status === 'fulfilled' ? address.value : null,
      settings: settings.status === 'fulfilled' ? settings.value : null,
      settingsNote: note(settings),
      // Emails filled in here are hidden until the server has them as done.
      confirmations: inbox.status === 'fulfilled' ? inbox.value.gmail_confirmations : [],
      emails: inbox.status === 'fulfilled' ? inbox.value.emails.filter((email) => !resolving.has(email.fingerprint)) : [],
      emailsNote: inbox.status === 'rejected' && !unavailable(inbox.reason) ? note(inbox) : null,
      inboxMore: inbox.status === 'fulfilled' ? inbox.value.next_cursor : null,
      activity: items.status === 'fulfilled' ? items.value.items : [],
      activityNote: items.status === 'rejected' && !unavailable(items.reason) ? note(items) : null,
      activityMore: items.status === 'fulfilled' ? items.value.next_cursor : null,
      failedResolutions: failed.filter((resolution) => resolution.state === 'failed'),
    });
  }

  // The next pages of the inbox: its emails and its Gmail confirmations alike.
  async moreInbox(): Promise<void> {
    const cursor = this.current.inboxMore;
    if (!cursor) return;
    const page = await this.guarded(() => this.remote.inbox(cursor));
    if (!page) return;
    const resolving = await this.resolving();
    this.update((view) => ({
      emails: merged(view.emails, page.emails, ({ fingerprint }) => fingerprint, resolving),
      confirmations: merged(view.confirmations, page.gmail_confirmations, ({ fingerprint }) => fingerprint),
      inboxMore: page.next_cursor,
    }));
  }

  async moreActivity(): Promise<void> {
    const cursor = this.current.activityMore;
    if (!cursor) return;
    const page = await this.guarded(() => this.remote.activity(cursor));
    if (!page) return;
    this.update((view) => ({ activity: merged(view.activity, page.items, ({ id }) => id), activityMore: page.next_cursor }));
  }

  // Sends the resolutions whose entries the server now has, then shows the ones it refused.
  async flushResolutions(): Promise<void> {
    if (!this.bound || this.closed) return;
    await this.guarded(() => this.resolutions.flush());
    await this.loadResolutions();
  }

  async loadResolutions(): Promise<void> {
    const all = await this.guarded(() => this.owned());
    if (all) this.update({ failedResolutions: all.filter((resolution) => resolution.state === 'failed') });
  }

  // Review's Try again: sends a refused resolution again. Nothing before the ledger is bound.
  async retryResolution(fingerprint: string): Promise<void> {
    if (!this.bound || this.closed) return;
    await this.resolutions.retry(fingerprint);
    await this.flushResolutions();
  }

  // Review's Show the email again: stops trying; the email is back in the inbox. Nothing
  // before the ledger is bound.
  async dismissResolution(fingerprint: string): Promise<void> {
    if (!this.bound || this.closed) return;
    await this.resolutions.dismiss(fingerprint);
    await this.load();
  }

  // Local edits of what is shown, after a call that changed it on the server.
  forgetEmail(fingerprint: string): void {
    this.update((view) => ({ emails: view.emails.filter((item) => item.fingerprint !== fingerprint) }));
  }

  forgetConfirmation(fingerprint: string): void {
    this.update((view) => ({ confirmations: view.confirmations.filter((item) => item.fingerprint !== fingerprint) }));
  }

  showSettings(patch: Partial<Settings>): void {
    this.update((view) => ({ settings: view.settings ? { ...view.settings, ...patch } : view.settings }));
  }

  showAddress(address: string): void {
    this.update({ inboundAddress: address });
  }

  // Runs a call for this account (dismiss, reparse, settings). After a switch it does
  // nothing and returns undefined.
  call<T>(work: (remote: Remote) => Promise<T>): Promise<T | undefined> {
    return this.guarded(() => work(this.remote));
  }
}
