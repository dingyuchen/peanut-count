// The real edge Worker (services/edge) for client tests, bundled by wrangler exactly as it
// deploys and run in workerd through Miniflare, with the bindings of wrangler.jsonc. Two
// things differ from `wrangler dev`, both outside the Worker's code:
// - DKIM keys are served by a stub DNS-over-HTTPS resolver, so a test can deliver a
//   signed bank alert through the Worker's real email handler;
// - outgoing mail (sign-in links) is captured from Miniflare's log instead of a directory.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const edge = fileURLToPath(new URL('../../../../services/edge/', import.meta.url));
const require = createRequire(path.join(edge, 'package.json'));
// Miniflare comes with the edge's wrangler. Only what this file uses is typed here.
interface MiniflareInstance {
  ready: Promise<URL>;
  dispatchFetch(url: string, init: { method: string; body: string }): Promise<Response>;
  getD1Database(name: string): Promise<{ prepare(sql: string): unknown; batch(statements: unknown[]): Promise<unknown> }>;
  dispose(): Promise<void>;
}
const { Log, LogLevel, Miniflare, convertV4MiniflareOptions } = require('miniflare') as {
  Log: new (level: number) => object;
  LogLevel: { INFO: number };
  Miniflare: new (options: unknown) => MiniflareInstance;
  convertV4MiniflareOptions(options: unknown): unknown;
};

// The edge's own test signer: written apart from the Worker's verifier on purpose. (Imported
// by a computed path so that this app's typecheck does not take in the edge's sources.)
const signerPath = new URL('../../../../services/edge/test/dkim-signer.ts', import.meta.url).href;
const signer = await import(signerPath) as {
  rsaKey(): Promise<{ record: string }>;
  signMessage(message: string, options: { domain: string; selector: string; key: unknown }): Promise<string>;
  dohAnswer(table: Record<string, string>, name: string): Response;
  dohEndpoint: string;
};

// Miniflare's log, which carries the path of every sent email.
class MailLog extends Log {
  readonly sent: string[] = [];
  log(message: string): void {
    if (process.env.EDGE_WORKER_DEBUG) process.stderr.write(`[mf] ${message}\n`);
    const file = /^(?:Email|Text): (\S+\.(?:eml|txt))$/m.exec(message.replace(/\x1b\[[0-9;]*m/g, ''))?.[1];
    if (file) this.sent.push(file);
  }
}

export interface EdgeWorker {
  url: string;
  // The newest sign-in link not returned before (request one link at a time).
  link(): Promise<string>;
  // Signs `mime` for `domain` (selector `bank`) and delivers it to `to` through the Worker's email handler.
  deliver(to: string, mime: string, domain?: string): Promise<void>;
  dispose(): Promise<void>;
}

export async function startEdgeWorker(): Promise<EdgeWorker> {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'peanut-edge-worker-'));
  execFileSync(path.join(edge, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--outdir', out],
    { cwd: edge, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  if (process.env.EDGE_WORKER_DEBUG) {
    const bundle = path.join(out, 'index.js');
    fs.writeFileSync(bundle, fs.readFileSync(bundle, 'utf8').replace('console.error("Edge request failed", ', 'console.error("Edge request failed", String(err?.stack), String(err?.cause), '));
  }
  const key = await signer.rsaKey();
  const keys: Record<string, string> = { 'bank._domainkey.example-bank.test': key.record };
  const log = new MailLog(LogLevel.INFO);
  const mf = new Miniflare(convertV4MiniflareOptions({
    log,
    unsafeTriggerHandlers: true,
    workers: [{
    name: 'peanut-count-edge',
    modulesRoot: out,
    modules: [
      { type: 'ESModule', path: path.join(out, 'index.js') },
      ...fs.readdirSync(out).filter((file) => file.endsWith('.wasm')).map((file) => ({ type: 'CompiledWasm' as const, path: path.join(out, file) })),
    ],
    compatibilityDate: '2026-12-10',
    compatibilityFlags: ['nodejs_compat'],
    durableObjects: { LEDGER: { className: 'UserLedger', useSQLite: true } },
    d1Databases: { REGISTRY: '00000000-0000-4000-8000-000000000000' },
    r2Buckets: ['BACKUPS'],
    email: { send_email: [{ name: 'EMAIL' }] },
    bindings: {
      ENVIRONMENT: 'local', MIN_CLIENT_VERSION: '0.1.0',
      APP_DOMAIN: 'ledger.example.com', INGEST_DOMAIN: 'ingest.example.com', APPLE_APP_ID: 'TESTTEAMID.org.peanutcount.ios',
      MAIL_FROM: 'login@ledger.example.com', JWT_SECRET: 'client-test-fixture-secret-with-at-least-32-bytes',
    },
    outboundService: async (request: Request) => {
      const url = new URL(request.url);
      if (process.env.EDGE_WORKER_DEBUG) process.stderr.write(`[outbound] ${request.url}\n`);
      if (url.origin + url.pathname !== signer.dohEndpoint) throw new Error(`Unexpected outbound request to ${url.origin}`);
      return signer.dohAnswer(keys, url.searchParams.get('name')!) as never;
    },
    }],
  }));
  const url = (await mf.ready).href.replace(/\/$/, '');
  const registry = await mf.getD1Database('REGISTRY');
  for (const file of fs.readdirSync(path.join(edge, 'migrations')).sort()) {
    const statements = fs.readFileSync(path.join(edge, 'migrations', file), 'utf8')
      .split(/;\s*$/m).map((statement) => statement.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
    await registry.batch(statements.map((statement) => registry.prepare(statement)));
  }
  const used = new Set<string>();
  return {
    url,
    async link() {
      // The newest link not handed out yet. (Sign-ins must not overlap: mails carry no recipient here.)
      for (let attempt = 0; attempt < 50; attempt += 1) {
        for (const file of [...log.sent].reverse()) {
          if (!fs.existsSync(file)) continue;
          const text = fs.readFileSync(file, 'utf8').replace(/=\r?\n/g, '').replace(/=3D/g, '=');
          const found = (text.match(/https?:\/\/\S+\/v1\/auth\/magic\/verify#token=[\w%.-]+/g) ?? []).filter((link) => !used.has(link));
          if (found.length) {
            used.add(found.at(-1)!);
            return found.at(-1)!.replace(/^https?:\/\/[^/]+/, url);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('No new sign-in link was sent');
    },
    async deliver(to, mime, domain = 'example-bank.test') {
      const signed = await signer.signMessage(mime, { domain, selector: 'bank', key });
      const from = /^From:.*<([^>]+)>/m.exec(mime)?.[1] ?? `alert@${domain}`;
      const response = await mf.dispatchFetch(`${url}/cdn-cgi/local/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        { method: 'POST', body: signed });
      if (!response.ok) throw new Error(`Email delivery failed: ${response.status} ${await response.text()}`);
    },
    async dispose() {
      await mf.dispose();
      fs.rmSync(out, { recursive: true, force: true });
    },
  };
}
