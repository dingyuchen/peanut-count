import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { CoreError } from '@peanut/core-wasm'
import { afterAll, expect, it, vi } from 'vitest'
import worker from '../src/index'
import * as core from '../src/core-wasm'
import * as dkimModule from '../src/dkim'
import { emailInput, maxEmailBytes, parseMime, rawMimeFingerprint } from '../src/email'
import { TemporaryAuthError } from '../src/email-policy'
import { ledgerClient } from '../src/ledger-client'
import { htmlSnippetText, migrate, schemaVersion } from '../src/ledger-do'
import { schemaV1, schemaV2 } from '../src/ledger-schema'
import { decryptRawEmail } from '../src/raw-email'
import { Registry } from '../src/registry'
import { hash } from '../src/tokens'
import { base, fetcher, ledgerFor, login as loginFrom, post, type Login } from './client'
import { rsaKey, serveKeysOverDoh, signMessage } from './dkim-signer'

import purchase from '../../../crates/peanut-core/templates/fixtures/example-bank/purchase.eml?raw'
import refund from '../../../crates/peanut-core/templates/fixtures/example-bank/refund.eml?raw'
import attachedForward from './fixtures/attached-forward.eml?raw'

// Inbound mail carries real DKIM signatures. Their keys are served through a stubbed DNS-over-HTTPS fetch.
const dkimKey = await rsaKey()
const keys: Record<string, string> = {
  'bank._domainkey.example-bank.test': dkimKey.record, 'mail._domainkey.example.org': dkimKey.record,
  'mail._domainkey.example.test': dkimKey.record, 'google._domainkey.google.com': dkimKey.record,
  'mail._domainkey.gmail.com': dkimKey.record,
  'flaky._domainkey.example-bank.test': 'servfail',
}
const doh = serveKeysOverDoh(keys)
afterAll(() => doh.mockRestore())
const dkim = (mime: string, domain = 'example-bank.test', selector = 'bank') =>
  signMessage(mime, { domain, selector, key: dkimKey })
const signedPurchase = await dkim(purchase)
const rawKey = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY'

// Independent fixture accounts sign in from distinct clients.
let clientAddress = 0
const login = (email?: string) => loginFrom(email, '192.0.2.' + ++clientAddress)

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

const senderList = '/v1/settings/allowed_senders'
const hintList = '/v1/settings/account_hints'
const ruleList = '/v1/settings/category_rules'
const cashHint = { bank: 'example-bank', card_last4: '4242', account: 'Assets:Cash' }
const emptyInbox = { emails: [], gmail_confirmations: [], next_cursor: null }

type Inbox = {
  emails: { fingerprint: string; snippet: string; review_reason?: string }[]
  gmail_confirmations: { fingerprint: string; code?: string; link?: string }[]
  next_cursor: string | null
}

async function inbox(user: Login, query = '') {
  const response = await api(user, '/v1/inbox' + query)
  expect(response.status).toBe(200)
  return response.json<Inbox>()
}

async function configure(user: Login) {
  expect((await api(user, senderList, 'PUT', { allowed_senders: ['example-bank.test'] })).status).toBe(200)
  expect((await api(user, hintList, 'PUT', { account_hints: [cashHint] })).status).toBe(200)
}

it('serializes pushes and concurrent replay and preserves provenance in sync, rows and export', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const raw = signedPurchase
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
  const hold = await dkim(purchase.replace('<purchase-1@', '<hold-1@').replace('Kind: purchase', 'Kind: auth_hold')
    .replace('1,234.50', '150.00'))
  expect(await deliver(to, hold)).not.toHaveBeenCalled()
  expect(await deliver(to, await dkim(purchase.replace('1,234.50', '125.00')))).not.toHaveBeenCalled()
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
  expect(await deliver(to, signedPurchase)).toHaveBeenCalledWith('Unauthorized sender')
  await configure(user)
  // A forged receiver verdict, a body changed after signing and a signature by another domain all fail.
  const forged = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example-bank.test\n'
  expect(await deliver(to, forged + purchase)).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, signedPurchase.replace('1,234.50', '9,999.00'))).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, await dkim(purchase, 'example.test', 'mail'))).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, '', maxEmailBytes + 1)).toHaveBeenCalledWith('Message exceeds 512 KB')
  expect(await deliver(to, 'a'.repeat(maxEmailBytes + 1), 1)).toHaveBeenCalledWith('Message exceeds 512 KB')
  expect((await post('/v1/me/inbound/rotate', {}, user.access_token)).status).toBe(200)
  expect(await deliver(to, signedPurchase)).toHaveBeenCalledWith('Unknown recipient')
})

