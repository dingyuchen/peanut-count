import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { base, fetcher, ledgerFor, login, post } from './client'

type Pull = { head: number; more: boolean; ops: { seq: number; op_id: string; body: Record<string, unknown> }[] }

it('provisions the ledger through the real core on magic-link signup, once per account', async () => {
  const email = crypto.randomUUID() + '@example.org'
  const first = await login(email)
  const auth = { Authorization: 'Bearer ' + first.access_token }
  const pull = async () => (await fetcher(base + '/v1/sync?since=0', { headers: auth })).json<Pull>()

  const provisioned = await pull()
  expect(provisioned).toMatchObject({ head: 2, more: false })
  expect(provisioned.ops.map(op => op.body)).toEqual(['Assets:Cash', 'Expenses:Uncategorized'].map(account =>
    ({ op: 'create', entry: { type: 'open', date: '1970-01-01', account, booking: 'STRICT', currencies: [] } })))
  expect(await runInDurableObject(ledgerFor(first.user_id), (_, ctx) =>
    ctx.storage.sql.exec('SELECT DISTINCT author FROM ledger_ops').toArray())).toEqual([{ author: 'system' }])

  const lunch = { op_id: crypto.randomUUID(), body: { type: 'transaction', date: '2026-03-04', payee: 'Hawker', narration: 'Lunch',
    postings: [{ account: 'Expenses:Uncategorized', units: { number: '4.50', currency: 'SGD' } },
      { account: 'Assets:Cash', units: { number: '-4.50', currency: 'SGD' } }] } }
  const pushed = await (await post('/v1/sync', { device_id: first.device_id, base_seq: 2, ops: [lunch] }, first.access_token)).json()
  expect(pushed).toMatchObject({ accepted: [{ op_id: lunch.op_id, seq: 3 }], rejected: [], head: 3 })

  const exported = await (await fetcher(base + '/v1/export.beancount', { headers: auth })).text()
  expect(exported).toContain('2026-03-04 * "Hawker" "Lunch"')
  expect(exported).toContain('Assets:Cash  -4.50 SGD')

  // Signing in again (new link, new device) reuses the account and does not provision twice.
  const again = await login(email)
  expect(again.user_id).toBe(first.user_id)
  expect(again.device_id).not.toBe(first.device_id)
  expect((await pull()).head).toBe(3)
})
