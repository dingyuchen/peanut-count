import { ledgerClient } from '../src/ledger-client'
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { login, ledgerFor } from './client'

it('migrates an empty ledger, initializes once and serializes concurrent writes', async () => {
  const { user_id } = await login()
  const stub = ledgerFor(user_id)
  const ledger = ledgerClient(stub)
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.kv.get('user_version'))).toBe(1)
  const start = (await ledger.pull(0, 10)).head
  await stub.init()
  const op = { op_id: crypto.randomUUID(), body: { type: 'transaction', date: '2026-01-01', narration: 'Lunch',
    postings: [{ account: 'Expenses:Uncategorized', units: { number: '2', currency: 'SGD' } },
      { account: 'Assets:Cash', units: { number: '-2', currency: 'SGD' } }] } }
  const results = await Promise.all([ledger.push('a', start, [op]), ledger.push('b', start, [op]),
    ledger.push('b', start, [{ ...op, op_id: crypto.randomUUID() }])])
  expect(results[0].accepted[0].seq).toBe(results[1].accepted[0].seq)
  expect((await ledger.pull(start, 10)).head).toBe(start + 2)
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec('SELECT * FROM postings').toArray())).toHaveLength(4)
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  const prefix = 'users/' + user_id + '/' + (start + 2)
  const gz = (await env.BACKUPS.get(prefix + '.ndjson.gz'))!.body.pipeThrough(new DecompressionStream('gzip'))
  const log = await new Response(gz).text()
  expect(log.trim().split('\n').map(line => JSON.parse(line).seq)).toEqual(Array.from({ length: start + 2 }, (_, i) => i + 1))
  expect(await (await env.BACKUPS.get(prefix + '.beancount'))!.text()).toBe(await stub.exportBeancount())
})
