import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { CoreError } from '@peanut/core-wasm'
import { expect, it, vi } from 'vitest'
import worker from '../src/index'
import * as core from '../src/core-wasm'
import { emailInput, maxEmailBytes, parseMime, rawMimeFingerprint } from '../src/email'
import { ledgerClient } from '../src/ledger-client'
import { migrate, schemaVersion } from '../src/ledger-do'
import { schemaV1 } from '../src/ledger-schema'
import { decode, hash } from '../src/tokens'
import { base, fetcher, ledgerFor, login, post, type Login } from './client'

import purchase from '../../../crates/peanut-core/templates/fixtures/example-bank/purchase.eml?raw'
import refund from '../../../crates/peanut-core/templates/fixtures/example-bank/refund.eml?raw'
import attachedForward from './fixtures/attached-forward.eml?raw'

const bankResult = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example-bank.test'
const rawKey = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY'

function api(user: Login, path: string, method = 'GET', body?: unknown) {
  return fetcher(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + user.access_token } })
}

async function inbound(user: Login) {
  return (await (await api(user, '/v1/me')).json<{ inbound_address: string }>()).inbound_address
}

async function deliver(to: string, mime: string, rawSize?: number, from = 'bounce@forwarder.test') {
  const bytes = new TextEncoder().encode(mime)
  const setReject = vi.fn()
  await worker.email({
    from, to, raw: new Blob([bytes]).stream(), rawSize: rawSize ?? bytes.byteLength, headers: new Headers(),
    setReject, forward: vi.fn(), reply: vi.fn(), canBeForwarded: true,
  }, env)
  return setReject
}

async function configure(user: Login) {
  expect((await api(user, '/v1/settings/allowlist/example-bank.test', 'PUT')).status).toBe(204)
  expect((await api(user, '/v1/settings/account-hints/example-bank/4242', 'PUT', { account: 'Assets:Cash' })).status).toBe(204)
}

it('serializes pushes and concurrent replay and preserves provenance in sync, rows and export', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const raw = bankResult + '\n' + purchase
  const ledger = ledgerClient(ledgerFor(user.user_id))
  const manual = { op_id: crypto.randomUUID(),
    body: { op: 'create', entry: { type: 'open', account: 'Expenses:Shopping', date: '2026-12-01' } } }
  const [first, replay, pushed] = await Promise.all([
    deliver(to, raw), deliver(to, raw), ledger.push(user.device_id, 2, [manual]),
  ])
  expect(first).not.toHaveBeenCalled()
  expect(replay).not.toHaveBeenCalled()
  expect(pushed.accepted).toHaveLength(1)
  const { ops, head } = await ledger.pull(2, 10)
  expect(head).toBe(4)
  expect(ops).toHaveLength(2)
  const email = ops.find(op => op.op_id !== manual.op_id)!
  expect(email.op_id).toMatch(/^[\da-f]{8}-[\da-f]{4}-7/)
  expect(email.body).toMatchObject({ op: 'create', entry: { flag: '!', meta: { source: 'email', kind: 'purchase' },
    postings: [{ account: 'Assets:Cash', units: { number: '-1234.50' } },
      { account: 'Expenses:Uncategorized', units: { number: '1234.50' } }] } })
  const stored = await runInDurableObject(ledgerFor(user.user_id), (_, ctx) => ({
    emails: ctx.storage.sql.exec('SELECT status,directive_id FROM ingest_emails').toArray(),
    directives: ctx.storage.sql.exec('SELECT flag,meta FROM directives WHERE id=?', email.op_id).toArray(),
  }))
  expect(stored.emails).toEqual([{ status: 'parsed', directive_id: email.op_id }])
  expect(stored.directives).toEqual([{ flag: '!', meta: expect.stringContaining('"source":"email"') }])
  expect(await (await api(user, '/v1/export.beancount')).text()).toContain('2026-12-09 ! "Fictional Mart" "Email purchase" ^email-')
  const reversed = await ledger.push(user.device_id, head, [{ op_id: crypto.randomUUID(),
    body: { type: 'reverse', date: '2026-12-10', target: email.op_id } }])
  expect(reversed.rejected[0].code).toBe('invariant')
})

