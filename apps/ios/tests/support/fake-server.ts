// An in-memory server for the sync protocol (CONTRACTS C2 and its amendments) and the
// auth endpoints the app uses, to test the client without the edge. Ops are checked
// with the client's own rules plus an optional `reject` hook that stands in for rules
// only the core enforces. With `matcher` on, creates go through the real matcher in the
// core's WASM build, as the ledger Durable Object runs it (OPS.md "Matcher"): an automatic
// merge is committed right after its create, authored by `system`, and a create that may
// duplicate another is stored as a hinted draft.

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { CoreError, createCore } from '@peanut/core-wasm';
import { LedgerState } from '../../src/ledger/state.ts';
import { HttpError, NetworkError, type Fetch, type FetchResponse } from '../../src/net.ts';
import { OpError, createOp, openEntry, readOp, transaction, type Op } from '../../src/ops.ts';
import type { PullPage, PushRequest, PushResponse, Transport } from '../../src/sync/engine.ts';

export interface Committed {
  seq: number;
  op_id: string;
  author: string;
  body: Op;
}

const require = createRequire(import.meta.url);
const core = createCore(new WebAssembly.Module(readFileSync(require.resolve('@peanut/core-wasm/peanut_core.wasm'))));

interface Applied {
  body: unknown;
  alias_changes: { pattern: string; alias: { payee: string; account: string | null } | null }[];
}

export class FakeServer {
  readonly log: Committed[] = [];
  private state = new LedgerState();
  online = true;
  matcher = true;
  maxOps = 500;
  maxBytes = 2 * 1024 * 1024;
  // Commit the next N pushes but lose their responses, as when the network drops.
  loseResponses = 0;
  reject: ((op: Op) => { code: string; reason: string } | null) | null = null;
  readonly pushes: PushRequest[] = [];
  pulls = 0;
  now = Date.now();
  private readonly aliases = new Map<string, { payee: string; account: string | null }>();

  constructor() {
    for (const account of ['Assets:Cash', 'Expenses:Uncategorized']) this.commit('system', randomUUID(), createOp(openEntry(account)));
  }

  get head(): number {
    return this.log.at(-1)?.seq ?? 0;
  }

  // Validates and appends one op. Throws OpError when it is rejected.
  commit(author: string, opId: string, body: unknown): Committed {
    const op = readOp(body);
    const veto = this.reject?.(op);
    if (veto) throw new OpError(veto.code as 'invariant', veto.reason);
    this.state.apply(opId, op, { check: true, pending: false });
    const committed = { seq: this.head + 1, op_id: opId, author, body: op };
    this.log.push(committed);
    return committed;
  }

  pull(since: number, limit: number): PullPage {
    this.pulls += 1;
    const ops = this.log.filter((op) => op.seq > since);
    return { ops: ops.slice(0, limit).map(({ seq, op_id, body }) => ({ seq, op_id, body })), head: this.head, more: ops.length > limit };
  }

  push(request: PushRequest): PushResponse {
    this.pushes.push(request);
    if (request.ops.length > this.maxOps || Buffer.byteLength(JSON.stringify(request)) > this.maxBytes) {
      throw new HttpError(413, 'too_large', 'Push at most 500 ops per request');
    }
    const accepted: PushResponse['accepted'] = [];
    const rejected: PushResponse['rejected'] = [];
    for (const { op_id, body } of request.ops) {
      const previous = this.log.find((op) => op.op_id === op_id);
      if (previous) {
        accepted.push({ op_id, seq: previous.seq, annotated_body: previous.body });
        continue;
      }
      try {
        const committed = this.commitWithMatcher(request.device_id, op_id, body);
        accepted.push({ op_id, seq: committed.seq, annotated_body: committed.body });
      } catch (error) {
        if (!(error instanceof OpError)) throw error;
        rejected.push({ op_id, code: error.code, reason: error.message });
      }
    }
    return { accepted, rejected, head: this.head };
  }

  // An email-sourced draft, as the email pipeline would commit it.
  ingestEmail({ date, merchant, amount, currency = 'SGD', account = 'Assets:Cash' }: {
    date: string; merchant: string; amount: string; currency?: string; account?: string;
  }): Committed {
    const entry = transaction({
      date, flag: '!', payee: merchant, narration: 'Card purchase', links: [`email-${randomUUID().slice(0, 8)}`],
      meta: { source: 'email', bank_merchant: merchant, kind: 'purchase' },
      postings: [
        { account, units: { number: `-${amount}`, currency } },
        { account: 'Expenses:Uncategorized', units: { number: amount, currency } },
      ],
    });
    return this.commitWithMatcher('email', randomUUID(), createOp(entry));
  }

