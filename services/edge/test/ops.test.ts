import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Json, Op } from '../src/core'
import { ledgerCore } from '../src/core-wasm'
import { ledgerFor, login, post, type Login } from './client'

type Push = { head: number; accepted: { op_id: string; seq: number; annotated_body: Json }[]
  rejected: { op_id: string; code: string; reason: string }[] }

const id = () => crypto.randomUUID()
const coffee = (number: string, second: string) => [
  { account: 'Assets:Cash', units: { number: '-' + number, currency: 'SGD' } },
  { account: second, units: { number, currency: 'SGD' } }]
const manual = { type: 'transaction', date: '2026-01-05', flag: '!', payee: 'Blue Bottle', narration: 'Coffee',
  postings: coffee('4.50', 'Expenses:Coffee') }
const email = { type: 'transaction', date: '2026-01-05', flag: '!', payee: 'SQ *BLUE BOTTLE', narration: 'Card purchase',
  links: ['email-8f3a1c'], meta: { source: 'email', bank_merchant: 'SQ *BLUE BOTTLE', kind: 'purchase' },
  postings: coffee('4.50', 'Expenses:Uncategorized') }

async function push(a: Login, ops: Op[]) {
  const response = await post('/v1/sync', { device_id: a.device_id, base_seq: 0, ops }, a.access_token)
  expect(response.status).toBe(200)
  return response.json<Push>()
}

// The materialized tables, checked against the core's own view of the committed history.
async function tables(a: Login) {
  return runInDurableObject(ledgerFor(a.user_id), (_, ctx) => {
    const history = ctx.storage.sql.exec<{ op_id: string; body: string }>('SELECT op_id, body FROM ledger_ops ORDER BY seq')
      .toArray().map(row => ({ op_id: row.op_id, body: JSON.parse(row.body) as Json }))
    const summary = ledgerCore().stateSummary(history)
    const aliases = ctx.storage.sql.exec('SELECT pattern, payee, account FROM merchant_aliases ORDER BY pattern').toArray()
    expect(aliases).toEqual(summary.aliases.map(({ pattern, payee, account }) => ({ pattern, payee, account })))
    const counts = Object.fromEntries(ctx.storage.sql.exec<{ status: string; n: number }>(
      'SELECT status, count(*) AS n FROM directives GROUP BY status').toArray().map(row => [row.status, row.n]))
    expect({ active: 0, voided: 0, merged: 0, ...counts }).toEqual(summary.directives)
    const rows = ctx.storage.sql.exec<{ id: string; flag: string | null; links: string | null; meta: string | null; status: string }>(
      'SELECT id, flag, links, meta, status FROM directives').toArray()
    return { aliases, rows: Object.fromEntries(rows.map(row => [row.id, row])), summary }
  })
}