it('settles and unmerges two real intake drafts through the v2 ledger', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const raw = bankResult + '\n' + purchase
  const hold = raw.replace('<purchase-1@', '<hold-1@').replace('Kind: purchase', 'Kind: auth_hold')
    .replace('1,234.50', '150.00')
  expect(await deliver(to, hold)).not.toHaveBeenCalled()
  expect(await deliver(to, raw.replace('1,234.50', '125.00'))).not.toHaveBeenCalled()
  const stub = ledgerFor(user.user_id)
  const ledger = ledgerClient(stub)
  const { ops: [keep, absorb], head } = await ledger.pull(2, 10)
  const merge = crypto.randomUUID()
  const result = await ledger.push(user.device_id, head, [{ op_id: merge,
    body: { op: 'merge', keep: keep.op_id, absorb: absorb.op_id, auto: true } }])
  expect(result.rejected).toEqual([])
  expect(result.accepted).toHaveLength(1)
  const rows = () => runInDurableObject(stub, (_, ctx) => ({
    keep: ctx.storage.sql.exec('SELECT flag,meta FROM directives WHERE id=?', keep.op_id).one(),
    absorb: ctx.storage.sql.exec('SELECT status FROM directives WHERE id=?', absorb.op_id).one().status,
    source: ctx.storage.sql.exec('SELECT account,units_num FROM postings WHERE directive_id=? AND idx=0', keep.op_id).one(),
    aliases: ctx.storage.sql.exec('SELECT * FROM merchant_aliases').toArray(),
  }))
  expect(await rows()).toEqual({
    keep: { flag: '*', meta: expect.stringContaining('"kind":"purchase"') }, absorb: 'merged',
    source: { account: 'Assets:Cash', units_num: '-125.00' },
    aliases: [{ pattern: 'Fictional Mart', payee: 'Fictional Mart', account: 'Expenses:Uncategorized' }],
  })
  const undone = await ledger.push(user.device_id, result.head, [{ op_id: crypto.randomUUID(),
    body: { op: 'unmerge', merge_op: merge } }])
  expect(undone.rejected).toEqual([])
  expect(await rows()).toEqual({
    keep: { flag: '!', meta: expect.stringContaining('"kind":"auth_hold"') }, absorb: 'active',
    source: { account: 'Assets:Cash', units_num: '-150.00' }, aliases: [],
  })
})

it('rejects unknown senders, unauthenticated mail, stale tokens and oversized streams', async () => {
  const user = await login()
  const to = await inbound(user)
  expect(await deliver(to, bankResult + '\n' + purchase)).toHaveBeenCalledWith('Unauthorized sender')
  await configure(user)
  const failed = bankResult.replace('dkim=pass', 'dkim=fail')
  expect(await deliver(to, failed + '\n' + bankResult + '\n' + purchase)).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, '', maxEmailBytes + 1)).toHaveBeenCalledWith('Message exceeds 512 KB')
  expect(await deliver(to, 'a'.repeat(maxEmailBytes + 1), 1)).toHaveBeenCalledWith('Message exceeds 512 KB')
  expect((await post('/v1/me/inbound/rotate', {}, user.access_token)).status).toBe(200)
  expect(await deliver(to, bankResult + '\n' + purchase)).toHaveBeenCalledWith('Unknown recipient')
})

