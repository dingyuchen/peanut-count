// The matcher wired into the UserLedger DO (PLAN §7, OPS.md "Matcher"): both arrival orders, ambiguity, undo,
// races, holds, the auto-merge setting and the C4 activity feed. Mail is delivered through the Worker's email()
// handler with real DKIM signatures, as in email.test.ts.
import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterAll, expect, it, vi } from 'vitest'
import worker from '../src/index'
import { migrate, schemaVersion, UserLedger } from '../src/ledger-do'
import { schemaV1, schemaV2, schemaV3, schemaV4, schemaV5, schemaV6 } from '../src/ledger-schema'
import type { Json, Op } from '../src/core'
import type { EmailDelivery } from '../src/email'
import { ledgerCore } from '../src/core-wasm'
import { ledgerClient } from '../src/ledger-client'
import { base, fetcher, ledgerFor, login as loginFrom, type Login } from './client'
import { rsaKey, serveKeysOverDoh, signMessage } from './dkim-signer'

import purchase from '../../../crates/peanut-core/templates/fixtures/example-bank/purchase.eml?raw'
import gmailForward from '../../../crates/peanut-core/templates/fixtures/example-bank/gmail-forward.eml?raw'

const dkimKey = await rsaKey()
const doh = serveKeysOverDoh({
  'bank._domainkey.example-bank.test': dkimKey.record, 'mail._domainkey.example.org': dkimKey.record,
})
afterAll(() => doh.mockRestore())

let clientAddress = 0
const login = () => loginFrom(undefined, '198.51.100.' + ++clientAddress)

type Accepted = { op_id: string; seq: number; annotated_body: Json; auto_merge?: { op_id: string; seq: number; body: Json } }
type Push = { head: number; accepted: Accepted[]; rejected: { op_id: string; code: string; reason: string }[] }
type Activity = {
  items: { id: string; kind: string; summary: string; created_at: string; undo?: Json }[]
  next_cursor: string | null
  unmerge_stats: { template: string; merchant: string; auto_merges: number; auto_unmerges: number; unmerges: number }[]
}
type Entry = { flag?: string; payee?: string; meta?: Record<string, string>; links?: string[]
  postings: { account: string; units: { number: string; currency: string } }[] }

function api(user: Login, path: string, method = 'GET', body?: unknown) {
  return fetcher(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + user.access_token } })
}

async function deliver(user: Login, mime: string) {
  const to = (await (await api(user, '/v1/me')).json<{ inbound_address: string }>()).inbound_address
  const bytes = new TextEncoder().encode(mime)
  const setReject = vi.fn()
  await worker.email({
    from: 'bounce@forwarder.test', to, raw: new Blob([bytes]).stream(), rawSize: bytes.byteLength, headers: new Headers(),
    setReject, forward: vi.fn(), reply: vi.fn(), canBeForwarded: true,
  }, env)
  expect(setReject).not.toHaveBeenCalled()
}

// A bank alert signed by the bank, as an auto-forward delivers it. It books only when its signed To names one of the
// user's verified addresses (M4 intake policy); the signer's default h= also covers Content-Transfer-Encoding.
function alert(user: Login, { id = crypto.randomUUID(), kind = 'purchase', date = '2026-12-09', merchant = 'Fictional Mart',
  amount = '1,234.50' } = {}) {
  return signMessage(purchase.replace('synthetic-recipient@example.test', user.email!)
    .replace('<purchase-1@', `<${id}@`).replace('Kind: purchase', `Kind: ${kind}`)
    .replace('Date: 2026-12-09', `Date: ${date}`).replace('Merchant: Fictional Mart', `Merchant: ${merchant}`)
    .replace('1,234.50', amount), { domain: 'example-bank.test', selector: 'bank', key: dkimKey })
}

async function setUp(rules: unknown[] = []) {
  const user = await login()
  for (const [path, body] of [
    ['/v1/settings/allowed_senders', { allowed_senders: ['example-bank.test'] }],
    ['/v1/settings/account_hints', { account_hints: [{ bank: 'example-bank', card_last4: '4242', account: 'Liabilities:Card' }] }],
    ['/v1/settings/category_rules', { category_rules: rules }],
  ] as const) expect((await api(user, path, 'PUT', body)).status).toBe(200)
  const opens = ['Liabilities:Card', 'Expenses:Shopping', 'Expenses:Fuel'].map(account => ({ op_id: crypto.randomUUID(),
    body: { op: 'create', entry: { type: 'open', date: '2026-01-01', account } } }))
  expect((await push(user, opens)).rejected).toEqual([])
  return user
}