it('tempfails mail whose DKIM key cannot be fetched, and accepts the retry', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const raw = await dkim(purchase, 'example-bank.test', 'flaky')
  const setReject = vi.fn()
  // The handler throws, so Cloudflare answers 4xx and the sending server retries later.
  await expect(worker.email({ from: 'bounce@forwarder.test', to, raw: new Blob([raw]).stream(), rawSize: raw.length,
    headers: new Headers(), setReject, forward: vi.fn(), reply: vi.fn(), canBeForwarded: true }, env))
    .rejects.toThrow(TemporaryAuthError)
  expect(setReject).not.toHaveBeenCalled()
  expect((await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)).head).toBe(2)
  // Policy runs before either budget is charged, and a tempfail charges neither.
  const token = to.slice(3, to.indexOf('@'))
  for (const budget of ['authenticated', 'preauth']) {
    expect(await env.REGISTRY.prepare('SELECT count FROM rate_limits WHERE key=?')
      .bind(await hash(`inbound:${budget}:${token}`)).first()).toBeNull()
  }
  keys['flaky._domainkey.example-bank.test'] = dkimKey.record
  try {
    expect(await deliver(to, raw)).not.toHaveBeenCalled()
  } finally { keys['flaky._domainkey.example-bank.test'] = 'servfail' }
  expect((await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)).ops).toHaveLength(1)
})

it('accepts authenticated manual forwards only from a verified address', async () => {
  const user = await login()
  const to = await inbound(user)
  expect((await api(user, hintList, 'PUT', { account_hints: [cashHint] })).status).toBe(200)
  const outer = refund.replace('tester@example.test', user.email!)
  const forged = `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${user.email!.split('@')[1]}\n`
  expect(await deliver(to, outer)).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, forged + outer)).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, await dkim(refund, 'example.test', 'mail'))).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, await dkim(outer, 'example.org', 'mail'))).not.toHaveBeenCalled()
  const { ops } = await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)
  expect(ops[0].body).toMatchObject({ op: 'create', entry: { meta: { kind: 'refund' },
    postings: [{ account: 'Assets:Cash', units: { number: '25.05' } }, { units: { number: '-25.05' } }] } })
})

it('deduplicates one attached original from a verified user against a direct bank alert', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const attached = await dkim(attachedForward.replace('verified-forwarder@example.org', user.email!), 'example.org', 'mail')
  expect(await deliver(to, attached)).not.toHaveBeenCalled()
  expect(await deliver(to, signedPurchase)).not.toHaveBeenCalled()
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
  const raw = signedPurchase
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
  const unknown = await dkim(purchase.replace('Subject: Example Bank card alert', 'Subject: Unparsed notice'))
  expect(await deliver(to, unknown)).not.toHaveBeenCalled()
  expect(await deliver(to, unknown)).not.toHaveBeenCalled()

  const gmail = `From: Gmail <forwarding-noreply@google.com>
To: ${to}
Message-ID: <confirmation@google.com>
Subject: (#482916374) Gmail - Confirmación de reenvío
Content-Type: text/plain; charset=UTF-8

Follow https://mail-settings.google.com/mail/vf-synthetic-link or use confirmation code 482916374.
`
  expect(await deliver(to, gmail)).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, 'Authentication-Results: mx.cloudflare.net; dkim=pass header.i=@google.com\n' + gmail))
    .toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, await dkim(gmail, 'google.com', 'google'))).not.toHaveBeenCalled()
  const page = await inbox(user, '?limit=1')
  expect(page.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/)
  const next = await inbox(user, '?cursor=' + encodeURIComponent(page.next_cursor!))
  expect([...page.emails, ...next.emails]).toEqual([{
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), received_at: expect.any(String),
    status: 'needs_review', sender: 'alert@example-bank.test', subject: 'Unparsed notice',
    snippet: expect.stringContaining('Fictional Mart'), review_reason: 'unmatched_template',
  }])
  const [confirmation] = [...page.gmail_confirmations, ...next.gmail_confirmations]
  expect(confirmation).toEqual({ fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), received_at: expect.any(String),
    code: '482916374', link: 'https://mail-settings.google.com/mail/vf-synthetic-link' })
  expect(next.next_cursor).toBeNull()
  expect(await inbox(await login())).toEqual(emptyInbox)
  expect((await api(user, '/v1/inbox?limit=201')).status).toBe(400)
  expect((await api(user, '/v1/inbox?cursor=bogus')).status).toBe(400)
  expect((await api(user, '/v1/inbox?limit=200')).status).toBe(200)

  const dismissal = `/v1/inbox/${confirmation.fingerprint}/dismiss`
  expect((await api(user, dismissal, 'POST')).status).toBe(204)
  expect((await api(user, dismissal, 'POST')).status).toBe(204)
  expect((await inbox(user)).gmail_confirmations).toEqual([])
  const stub = ledgerFor(user.user_id)
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
    'SELECT status,gmail_code,gmail_link FROM ingest_emails WHERE fingerprint=?', confirmation.fingerprint,
  ).one())).toEqual({ status: 'ignored', gmail_code: null, gmail_link: null })
  expect((await ledgerClient(stub).pull(2, 10)).head).toBe(2)
})