it('accepts authenticated manual forwards only from a verified address', async () => {
  const user = await login()
  const to = await inbound(user)
  expect((await api(user, '/v1/settings/account-hints/example-bank/4242', 'PUT', { account: 'Assets:Cash' })).status).toBe(204)
  const outer = refund.replace('tester@example.test', user.email!)
  const header = `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${user.email!.split('@')[1]}`
  expect(await deliver(to, outer)).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, header + '\n' + refund)).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, header + '\n' + outer)).not.toHaveBeenCalled()
  const { ops } = await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)
  expect(ops[0].body).toMatchObject({ op: 'create', entry: { meta: { kind: 'refund' },
    postings: [{ account: 'Assets:Cash', units: { number: '25.05' } }, { units: { number: '-25.05' } }] } })
})

it('deduplicates one attached original from a verified user against a direct bank alert', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const manualResult = `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${user.email!.split('@')[1]}`
  const attached = attachedForward.replace('verified-forwarder@example.org', user.email!)
  expect(await deliver(to, manualResult + '\n' + attached)).not.toHaveBeenCalled()
  expect(await deliver(to, bankResult + '\n' + purchase)).not.toHaveBeenCalled()
  const stub = ledgerFor(user.user_id)
  expect((await ledgerClient(stub).pull(2, 10)).ops.map(op => op.body)).toEqual([
    expect.objectContaining({ entry: expect.objectContaining({
      payee: 'Fictional Mart', meta: expect.objectContaining({ source: 'email' }),
    }) }),
  ])
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
    'SELECT sender,attached_original FROM ingest_emails',
  ).toArray())).toEqual([{ sender: 'alert@example-bank.test', attached_original: 1 }])
})

it.each([
  ['fingerprint', 'internal'], ['parseEmail', 'schema'], ['apply', 'stale_target'],
] as const)('records a review row when core %s throws %s', async (method, code) => {
  const user = await login()
  const to = await inbound(user)
  const stub = ledgerFor(user.user_id)
  await configure(user)
  const raw = bankResult + '\n' + purchase
  const real = core.ledgerCore()
  const spy = vi.spyOn(core, 'ledgerCore').mockReturnValue({
    ...real, [method]: () => { throw new CoreError(code, 'Injected core fault') },
  })
  try {
    expect(await deliver(to, raw)).not.toHaveBeenCalled()
  } finally {
    spy.mockRestore()
  }
  // The exact raw retry is still deduped when the core recovers.
  expect(await deliver(to, raw)).not.toHaveBeenCalled()
  const fallback = await rawMimeFingerprint(new TextEncoder().encode(raw).buffer)
  const rows = await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
    'SELECT fingerprint,status,review_reason,snippet,parsed_fields FROM ingest_emails',
  ).toArray())
  expect(rows).toEqual([{ fingerprint: method === 'fingerprint' ? fallback : expect.stringMatching(/^[a-f\d]{64}$/),
    status: 'needs_review', review_reason: code, snippet: expect.stringContaining('Fictional Mart'),
    parsed_fields: method === 'apply' ? expect.stringContaining('Fictional Mart') : null,
  }])
  expect((await ledgerClient(stub).pull(2, 10)).head).toBe(2)
})

it('stores unparsed mail and authenticated Gmail confirmations in the private paginated inbox', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const unknown = bankResult + '\n' + purchase.replace('Subject: Example Bank card alert', 'Subject: Unparsed notice')
  expect(await deliver(to, unknown)).not.toHaveBeenCalled()
  expect(await deliver(to, unknown)).not.toHaveBeenCalled()

  const gmail = `From: Gmail <forwarding-noreply@google.com>
To: ${to}
Message-ID: <confirmation@google.com>
Subject: (#482916374) Gmail Forwarding Confirmation
Content-Type: text/plain; charset=UTF-8

Follow https://mail-settings.google.com/mail/vf-synthetic-link or use confirmation code 482916374.
`
  expect(await deliver(to, gmail)).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, 'Authentication-Results: mx.cloudflare.net; dkim=pass header.i=@google.com\n' + gmail)).not.toHaveBeenCalled()
  const page = await (await api(user, '/v1/inbox?limit=1')).json<{ items: unknown[]; next_cursor: string }>()
  const next = await (await api(user, '/v1/inbox?before=' + encodeURIComponent(page.next_cursor))).json<{ items: unknown[] }>()
  expect([...page.items, ...next.items]).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: 'needs_review', subject: 'Unparsed notice', snippet: expect.stringContaining('Fictional Mart') }),
    expect.objectContaining({ status: 'gmail_confirmation', gmail_confirmation: {
      code: '482916374', link: 'https://mail-settings.google.com/mail/vf-synthetic-link',
    } }),
  ]))
  expect(next.items).toHaveLength(1)
  expect(await (await api(await login(), '/v1/inbox')).json()).toEqual({ items: [], next_cursor: null })
  expect((await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)).head).toBe(2)
})