const ledger = (user: Login) => ledgerClient(ledgerFor(user.user_id))
const push = (user: Login, ops: Op[]) => ledger(user).push(user.device_id, 0, ops) as Promise<Push>

// A manual entry as a device writes it: the counter-account first, a confirmed flag.
function manual({ amount = '1234.50', payee = 'Fictional Mart', date = '2026-12-09', flag = '*', account = 'Expenses:Shopping' } = {}) {
  return { op_id: crypto.randomUUID(), body: { op: 'create', entry: { type: 'transaction', date, flag, payee,
    narration: 'Groceries', postings: [
      { account, units: { number: amount, currency: 'SGD' } },
      { account: 'Liabilities:Card', units: { number: '-' + amount, currency: 'SGD' } },
    ] } } }
}

async function activity(user: Login, query = '') {
  const response = await api(user, '/v1/activity' + query)
  expect(response.status).toBe(200)
  return response.json<Activity>()
}

// Every committed op, plus the materialized tables checked against the core's view of the history.
async function state(user: Login) {
  return runInDurableObject(ledgerFor(user.user_id), (_, ctx) => {
    const ops = ctx.storage.sql.exec<{ seq: number; op_id: string; author: string; body: string }>(
      'SELECT seq, op_id, author, body FROM ledger_ops ORDER BY seq').toArray()
      .map(row => ({ ...row, body: JSON.parse(row.body) as Record<string, unknown> }))
    const summary = ledgerCore().stateSummary(ops.map(({ op_id, body }) => ({ op_id, body: body as Json })))
    const aliases = ctx.storage.sql.exec('SELECT pattern, payee, account FROM merchant_aliases ORDER BY pattern').toArray()
    expect(aliases).toEqual(summary.aliases.map(({ pattern, payee, account }) => ({ pattern, payee, account })))
    const rows = Object.fromEntries(ctx.storage.sql.exec<{ id: string; flag: string | null; status: string; meta: string | null;
      links: string | null }>('SELECT id, flag, status, meta, links FROM directives').toArray()
      .map(row => [row.id, { ...row, meta: JSON.parse(row.meta ?? '{}') as Record<string, string> }]))
    const merges = ops.filter(op => op.body.op === 'merge')
    const emails = ops.filter(op => op.author === 'email')
    return { ops, rows, aliases, summary, merges, emails }
  })
}

const entryOf = (body: unknown) => (body as { entry: Entry }).entry

it('merges an email that arrives after the manual entry it records', async () => {
  const user = await setUp()
  const entry = manual()
  const pushed = await push(user, [entry])
  expect(pushed.accepted[0].auto_merge).toBeUndefined()
  await deliver(user, await alert(user))

  const { merges, emails, rows, aliases, summary } = await state(user)
  expect(emails).toHaveLength(1)
  const email = emails[0]
  expect(merges).toEqual([expect.objectContaining({ author: 'system', seq: email.seq + 1,
    body: { op: 'merge', keep: entry.op_id, absorb: email.op_id, auto: true } })])
  expect(rows[email.op_id].status).toBe('merged')
  expect(rows[entry.op_id]).toMatchObject({ flag: '*', status: 'active', links: expect.stringContaining('email-') })
  expect(rows[entry.op_id].meta).toMatchObject({ auto_merged: 'true', source: 'email', kind: 'purchase',
    bank_merchant: 'Fictional Mart', extractor_id: 'template:example-bank:v1' })
  expect(aliases).toEqual([{ pattern: 'Fictional Mart', payee: 'Fictional Mart', account: 'Expenses:Shopping' }])
  expect(summary.merges).toEqual([{ merge_op: merges[0].op_id, keep: entry.op_id, absorb: email.op_id, auto: true, undoable: true }])

  const feed = await activity(user)
  expect(feed.items).toEqual([{ id: merges[0].op_id, kind: 'auto_merge', created_at: expect.any(String),
    summary: 'Fictional Mart 1234.50 SGD merged into Fictional Mart (2026-12-09)',
    undo: { op: 'unmerge', merge_op: merges[0].op_id } }])
  expect(feed.unmerge_stats).toEqual([{ template: 'template:example-bank:v1', merchant: 'fictional mart',
    auto_merges: 1, auto_unmerges: 0, unmerges: 0 }])
})