it('drops attachments and keeps a mapping failure in review', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  const first = await dkim(purchase.replace('Content-Type: text/plain; charset=UTF-8', `Content-Type: multipart/mixed; boundary=fixture

--fixture
Content-Type: text/plain

Please see the attachment.
--fixture
Content-Type: text/plain
Content-Disposition: attachment; filename="alert.txt"`) + '\n--fixture--\n')
  expect(await deliver(to, first)).not.toHaveBeenCalled()
  expect((await api(user, hintList, 'PUT', { account_hints: [{ ...cashHint, account: 'Assets:Unopened' }] })).status).toBe(200)
  expect(await deliver(to, signedPurchase)).not.toHaveBeenCalled()
  const { emails } = await inbox(user)
  expect(emails.map(item => item.snippet)).toEqual(expect.arrayContaining([
    'Please see the attachment.', expect.stringContaining('Fictional Mart'),
  ]))
  expect(emails).toHaveLength(2)
  expect((await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)).head).toBe(2)
})

it('stores raw MIME with AES-GCM, leaves replay untouched and deletes it on expiry or account deletion', async () => {
  const user = await login()
  const to = await inbound(user)
  const stub = ledgerFor(user.user_id)
  await configure(user)
  const raw = signedPurchase
  expect(await deliver(to, raw)).not.toHaveBeenCalled()
  const prefix = `users/${user.user_id}/emails/`
  const [saved] = (await env.BACKUPS.list({ prefix })).objects
  const object = (await env.BACKUPS.get(saved.key))!
  const envelope = await object.arrayBuffer()
  expect(new Uint8Array(envelope)[0]).toBe(2)
  const plaintext = await decryptRawEmail(envelope, saved.key, [rawKey])
  expect(new TextDecoder().decode(plaintext)).toBe(raw)
  const info = await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec<{ fingerprint: string; received_at: string; expires_at: string }>(
    'SELECT fingerprint,received_at,expires_at FROM ingest_emails',
  ).one())
  expect(Date.parse(info.expires_at) - Date.parse(info.received_at)).toBe(14 * 86_400_000)
  expect(object.customMetadata?.expires_at).toBe(info.expires_at)
  expect(await deliver(to, raw)).not.toHaveBeenCalled()
  expect((await env.BACKUPS.head(saved.key))?.etag).toBe(saved.etag)
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE ingest_emails SET expires_at='1970-01-01T00:00:00.000Z'")
  })
  expect((await api(user, `/v1/inbox/${info.fingerprint}/reparse`, 'POST')).status).toBe(404)
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect((await env.BACKUPS.list({ prefix })).objects).toHaveLength(0)
  expect(await deliver(to, await dkim(purchase.replace('<purchase-1@', '<purchase-2@')))).not.toHaveBeenCalled()
  expect((await env.BACKUPS.list({ prefix })).objects).toHaveLength(1)
  expect((await api(user, '/v1/me', 'DELETE')).status).toBe(204)
  expect((await env.BACKUPS.list({ prefix })).objects).toHaveLength(0)
})