it('drops attachments and keeps a mapping failure in review', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const first = bankResult + '\n' + purchase.replace('Content-Type: text/plain; charset=UTF-8', `Content-Type: multipart/mixed; boundary=fixture

--fixture
Content-Type: text/plain

Please see the attachment.
--fixture
Content-Type: text/plain
Content-Disposition: attachment; filename="alert.txt"`) + '\n--fixture--\n'
  expect(await deliver(to, first)).not.toHaveBeenCalled()
  expect((await api(user, '/v1/settings/account-hints/example-bank/4242', 'PUT', { account: 'Assets:Unopened' })).status).toBe(204)
  expect(await deliver(to, bankResult + '\n' + purchase)).not.toHaveBeenCalled()
  const inbox = await (await api(user, '/v1/inbox')).json<{ items: { snippet: string }[] }>()
  expect(inbox.items.map(item => item.snippet)).toEqual(expect.arrayContaining([
    'Please see the attachment.', expect.stringContaining('Fictional Mart'),
  ]))
  expect(inbox.items).toHaveLength(2)
  expect((await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)).head).toBe(2)
})

it('stores raw MIME with AES-GCM, leaves replay untouched and deletes it on expiry or account deletion', async () => {
  const user = await login()
  const to = await inbound(user)
  const stub = ledgerFor(user.user_id)
  await configure(user)
  const raw = bankResult + '\n' + purchase
  expect(await deliver(to, raw)).not.toHaveBeenCalled()
  const prefix = `users/${user.user_id}/emails/`
  const [saved] = (await env.BACKUPS.list({ prefix })).objects
  const object = (await env.BACKUPS.get(saved.key))!
  const bytes = new Uint8Array(await object.arrayBuffer())
  expect(bytes[0]).toBe(1)
  const key = await crypto.subtle.importKey('raw', decode(rawKey), 'AES-GCM', false, ['decrypt'])
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(1, 13),
    additionalData: new TextEncoder().encode(saved.key) }, key, bytes.slice(13))
  expect(new TextDecoder().decode(plaintext)).toBe(raw)
  const info = await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec<{ received_at: string; expires_at: string }>(
    'SELECT received_at,expires_at FROM ingest_emails',
  ).one())
  expect(Date.parse(info.expires_at) - Date.parse(info.received_at)).toBe(14 * 86_400_000)
  expect(object.customMetadata?.expires_at).toBe(info.expires_at)
  expect(await deliver(to, raw)).not.toHaveBeenCalled()
  expect((await env.BACKUPS.head(saved.key))?.etag).toBe(saved.etag)
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE ingest_emails SET expires_at='1970-01-01T00:00:00.000Z'")
  })
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect((await env.BACKUPS.list({ prefix })).objects).toHaveLength(0)
  expect(await deliver(to, raw.replace('<purchase-1@', '<purchase-2@'))).not.toHaveBeenCalled()
  expect((await env.BACKUPS.list({ prefix })).objects).toHaveLength(1)
  expect((await api(user, '/v1/me', 'DELETE')).status).toBe(204)
  expect((await env.BACKUPS.list({ prefix })).objects).toHaveLength(0)
})