it('merges a manual entry pushed after the email, and reports the merge with the acknowledgment', async () => {
  const user = await setUp()
  await deliver(user, await alert(user))
  const [email] = (await state(user)).emails
  // Pushed with a different payee spelling, a day later and with the postings in device order.
  const entry = manual({ payee: 'FICTIONAL MART PTE LTD', date: '2026-12-10' })
  const pushed = await push(user, [entry])
  expect(pushed.rejected).toEqual([])
  const [ack] = pushed.accepted
  // annotated_body is the create as stored: the merge is the next op, reported alongside it.
  expect(ack.annotated_body).toEqual({ op: 'create', entry: { ...entry.body.entry, flag: undefined } })
  expect(ack.auto_merge).toEqual({ op_id: expect.any(String), seq: ack.seq + 1,
    body: { op: 'merge', keep: entry.op_id, absorb: email.op_id, auto: true } })
  expect(pushed.head).toBe(ack.seq + 1)
  // An idempotent retry gets the same acknowledgment, and pull returns both ops in order.
  expect(await push(user, [entry])).toEqual({ ...pushed, accepted: [ack] })
  const { ops } = await ledger(user).pull(ack.seq - 1, 10)
  expect(ops.map(op => op.op_id)).toEqual([entry.op_id, ack.auto_merge!.op_id])
  expect(ops[0].body).toEqual(ack.annotated_body)

  const { rows } = await state(user)
  expect(rows[email.op_id].status).toBe('merged')
  expect(rows[entry.op_id]).toMatchObject({ flag: '*', status: 'active' })
  expect(rows[entry.op_id].meta.auto_merged).toBe('true')
})

it('only hints two identical coffees and never merges them', async () => {
  const user = await setUp()
  const coffee = { merchant: 'SQ *BLUE BOTTLE', amount: '4.50' }
  await deliver(user, await alert(user, coffee))
  await deliver(user, await alert(user, coffee))
  const { emails } = await state(user)
  expect(emails).toHaveLength(2)
  // The second alert could be a forwarded copy of the first.
  expect(entryOf(emails[1].body).meta?.possible_duplicate_of).toBe(emails[0].op_id)

  const entry = manual({ amount: '4.50', payee: 'Blue Bottle' })
  const [ack] = (await push(user, [entry])).accepted
  expect(ack.auto_merge).toBeUndefined()
  const stored = entryOf(ack.annotated_body)
  // The pushed confirmed entry comes back as a draft with both candidates for review.
  expect(stored.flag).toBe('!')
  expect(stored.meta?.possible_duplicate_of?.split(',').sort()).toEqual(emails.map(email => email.op_id).sort())
  const after = await state(user)
  expect(after.merges).toEqual([])
  expect(Object.values(after.rows).filter(row => row.status !== 'active')).toEqual([])
  expect((await activity(user)).items).toEqual([])

  // Keep both: the hint is dismissed and nothing is merged.
  const dismissed = await push(user, [{ op_id: crypto.randomUUID(), body: { op: 'dismiss_duplicate', target: entry.op_id } }])
  expect(dismissed.rejected).toEqual([])
})