it('moves a raw MIME expiry alarm earlier for a write backup and a daily export', async () => {
  const user = await login()
  const stub = ledgerFor(user.user_id)
  const alarm = () => runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm())
  const prefix = `users/${user.user_id}/`
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect(await alarm()).toBeNull()

  // With only the allowlist configured, the notice goes to review and schedules raw expiry.
  expect((await api(user, senderList, 'PUT', { allowed_senders: ['example-bank.test'] })).status).toBe(200)
  expect(await deliver(await inbound(user), signedPurchase)).not.toHaveBeenCalled()
  expect((await inbox(user)).emails).toHaveLength(1)
  const [raw] = (await env.BACKUPS.list({ prefix: prefix + 'emails/' })).objects
  expect(raw).toBeDefined()
  const expiry = await alarm()
  expect(expiry).toBeGreaterThan(Date.now() + 13 * 86_400_000)

  const beforePush = Date.now()
  const pushed = await post('/v1/sync', {
    device_id: user.device_id, base_seq: 2, ops: [{ op_id: crypto.randomUUID(),
      body: { type: 'open', date: '2026-12-01', account: 'Assets:AlarmTest' } }],
  }, user.access_token)
  expect(await pushed.json()).toMatchObject({ head: 3, rejected: [] })
  const writeBackup = await alarm()
  expect(writeBackup).toBeGreaterThanOrEqual(beforePush + 10 * 60_000)
  expect(writeBackup).toBeLessThanOrEqual(Date.now() + 10 * 60_000)
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect(await alarm()).toBe(expiry)
  expect(await env.BACKUPS.head(raw.key)).not.toBeNull()
  expect(await (await env.BACKUPS.get(prefix + 'exports/latest.beancount'))!.text()).toContain('open Assets:AlarmTest')

  await runInDurableObject(stub, (_, ctx) => { ctx.storage.kv.put('last_export_day', '1970-01-01') })
  const beforeDaily = Date.now()
  await ledgerClient(stub).queueDailyExport()
  const dailyBackup = await alarm()
  expect(dailyBackup).toBeGreaterThanOrEqual(beforeDaily + 10 * 60_000)
  expect(dailyBackup).toBeLessThanOrEqual(Date.now() + 10 * 60_000)
  await ledgerClient(stub).queueDailyExport()
  expect(await alarm()).toBe(dailyBackup)
})

it('replaces settings lists atomically, validates each item, and isolates users', async () => {
  const user = await login()
  const other = await login()
  await configure(user)
  const rules = [{ id: 'mart', priority: 10, match: 'Mart', account: 'Expenses:Shopping' }]
  expect(await (await api(user, ruleList, 'PUT', { category_rules: rules })).json()).toEqual({ category_rules: rules })
  expect(await (await api(user, ruleList, 'PUT', { category_rules: [
    { ...rules[0], priority: 20 }, { ...rules[0], id: 'another', account: 'Invalid' },
  ] })).json()).toMatchObject({ error: { code: 'schema' } })
  for (const domain of ['gmail.com', 'OUTLOOK.COM', 'mail.icloud.com', 'hotmail.co.uk', 'outlook.sg', 'live.com.sg',
    'qq.com', '163.com', 'zoho.com', 'mail.com', 'yandex.ru', 'yandex.com.tr', 'duck.com']) {
    expect((await api(user, senderList, 'PUT', { allowed_senders: ['example-bank.test', domain] })).status).toBe(400)
  }
  expect((await api(user, hintList, 'PUT', { account_hints: [cashHint, cashHint] })).status).toBe(400)
  expect((await api(user, '/v1/settings', 'PATCH', { auto_merge: 'false' })).status).toBe(400)
  expect((await api(user, '/v1/settings', 'PATCH', { auto_merge: false })).status).toBe(204)
  expect(await (await api(user, '/v1/settings')).json()).toEqual({
    auto_merge: false, allowed_senders: ['example-bank.test'], account_hints: [cashHint], category_rules: rules,
  })
  const defaults = { auto_merge: true, allowed_senders: [], account_hints: [], category_rules: [] }
  expect(await (await api(other, '/v1/settings')).json()).toEqual(defaults)
  for (const key of ['account_hints', 'category_rules', 'allowed_senders']) {
    expect(await (await api(user, '/v1/settings/' + key, 'PUT', { [key]: [] })).json()).toEqual({ [key]: [] })
  }
  expect(await (await api(user, '/v1/settings')).json()).toEqual({ ...defaults, auto_merge: false })
  expect((await api(user, '/v1/settings/allowlist')).status).toBe(404)
  expect(await (await api(user, '/v1/activity?cursor=placeholder')).json()).toEqual({ items: [], next_cursor: null })
})