  // The Durable Object's commit path: the core runs the matcher on the op and returns it as
  // stored, plus the automatic merge to commit after it, if any. The client's own rules
  // then check both, as every pull will.
  private commitWithMatcher(author: string, opId: string, body: unknown): Committed {
    if (!this.matcher) return this.commit(author, opId, body);
    let result: Applied & { merge?: Applied & { op_id: string } };
    try {
      result = core.call('ledger.apply', {
        ops: this.log.map(({ op_id, body }) => ({ op_id, body })), op: { op_id: opId, body },
        match: {
          source: author === 'email' ? 'email' : 'device', settings: { auto_merge: true }, merge_op_id: randomUUID(),
          merchant_aliases: [...this.aliases].map(([pattern, alias]) => ({ pattern, ...alias })),
        },
      });
    } catch (error) {
      if (error instanceof CoreError) throw new OpError(error.code as 'invariant', error.message);
      throw error;
    }
    const committed = this.commit(author, opId, result.body);
    this.learn(result);
    if (result.merge) {
      this.commit('system', result.merge.op_id, result.merge.body);
      this.learn(result.merge);
    }
    return committed;
  }

  private learn({ alias_changes }: Applied): void {
    for (const { pattern, alias } of alias_changes) {
      if (alias) this.aliases.set(pattern, alias);
      else this.aliases.delete(pattern);
    }
  }

  transport(deviceId: string): Transport {
    return {
      deviceId,
      pull: async (since, limit) => {
        if (!this.online) throw new NetworkError('offline');
        return this.pull(since, limit);
      },
      push: async (request) => {
        if (!this.online) throw new NetworkError('offline');
        const response = this.push(structuredClone(request));
        if (this.loseResponses > 0) {
          this.loseResponses -= 1;
          throw new NetworkError('connection lost');
        }
        return response;
      },
    };
  }

  // --- HTTP, for the auth and transport tests ---------------------------------------

  private readonly sessions = new Map<string, { user: string; device: string; family: string; rotated: boolean; revoked: boolean }>();
  private readonly access = new Map<string, { user: string; device: string; expires: number }>();
  private readonly links = new Map<string, { email: string; challenge: string; used: boolean }>();
  readonly sent: { email: string; link: string }[] = [];
  readonly requests: { method: string; path: string; body: unknown }[] = [];

  private issue(user: string, device: string, family: string = randomUUID()) {
    const refresh = randomUUID();
    const token = randomUUID();
    this.sessions.set(refresh, { user, device, family, rotated: false, revoked: false });
    this.access.set(token, { user, device, expires: this.now + 900_000 });
    return { access_token: token, refresh_token: refresh, expires_in: 900, device_id: device, user_id: user };
  }

  // Ends every session (or one user's), as a revoked session family would.
  revokeAll(user?: string): void {
    for (const session of this.sessions.values()) if (!user || session.user === user) session.revoked = true;
    for (const [token, access] of this.access) if (!user || access.user === user) this.access.delete(token);
  }

  expireAccessTokens(): void {
    for (const token of this.access.values()) token.expires = 0;
  }

  readonly fetch: Fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(init.body) as Record<string, unknown> : {};
    this.requests.push({ method: init.method, path: pathname, body });
    const reply = (status: number, value: unknown): FetchResponse => ({ status, ok: status < 400, json: async () => value });
    const fail = (status: number, code: string) => reply(status, { error: { code, message: code } });
    if (!this.online) throw new TypeError('Network request failed');
    if (pathname === '/v1/auth/magic/request') {
      const token = randomUUID();
      this.links.set(token, { email: String(body.email), challenge: String(body.code_challenge), used: false });
      this.sent.push({ email: String(body.email), link: `https://ledger.example.com/v1/auth/magic/verify#token=${token}` });
      return reply(202, { sent: true });
    }
    if (pathname === '/v1/auth/magic/verify') {
      const link = this.links.get(String(body.token));
      const hash = createHash('sha256').update(String(body.verifier)).digest('base64url');
      if (!link || link.used || hash !== link.challenge) return fail(401, 'unauthorized');
      link.used = true;
      return reply(200, { ...this.issue(`user-${link.email}`, String(body.device_id)), email: link.email });
    }
    if (pathname === '/v1/auth/refresh') {
      const session = this.sessions.get(String(body.refresh_token));
      if (!session || session.revoked) return fail(401, 'unauthorized');
      if (session.rotated) {
        for (const other of this.sessions.values()) if (other.family === session.family) other.revoked = true;
        return fail(401, 'unauthorized');
      }
      session.rotated = true;
      return reply(200, this.issue(session.user, session.device, session.family));
    }
    const bearer = /^Bearer (.+)$/.exec(init.headers.Authorization ?? '')?.[1];
    const identity = bearer ? this.access.get(bearer) : undefined;
    if (!identity || identity.expires <= this.now) return fail(401, 'unauthorized');
    if (pathname === '/v1/sync' && init.method === 'GET') {
      return reply(200, this.pull(Number(searchParams.get('since') ?? 0), Number(searchParams.get('limit') ?? 500)));
    }
    if (pathname === '/v1/sync' && init.method === 'POST') {
      if (body.device_id !== identity.device) return fail(403, 'device_mismatch');
      try {
        return reply(200, this.push(body as unknown as PushRequest));
      } catch (error) {
        if (error instanceof HttpError) return fail(error.status, error.code);
        throw error;
      }
    }
    if (pathname === '/v1/me') return reply(200, { user_id: identity.user, inbound_address: 'tx+abc@ingest.example.com' });
    return fail(404, 'not_found');
  };
}