it('undoes an auto-merge with the activity undo op, restoring both entries and forgetting the alias', async () => {
  const user = await setUp()
  const entry = manual()
  await push(user, [entry])
  const before = await runInDurableObject(ledgerFor(user.user_id), (_, ctx) =>
    ctx.storage.sql.exec('SELECT * FROM directives ORDER BY id').toArray())
  await deliver(user, await alert(user))
  const email = (await state(user)).emails[0]
  const merged = await runInDurableObject(ledgerFor(user.user_id), (_, ctx) => ({
    email: ctx.storage.sql.exec('SELECT * FROM directives WHERE id=?', email.op_id).one(),
    postings: ctx.storage.sql.exec('SELECT * FROM postings ORDER BY directive_id, idx').toArray(),
  }))

  const [item] = (await activity(user)).items
  const undone = await push(user, [{ op_id: crypto.randomUUID(), body: item.undo! }])
  expect(undone.rejected).toEqual([])
  const after = await runInDurableObject(ledgerFor(user.user_id), (_, ctx) => ({
    directives: ctx.storage.sql.exec('SELECT * FROM directives ORDER BY id').toArray(),
    postings: ctx.storage.sql.exec('SELECT * FROM postings ORDER BY directive_id, idx').toArray(),
  }))
  // The manual entry is exactly as pushed again, and the email is back as an active draft.
  expect(after.directives).toEqual([...before, { ...merged.email, status: 'active' }]
    .sort((a, b) => String(a.id) < String(b.id) ? -1 : 1))
  expect(after.postings).toEqual(merged.postings)
  const { aliases, summary } = await state(user)
  expect(aliases).toEqual([])
  expect(summary.merges).toEqual([])

  const feed = await activity(user)
  const { undo: _, ...withoutUndo } = item
  expect(feed.items).toEqual([withoutUndo])
  expect(feed.unmerge_stats).toEqual([{ template: 'template:example-bank:v1', merchant: 'fictional mart',
    auto_merges: 1, auto_unmerges: 1, unmerges: 1 }])
  // Undo is single-use.
  const again = await push(user, [{ op_id: crypto.randomUUID(), body: item.undo! }])
  expect(again.rejected.map(op => op.code)).toEqual(['stale_target'])
})

it('rejects a merge that races a void, or an auto-merge, with merged', async () => {
  const user = await setUp()
  expect((await api(user, '/v1/settings', 'PATCH', { auto_merge: false })).status).toBe(204)
  await deliver(user, await alert(user))
  const email = (await state(user)).emails[0]
  const entry = manual()
  await push(user, [entry])
  // Device A voids the email draft while device B, not yet synced, merges it.
  const voided = await push(user, [{ op_id: crypto.randomUUID(), body: { op: 'void', target: email.op_id } }])
  expect(voided.rejected).toEqual([])
  const late = await push(user, [{ op_id: crypto.randomUUID(), body: { op: 'merge', keep: entry.op_id, absorb: email.op_id } }])
  expect(late.rejected.map(op => op.code)).toEqual(['merged'])

  // A manual Merge tapped after the matcher already merged the pair.
  const other = await setUp()
  await deliver(other, await alert(other))
  const otherEmail = (await state(other)).emails[0]
  const otherEntry = manual()
  expect((await push(other, [otherEntry])).accepted[0].auto_merge).toBeDefined()
  const tapped = await push(other, [{ op_id: crypto.randomUUID(),
    body: { op: 'merge', keep: otherEntry.op_id, absorb: otherEmail.op_id } }])
  expect(tapped.rejected.map(op => op.code)).toEqual(['merged'])
})

// One merge, whichever of a concurrent push and email intake commits first: the merge follows the second op.
async function oneMerge(user: Login, entry: Op, pushed: Push) {
  const { merges, emails, rows, summary } = await state(user)
  expect(emails).toHaveLength(1)
  expect(merges).toHaveLength(1)
  expect(merges[0].body).toEqual({ op: 'merge', keep: entry.op_id, absorb: emails[0].op_id, auto: true })
  expect(rows[entry.op_id]).toMatchObject({ flag: '*', status: 'active' })
  expect(rows[emails[0].op_id].status).toBe('merged')
  expect(summary.directives).toMatchObject({ merged: 1, voided: 0 })
  const second = Math.max(emails[0].seq, pushed.accepted[0].seq)
  expect(merges[0].seq).toBe(second + 1)
  expect(pushed.accepted[0].auto_merge?.op_id === merges[0].op_id).toBe(pushed.accepted[0].seq === second)
  return emails[0].seq < pushed.accepted[0].seq ? 'email first' : 'push first'
}

function gate() {
  let open!: () => void
  let arrived!: () => void
  const opened = new Promise<void>(resolve => { open = resolve })
  const reached = new Promise<void>(resolve => { arrived = resolve })
  return { open, reached, pass: async () => { arrived(); await opened } }
}