it('rejects legacy mailbox-provider allowlist rows but still accepts verified forwards', async () => {
  const user = await login(crypto.randomUUID() + '@gmail.com')
  const to = await inbound(user)
  await configure(user)
  await env.REGISTRY.prepare('INSERT INTO allowed_senders(user_id,domain) VALUES(?,?)').bind(user.user_id, 'gmail.com').run()
  const gmail = (from: string) => dkim(refund.replace('tester@example.test', from), 'gmail.com', 'mail')
  expect(await deliver(to, await gmail('unknown@gmail.com'))).toHaveBeenCalledWith('Unauthorized sender')
  expect(await deliver(to, await gmail(user.email!))).not.toHaveBeenCalled()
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
  expect(await deliver(to, signedPurchase)).not.toHaveBeenCalled()
  const overflow = purchase.replace('<purchase-1@', '<purchase-2@')
  expect(await deliver(to, await dkim(overflow))).not.toHaveBeenCalled()
  expect(await (await api(user, '/v1/inbox')).json()).toMatchObject({
    emails: [{ status: 'needs_review', review_reason: 'rate_limited' }],
  })
  expect((await post('/v1/me/inbound/rotate', {}, user.access_token)).status).toBe(200)
  expect(await deliver(await inbound(user), await dkim(purchase.replace('<purchase-1@', '<purchase-3@')))).not.toHaveBeenCalled()
  expect((await ledgerClient(ledgerFor(user.user_id)).pull(2, 10)).ops).toHaveLength(2)
})

async function spendAuthenticatedBudget(to: string, count: number) {
  const token = to.slice(3, to.indexOf('@'))
  await env.REGISTRY.prepare('INSERT INTO rate_limits(key,count,expires_at) VALUES(?,?,?)')
    .bind(await hash('inbound:authenticated:' + token), count, Math.floor(Date.now() / 1000) + 3600).run()
}

const alert = (id: string) => dkim(purchase.replace('<purchase-1@', `<${id}@`)
  .replace('Subject: Example Bank card alert', `Subject: ${id}`))

it('keeps authenticated mail past the hourly ceiling without its raw copy, and never bounces it', async () => {
  const user = await login()
  const to = await inbound(user)
  const stub = ledgerFor(user.user_id)
  await configure(user)
  await spendAuthenticatedBudget(to, 999)
  // The 1,000th message is held for review with its raw copy; later ones are held without it.
  for (const id of ['held', 'over', 'later']) expect(await deliver(to, await alert(id))).not.toHaveBeenCalled()
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(`SELECT subject,status,review_reason,
      raw_r2_key IS NOT NULL AS raw FROM ingest_emails ORDER BY subject`).toArray())).toEqual([
    { subject: 'held', status: 'needs_review', review_reason: 'rate_limited', raw: 1 },
    { subject: 'later', status: 'needs_review', review_reason: 'rate_limited', raw: 0 },
    { subject: 'over', status: 'needs_review', review_reason: 'rate_limited', raw: 0 },
  ])
  expect((await env.BACKUPS.list({ prefix: `users/${user.user_id}/emails/` })).objects).toHaveLength(1)
  expect((await ledgerClient(stub).pull(2, 10)).head).toBe(2)
  // Unauthenticated mail is still rejected with its reason, from the separate budget.
  expect(await deliver(to, purchase)).toHaveBeenCalledWith('Unauthorized sender')
})