it('stores canonical v2 bodies and applies merge, unmerge and void to the materialized tables', async () => {
  const a = await login()
  const [open, keep, absorb, merge] = [id(), id(), id(), id()]
  const created = await push(a, [
    { op_id: open, body: { type: 'open', date: '2026-01-01', account: 'Expenses:Coffee' } },
    { op_id: keep, body: { op: 'create', entry: manual } },
    { op_id: absorb, body: { op: 'create', entry: email } },
    { op_id: merge, body: { op: 'merge', keep, absorb, auto: true } },
  ])
  expect(created.rejected).toEqual([])
  // A v1 bare entry is stored as its canonical v2 create.
  expect(created.accepted[0].annotated_body).toEqual({ op: 'create',
    entry: { type: 'open', date: '2026-01-01', account: 'Expenses:Coffee', booking: 'STRICT', currencies: [] } })
  expect(created.accepted[3].annotated_body).toEqual({ op: 'merge', keep, absorb, auto: true })

  let state = await tables(a)
  expect(state.aliases).toEqual([{ pattern: 'SQ *BLUE BOTTLE', payee: 'Blue Bottle', account: 'Expenses:Coffee' }])
  expect(state.rows[absorb].status).toBe('merged')
  // An automatic merge leaves the manual draft a draft (OPS.md merge, step 2).
  expect(state.rows[keep]).toMatchObject({ flag: '!', status: 'active', links: '["email-8f3a1c"]' })
  expect(JSON.parse(state.rows[keep].meta!)).toMatchObject({ auto_merged: 'true', source: 'email' })
  expect(state.summary.merges).toEqual([{ merge_op: merge, keep, absorb, auto: true, undoable: true }])

  const undo = await push(a, [{ op_id: id(), body: { op: 'unmerge', merge_op: merge } }])
  expect(undo.rejected).toEqual([])
  state = await tables(a)
  expect(state.aliases).toEqual([])
  expect(state.rows[absorb].status).toBe('active')
  expect(state.rows[keep]).toMatchObject({ flag: '!', status: 'active', links: null, meta: null })

  const voided = id()
  const last = await push(a, [
    { op_id: voided, body: { op: 'void', target: absorb } },
    { op_id: id(), body: { op: 'amend', target: absorb, entry: email } },
    { op_id: id(), body: { op: 'void', target: id() } },
    { op_id: id(), body: { op: 'unmerge', merge_op: merge } },
  ])
  expect(last.accepted.map(op => op.op_id)).toEqual([voided])
  expect(last.rejected.map(op => op.code)).toEqual(['merged', 'stale_target', 'stale_target'])
  state = await tables(a)
  expect(state.rows[absorb].status).toBe('voided')
})

it('voids a hold-absorbing draft only past Undo, and then returns the hold for review', async () => {
  const a = await login()
  const [open, keep, hold, merge] = [id(), id(), id(), id()]
  const holdEntry = { ...email, links: ['email-h0'], meta: { ...email.meta, kind: 'auth_hold' },
    postings: coffee('55.00', 'Expenses:Uncategorized') }
  const created = await push(a, [
    { op_id: open, body: { op: 'create', entry: { type: 'open', date: '2026-01-01', account: 'Expenses:Coffee' } } },
    { op_id: keep, body: { op: 'create', entry: { ...manual, postings: coffee('50.00', 'Expenses:Coffee') } } },
    { op_id: hold, body: { op: 'create', entry: holdEntry } },
    { op_id: merge, body: { op: 'merge', keep, absorb: hold, auto: true } },
  ])
  expect(created.rejected).toEqual([])
  let state = await tables(a)
  // Absorbing a hold leaves keep a draft hold, and Undo is still possible.
  expect(state.rows[keep]).toMatchObject({ flag: '!', status: 'active' })
  expect(state.rows[hold].status).toBe('merged')
  expect(state.aliases).toHaveLength(1)

  const early = await push(a, [{ op_id: id(), body: { op: 'void', target: keep } }])
  expect(early.rejected).toEqual([{ op_id: expect.any(String), code: 'invariant', reason: expect.stringContaining('unmerge first') }])

  // Categorizing the draft ends Undo; the void then ends the merge and returns the hold.
  const voided = id()
  const result = await push(a, [
    { op_id: id(), body: { op: 'amend', target: keep, entry: { ...manual, narration: 'Dinner' } } },
    { op_id: voided, body: { op: 'void', target: keep } },
    { op_id: id(), body: { op: 'unmerge', merge_op: merge } },
  ])
  expect(result.accepted.map(op => op.annotated_body)).toEqual([
    expect.objectContaining({ op: 'amend', target: keep }), { op: 'void', target: keep }])
  expect(result.rejected.map(op => op.code)).toEqual(['stale_target'])
  state = await tables(a)
  expect(state.rows[keep].status).toBe('voided')
  expect(state.rows[hold]).toMatchObject({ flag: '!', status: 'active', links: '["email-h0"]' })
  expect(state.aliases).toEqual([])
  expect(state.summary.merges).toEqual([])
})