// Review finding 9: each arrival order is forced while both calls are in flight.
it('merges once when a push lands while the email is on its way to the ledger', async () => {
  const user = await setUp()
  const [mail, entry, door] = [await alert(user), manual(), gate()]
  const ingest = UserLedger.prototype.ingestEmail
  const held = vi.spyOn(UserLedger.prototype, 'ingestEmail').mockImplementationOnce(async function (this: UserLedger,
    delivery: EmailDelivery) {
    await door.pass()
    return ingest.call(this, delivery)
  })
  try {
    const intake = deliver(user, mail)
    await door.reached
    const pushed = await push(user, [entry])
    door.open()
    await intake
    expect(await oneMerge(user, entry, pushed)).toBe('push first')
  } finally {
    held.mockRestore()
  }
})

it('merges once when a push arrives while the email is being committed', async () => {
  const user = await setUp()
  const [mail, entry, door] = [await alert(user), manual(), gate()]
  // Hold the ledger inside the intake's blockConcurrencyWhile, after the email op committed.
  const ledgerPrototype = UserLedger.prototype as unknown as { scheduleBackup(): Promise<void> }
  const backup = ledgerPrototype.scheduleBackup
  const held = vi.spyOn(ledgerPrototype, 'scheduleBackup').mockImplementationOnce(async function (this: UserLedger) {
    await door.pass()
    return backup.call(this)
  })
  try {
    const intake = deliver(user, mail)
    await door.reached
    let landed = false
    const pushing = push(user, [entry]).then(result => { landed = true; return result })
    await new Promise(resolve => setTimeout(resolve, 20))
    // The push waits for the intake to finish.
    expect(landed).toBe(false)
    door.open()
    const [pushed] = await Promise.all([pushing, intake])
    expect(await oneMerge(user, entry, pushed)).toBe('email first')
  } finally {
    held.mockRestore()
  }
})

it('serializes staggered concurrent pushes and email intakes into one merge each', async () => {
  // Sign-in mocks the mailer, so accounts are set up one at a time; only the intake races the push. Staggered
  // pushes land before, during and after the intake's own awaits (MIME parsing, D1, DKIM). Which order each
  // run takes depends on timing; the two tests above force each one.
  const users: Login[] = []
  for (let n = 0; n < 6; n++) users.push(await setUp())
  await Promise.all(users.map(async (user, n) => {
    const mail = await alert(user)
    const entry = manual()
    const intake = deliver(user, mail)
    await new Promise(resolve => setTimeout(resolve, [0, 2, 5, 10, 20, 60][n]))
    const pushed = await push(user, [entry])
    await intake
    await oneMerge(user, entry, pushed)
  }))
})

it('settles a hold automatically only through a known alias', async () => {
  const user = await setUp()
  const fuel = { merchant: 'Fictional Fuel', amount: '150.00' }
  await deliver(user, await alert(user, { ...fuel, kind: 'auth_hold' }))
  await deliver(user, await alert(user, { ...fuel, amount: '165.00' }))
  let { emails, merges } = await state(user)
  const [hold, settled] = emails
  // Within 25%, but no alias links the merchant yet: only a hint.
  expect(merges).toEqual([])
  expect(entryOf(settled.body).meta?.possible_duplicate_of).toBe(hold.op_id)

  // The user merges the pair, which teaches the alias.
  const merged = await push(user, [{ op_id: crypto.randomUUID(), body: { op: 'merge', keep: hold.op_id, absorb: settled.op_id } }])
  expect(merged.rejected).toEqual([])
  expect((await state(user)).aliases).toEqual([{ pattern: 'Fictional Fuel', payee: 'Fictional Fuel', account: 'Expenses:Uncategorized' }])

  // The next hold and its settlement, three days later, merge on their own.
  await deliver(user, await alert(user, { ...fuel, kind: 'auth_hold', date: '2026-12-12' }))
  await deliver(user, await alert(user, { ...fuel, amount: '172.50', date: '2026-12-12' }))
  ;({ emails, merges } = await state(user))
  const [, , nextHold, nextSettled] = emails
  expect(entryOf(nextHold.body).meta?.possible_duplicate_of).toBeUndefined()
  expect(merges.at(-1)).toMatchObject({ author: 'system',
    body: { op: 'merge', keep: nextHold.op_id, absorb: nextSettled.op_id, auto: true } })
  const rows = await runInDurableObject(ledgerFor(user.user_id), (_, ctx) => ({
    hold: ctx.storage.sql.exec('SELECT flag, meta FROM directives WHERE id=?', nextHold.op_id).one(),
    amount: ctx.storage.sql.exec('SELECT units_num FROM postings WHERE directive_id=? AND idx=0', nextHold.op_id).one(),
  }))
  // The settled amount replaces the hold amount. Only the user confirms the entry (review finding 3).
  expect(rows.hold.flag).toBe('!')
  expect(JSON.parse(rows.hold.meta as string)).toMatchObject({ kind: 'purchase', auto_merged: 'true' })
  expect(rows.amount.units_num).toBe('-172.50')
})