it('builds the review snippet of HTML-only mail from its stripped HTML', async () => {
  const user = await login()
  const to = await inbound(user)
  await configure(user)
  await spendAuthenticatedBudget(to, 200)
  const html = await dkim(`From: Example Bank <alert@example-bank.test>
To: synthetic-recipient@example.test
Message-ID: <html-only@example-bank.test>
Date: Wed, 09 Dec 2026 09:30:00 +0800
Subject: Example Bank card alert
MIME-Version: 1.0
Content-Type: text/html; charset=UTF-8

<html><head><title>Alert</title><style>p { color: red }</style></head>
<body><p>Spent&nbsp;SGD&#160;12.50 at <b>Fictional Mart &amp; Co</b></p><script>track("<p>")</script></body></html>
`)
  expect(await deliver(to, html)).not.toHaveBeenCalled()
  expect((await inbox(user)).emails).toEqual([expect.objectContaining({
    review_reason: 'rate_limited', snippet: 'Spent SGD 12.50 at Fictional Mart & Co',
  })])
  expect(htmlSnippetText('<p>a</p><style>never closed <p>b</p>')).toBe(' a  ')
  expect(htmlSnippetText('x &bogus; &#0; &#x1F600; <<<<a>>')).toBe('x &bogus;   \u{1F600} <<< >')
  expect(htmlSnippetText('<'.repeat(100_000) + '<style' + ' '.repeat(100_000))).toBe('<'.repeat(65_536))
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

it('resolves an inbox item after push and retains the correction exactly once', async () => {
  const user = await login()
  const other = await login()
  const to = await inbound(user)
  const stub = ledgerFor(user.user_id)
  await configure(user)
  const review = purchase.replace('Subject: Example Bank card alert', 'Subject: Manual review')
  const raw = await dkim(review)
  const second = await dkim(review.replace('<purchase-1@', '<purchase-2@'))
  expect(await deliver(to, raw)).not.toHaveBeenCalled()
  expect(await deliver(to, second)).not.toHaveBeenCalled()
  const [item, dismissed] = (await inbox(user)).emails
  const resolve = `/v1/inbox/${item.fingerprint}/resolve`
  const corrected = { date: '2026-12-09', amount: '13.99', currency: 'SGD', merchant: '',
    account: 'Assets:Cash', category: 'Expenses:Uncategorized' }
  const op_id = crypto.randomUUID()
  const stale = await api(user, resolve, 'POST', { op_id, ...corrected })
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ error: { code: 'stale_target' } })
  expect((await api(other, resolve, 'POST', { op_id })).status).toBe(404)

  expect((await post('/v1/sync', {
    device_id: user.device_id, base_seq: 2, ops: [{ op_id, body: { op: 'create', entry: {
      type: 'transaction', date: corrected.date, narration: 'Email correction', postings: [
        { account: corrected.account, units: { number: '-13.99', currency: corrected.currency } },
        { account: corrected.category, units: { number: '13.99', currency: corrected.currency } },
      ],
    } } }],
  }, user.access_token)).status).toBe(200)
  expect((await api(user, resolve, 'POST', { op_id, ...corrected })).status).toBe(204)
  expect((await api(user, resolve, 'POST', { op_id, ...corrected, amount: '99.99' })).status).toBe(204)
  expect((await api(user, `/v1/inbox/${dismissed.fingerprint}/dismiss`, 'POST')).status).toBe(204)
  expect(await inbox(user)).toEqual(emptyInbox)
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(`SELECT status,directive_id,
      corrected_fields,snippet FROM ingest_emails WHERE fingerprint=?`, item.fingerprint).one())).toEqual({
    status: 'resolved', directive_id: op_id, corrected_fields: JSON.stringify(corrected),
    snippet: expect.stringContaining('Fictional Mart'),
  })
})