it('isolates settings and supports updates and deletes', async () => {
  const user = await login()
  const other = await login()
  await configure(user)
  const rule = '/v1/settings/category-rules/mart'
  expect((await api(user, rule, 'PUT', { priority: 10, match: 'Mart', account: 'Expenses:Shopping' })).status).toBe(204)
  expect((await api(user, rule, 'PUT', { priority: 20, match: 'Mart', account: 'Expenses:Uncategorized' })).status).toBe(204)
  expect(await (await api(user, '/v1/settings/category-rules')).json()).toEqual({
    category_rules: [{ id: 'mart', priority: 20, match: 'Mart', account: 'Expenses:Uncategorized' }],
  })
  expect(await (await api(other, '/v1/settings/allowlist')).json()).toEqual({ domains: [] })
  expect(await (await api(other, '/v1/settings/account-hints')).json()).toEqual({ account_hints: [] })
  expect((await api(user, rule, 'DELETE')).status).toBe(204)
  expect((await api(user, '/v1/settings/account-hints/example-bank/4242', 'DELETE')).status).toBe(204)
  expect((await api(user, '/v1/settings/allowlist/example-bank.test', 'DELETE')).status).toBe(204)
  expect(await (await api(user, '/v1/settings/category-rules')).json()).toEqual({ category_rules: [] })
  expect(await (await api(user, '/v1/settings/account-hints')).json()).toEqual({ account_hints: [] })
  expect(await (await api(user, '/v1/settings/allowlist')).json()).toEqual({ domains: [] })
})

it('isolates the rejected-mail budget and sends authenticated overflow to review', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const token = to.slice(3, to.indexOf('@'))
  const key = await hash('inbound:authenticated:' + token)
  const preauth = await hash('inbound:preauth:' + token)
  await env.REGISTRY.prepare('INSERT INTO rate_limits(key,count,expires_at) VALUES(?,1000,?)')
    .bind(preauth, Math.floor(Date.now() / 1000) + 3600).run()
  expect(await deliver(to, purchase)).toHaveBeenCalledWith('Inbound rejection limit exceeded')
  expect(await env.REGISTRY.prepare('SELECT count FROM rate_limits WHERE key=?').bind(key).first()).toBeNull()
  await env.REGISTRY.prepare('INSERT INTO rate_limits(key,count,expires_at) VALUES(?,199,?)')
    .bind(key, Math.floor(Date.now() / 1000) + 3600).run()
  expect(await deliver(to, bankResult + '\n' + purchase)).not.toHaveBeenCalled()
  const overflow = purchase.replace('<purchase-1@', '<purchase-2@')
  expect(await deliver(to, bankResult + '\n' + overflow)).not.toHaveBeenCalled()
  expect(await (await api(user, '/v1/inbox')).json()).toMatchObject({
    items: [{ status: 'needs_review', review_reason: 'rate_limited' }],
  })
  expect((await post('/v1/me/inbound/rotate', {}, user.access_token)).status).toBe(200)
  expect(await deliver(await inbound(user), bankResult + '\n' + purchase.replace('<purchase-1@', '<purchase-3@'))).not.toHaveBeenCalled()
  expect((await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)).ops).toHaveLength(2)
})

it('migrates an existing v1 ledger and retains its seen fingerprints', async () => {
  const stub = ledgerFor(crypto.randomUUID())
  const mail = emailInput(await parseMime(purchase))
  await runInDurableObject(stub, async (_, ctx) => {
    await ctx.storage.deleteAll()
    ctx.storage.sql.exec(schemaV1)
    ctx.storage.kv.put('user_version', 1)
    ctx.storage.sql.exec("INSERT INTO ingest_emails(fingerprint,received_at,sender,status) VALUES('old','2026-12-09T02:00:00.000Z',?,'needs_review')", mail.from)
    expect(migrate(ctx.storage)).toBe(1)
    expect(ctx.storage.kv.get('user_version')).toBe(schemaVersion)
    expect(ctx.storage.sql.exec("SELECT snippet FROM ingest_emails WHERE fingerprint='old'").one().snippet).toBeNull()
  })
})