it('hints instead of merging when auto-merge is off, and merges again once it is back on', async () => {
  const user = await setUp()
  expect((await api(user, '/v1/settings', 'PATCH', { auto_merge: false })).status).toBe(204)
  await deliver(user, await alert(user))
  const first = manual()
  const [ack] = (await push(user, [first])).accepted
  expect(ack.auto_merge).toBeUndefined()
  expect(entryOf(ack.annotated_body)).toMatchObject({ flag: '!',
    meta: { possible_duplicate_of: (await state(user)).emails[0].op_id } })
  expect((await state(user)).merges).toEqual([])

  expect((await api(user, '/v1/settings', 'PATCH', { auto_merge: true })).status).toBe(204)
  const second = manual({ amount: '20.00', date: '2026-12-11' })
  await push(user, [second])
  await deliver(user, await alert(user, { amount: '20.00', date: '2026-12-11' }))
  expect((await state(user)).merges).toHaveLength(1)
})

it('hints, never merges, a manual forward of an alert that was also auto-forwarded', async () => {
  const user = await setUp()
  await deliver(user, await alert(user, { id: 'purchase-1' }))
  // The same alert forwarded by hand from the user's verified address: the inline forward drops the original
  // Message-ID and reformats the date, so the hard fingerprint differs.
  const forwarded = gmailForward.replace('tester@example.test', user.email!)
  await deliver(user, await signMessage(forwarded, { domain: 'example.org', selector: 'mail', key: dkimKey }))
  const { emails, merges } = await state(user)
  expect(emails).toHaveLength(2)
  expect(entryOf(emails[0].body).meta?.email_fingerprint).not.toBe(entryOf(emails[1].body).meta?.email_fingerprint)
  expect(entryOf(emails[1].body).meta?.possible_duplicate_of).toBe(emails[0].op_id)
  expect(merges).toEqual([])

  // A later manual entry matches both copies, so it is not merged either.
  const [ack] = (await push(user, [manual()])).accepted
  expect(ack.auto_merge).toBeUndefined()
  expect(entryOf(ack.annotated_body).meta?.possible_duplicate_of?.split(',').sort())
    .toEqual(emails.map(email => email.op_id).sort())
})

it('lists automatic categorizations with an amend that undoes them, and pages the feed', async () => {
  const user = await setUp([{ id: 'shopping', priority: 1, match: 'fictional mart', account: 'Expenses:Shopping' }])
  for (const date of ['2026-12-01', '2026-12-03', '2026-12-05']) await deliver(user, await alert(user, { date }))
  const { emails } = await state(user)
  const first = await activity(user, '?limit=2')
  expect(first.items.map(item => item.id)).toEqual([emails[2].op_id, emails[1].op_id])
  expect(first.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/)
  const second = await activity(user, '?limit=2&cursor=' + first.next_cursor)
  expect(second.next_cursor).toBeNull()
  const [item] = second.items
  expect(item).toMatchObject({ id: emails[0].op_id, kind: 'auto_categorize',
    summary: 'Fictional Mart 1234.50 SGD categorized as Expenses:Shopping' })
  const undo = item.undo as { op: string; target: string; entry: Entry }
  expect(undo).toMatchObject({ op: 'amend', target: emails[0].op_id })
  expect(undo.entry.postings.map(posting => posting.account)).toEqual(['Liabilities:Card', 'Expenses:Uncategorized'])

  expect((await push(user, [{ op_id: crypto.randomUUID(), body: undo as unknown as Json }])).rejected).toEqual([])
  const after = await activity(user)
  expect(after.items.find(entry => entry.id === item.id)?.undo).toBeUndefined()
  expect(after.items.filter(entry => entry.undo)).toHaveLength(2)
  for (const query of ['?limit=0', '?limit=201', '?cursor=MA', '?cursor=%2F%2F']) expect((await api(user, '/v1/activity' + query)).status).toBe(400)
})