it('reparses a retained attached alert with current settings and commits it once', async () => {
  const user = await login()
  const to = await inbound(user)
  const stub = ledgerFor(user.user_id)
  const forwarded = await dkim(attachedForward.replace('verified-forwarder@example.org', user.email!), 'example.org', 'mail')
  const verify = vi.spyOn(dkimModule, 'verifyDkim')
  const trust = vi.spyOn(Registry.prototype, 'inboundTrust')
  expect(await deliver(to, forwarded)).not.toHaveBeenCalled()
  expect(verify).toHaveBeenCalledTimes(1)
  expect(trust).toHaveBeenCalledTimes(1)
  verify.mockClear()
  trust.mockClear()
  const [item] = (await inbox(user)).emails
  expect(item.review_reason).toBe('account_mapping')
  const saved = await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec<{ parsed_fields: string }>(
    'SELECT parsed_fields FROM ingest_emails WHERE fingerprint=?', item.fingerprint,
  ).one())
  expect(JSON.parse(saved.parsed_fields)).toMatchObject({ bank: 'example-bank', amount: '1234.50', card_last4: '4242' })
  const reparse = `/v1/inbox/${item.fingerprint}/reparse`
  expect(await (await api(user, reparse, 'POST')).json()).toEqual({ status: 'needs_review' })
  expect((await api(user, hintList, 'PUT', { account_hints: [cashHint] })).status).toBe(200)
  // Sender trust was decided at intake. Reparse re-verifies no DKIM signature and re-reads no allowlist or
  // verified address, so a key revoked since intake does not matter.
  keys['mail._domainkey.example.org'] = 'v=DKIM1; p='
  dkimModule.defaultKeyResolver.clear()
  try {
    const responses = await Promise.all([api(user, reparse, 'POST'), api(user, reparse, 'POST')])
    for (const response of responses) expect(await response.json()).toEqual({ status: 'parsed' })
    expect(verify).not.toHaveBeenCalled()
    expect(trust).not.toHaveBeenCalled()
  } finally {
    keys['mail._domainkey.example.org'] = dkimKey.record
    dkimModule.defaultKeyResolver.clear()
    verify.mockRestore()
    trust.mockRestore()
  }
  expect(await inbox(user)).toEqual(emptyInbox)
  expect((await ledgerClient(stub).pull(2, 10)).ops).toHaveLength(1)
})

it.each([false, true])('reparsing a fallback fingerprint dedupes refreshed deliveries (already parsed: %s)', async alreadyParsed => {
  const user = await login()
  const to = await inbound(user)
  const stub = ledgerFor(user.user_id)
  await configure(user)
  const raw = signedPurchase
  const real = core.ledgerCore()
  const spy = vi.spyOn(core, 'ledgerCore').mockReturnValue({
    ...real, fingerprint: () => { throw new CoreError('internal', 'Injected core fault') },
  })
  try { expect(await deliver(to, raw)).not.toHaveBeenCalled() } finally { spy.mockRestore() }

  const [item] = (await inbox(user)).emails
  const relayed = 'X-Relay: different-hop\n' + raw
  if (alreadyParsed) expect(await deliver(to, relayed)).not.toHaveBeenCalled()
  expect(await (await api(user, `/v1/inbox/${item.fingerprint}/reparse`, 'POST')).json())
    .toEqual({ status: alreadyParsed ? 'duplicate' : 'parsed' })
  expect(await deliver(to, relayed)).not.toHaveBeenCalled()
  expect(await inbox(user)).toEqual(emptyInbox)
  expect((await ledgerClient(stub).pull(2, 10)).ops).toHaveLength(1)
})

it('migrates unresolved Gmail confirmations from a v2 ledger', async () => {
  const stub = ledgerFor(crypto.randomUUID())
  await runInDurableObject(stub, async (_, ctx) => {
    await ctx.storage.deleteAll()
    ctx.storage.sql.exec(schemaV1)
    ctx.storage.sql.exec(schemaV2)
    ctx.storage.kv.put('user_version', 2)
    ctx.storage.sql.exec(`INSERT INTO ingest_emails(fingerprint,received_at,sender,status,gmail_code)
      VALUES(?,'2026-12-09T02:00:00.000Z','forwarding-noreply@google.com','ignored','123456789')`, 'a'.repeat(64))
    expect(migrate(ctx.storage)).toBe(2)
    expect(ctx.storage.sql.exec('SELECT status,gmail_code FROM ingest_emails').one())
      .toEqual({ status: 'gmail_confirmation', gmail_code: '123456789' })
  })
})