// Review finding 5: the undo is a full-entry amend built at intake. Replayed after another edit, it would silently
// erase that edit, so it is refused once anything else touched the entry, and it works once.
it('refuses a stale auto-categorization undo and accepts each undo once', async () => {
  const user = await setUp([{ id: 'shopping', priority: 1, match: 'fictional mart', account: 'Expenses:Shopping' }])
  await deliver(user, await alert(user))
  const [item] = (await activity(user)).items
  const undo = item.undo as { op: string; target: string; entry: Entry }
  expect(undo).toMatchObject({ op: 'amend', target: item.id })

  // Device B edits the draft while device A still shows the activity item.
  const edited = { ...undo.entry, payee: 'Team lunch',
    postings: [undo.entry.postings[0], { ...undo.entry.postings[1], account: 'Expenses:Fuel' }] }
  const amend = await push(user, [{ op_id: crypto.randomUUID(), body: { op: 'amend', target: item.id, entry: edited } }])
  expect(amend.rejected).toEqual([])
  const stale = await push(user, [{ op_id: crypto.randomUUID(), body: item.undo! }])
  expect(stale.rejected.map(op => op.code)).toEqual(['stale_target'])
  const after = await runInDurableObject(ledgerFor(user.user_id), (_, ctx) => ({
    directive: ctx.storage.sql.exec('SELECT payee FROM directives WHERE id=?', item.id).one(),
    counter: ctx.storage.sql.exec('SELECT account FROM postings WHERE directive_id=? AND idx=1', item.id).one(),
  }))
  expect(after).toEqual({ directive: { payee: 'Team lunch' }, counter: { account: 'Expenses:Fuel' } })

  // An untouched draft is undone once; the same undo pushed again under a new op_id is refused.
  await deliver(user, await alert(user, { date: '2026-12-05' }))
  const fresh = (await activity(user)).items.find(entry => entry.id !== item.id && entry.undo)!
  expect((await push(user, [{ op_id: crypto.randomUUID(), body: fresh.undo! }])).rejected).toEqual([])
  const again = await push(user, [{ op_id: crypto.randomUUID(), body: fresh.undo! }])
  expect(again.rejected.map(op => op.code)).toEqual(['stale_target'])
  // Key order does not matter.
  const reordered = Object.fromEntries(Object.entries(item.undo as Record<string, Json>).reverse())
  expect((await push(user, [{ op_id: crypto.randomUUID(), body: reordered }])).rejected.map(op => op.code))
    .toEqual(['stale_target'])
})

// The matcher's tables are schema v7, after M4's intake columns (v5, v6). A ledger already at v6 must gain them.
it('migrates a v6 ledger to v7 with the activity and merge-stats tables, keeping its history', async () => {
  const stub = ledgerFor(crypto.randomUUID())
  await runInDurableObject(stub, async (instance: UserLedger, ctx) => {
    await ctx.storage.deleteAll()
    for (const schema of [schemaV1, schemaV2, schemaV3, schemaV4, schemaV5, schemaV6]) ctx.storage.sql.exec(schema)
    ctx.storage.kv.put('user_version', 6)
    ctx.storage.sql.exec(`INSERT INTO ledger_ops(op_id,author,body,created_at) VALUES(?,?,?,?)`, crypto.randomUUID(),
      'system', JSON.stringify({ op: 'create', entry: { type: 'open', date: '2026-01-01', account: 'Assets:Cash' } }),
      '2026-12-09T02:00:00.000Z')
    const tables = () => ctx.storage.sql.exec<{ name: string }>(`SELECT name FROM sqlite_master
      WHERE type='table' AND name IN ('activity','merge_stats') ORDER BY name`).toArray().map(row => row.name)
    expect(tables()).toEqual([])
    expect(schemaVersion).toBe(7)
    expect(migrate(ctx.storage)).toBe(6)
    expect(ctx.storage.kv.get('user_version')).toBe(7)
    expect(tables()).toEqual(['activity', 'merge_stats'])
    expect(ctx.storage.sql.exec('SELECT count(*) AS n FROM ledger_ops').one().n).toBe(1)
    expect(instance.activity(50, null)).toEqual({ items: [], next_cursor: null, unmerge_stats: [] })
    // Running it again changes nothing.
    expect(migrate(ctx.storage)).toBe(7)
    expect(tables()).toEqual(['activity', 'merge_stats'])
  })
})
