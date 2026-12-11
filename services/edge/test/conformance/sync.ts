import { describe, expect, it } from 'vitest'

type Client = { access_token: string; device_id: string }
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>
type Op = { op_id: string; body: unknown }
type Pull = { head: number; more: boolean; ops: (Op & { seq: number })[] }
type Push = { head: number; accepted: { op_id: string; seq: number; annotated_body: unknown }[]
  rejected: { op_id: string; code: string; reason: string }[] }
const open = (account: string): Op => ({ op_id: crypto.randomUUID(), body: { type: 'open', date: '2026-01-01', account } })

// `client` supplies an isolated authenticated ledger; `addDevice` signs another device in to the same ledger.
// All assertions use public HTTP.
export function syncConformance<C extends Client>(baseURL: string, fetcher: Fetcher, client: () => Promise<C>,
  addDevice: (c: C) => Promise<Client>) {
  const url = new URL('/v1/sync', baseURL).href
  const headers = (c: Client) => ({ Authorization: 'Bearer ' + c.access_token, 'Content-Type': 'application/json' })
  const get = (c: Client, query = '') => fetcher(url + query, { headers: headers(c) })
  async function pull(c: Client, query = '') {
    const r = await get(c, query)
    expect(r.status).toBe(200)
    return r.json() as Promise<Pull>
  }
  async function push(c: Client, base_seq: number, ops: Op[]) {
    const r = await fetcher(url, { method: 'POST', headers: headers(c), body: JSON.stringify({ device_id: c.device_id, base_seq, ops }) })
    expect(r.status).toBe(200)
    return r.json() as Promise<Push>
  }
  describe('sync protocol v1', () => {
    it('requires bearer authentication for pull and push', async () => {
      for (const method of ['GET', 'POST']) {
        const response = await fetcher(url, { method })
        expect(response.status).toBe(401)
        expect(await response.json()).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } })
      }
    })
    it('returns the original sequence and canonical body on retry', async () => {
      const c = await client()
      const { head } = await pull(c)
      const op = open('Assets:Conformance')
      const first = await push(c, head, [op])
      expect(first.accepted).toHaveLength(1)
      expect(first.accepted[0]).toMatchObject({ op_id: op.op_id, seq: head + 1 })
      expect(await push(c, head, [op])).toEqual(first)
      const page = await pull(c, '?since=' + head)
      expect(page.ops).toEqual([{ op_id: op.op_id, seq: head + 1, body: first.accepted[0].annotated_body }])
    })
    it('accepts a stale base and returns a gap in sequence order with pagination', async () => {
      const c = await client()
      const { head } = await pull(c)
      const ops = ['Assets:One', 'Assets:Two', 'Assets:Three'].map(open)
      expect((await push(c, head, ops.slice(0, 2))).accepted).toHaveLength(2)
      expect((await push(c, head, ops.slice(2))).accepted).toHaveLength(1)
      const a = await pull(c, `?since=${head}&limit=2`)
      const b = await pull(c, `?since=${a.ops[1].seq}&limit=2`)
      expect([a.more, b.more]).toEqual([true, false])
      expect([a.head, b.head]).toEqual([head + 3, head + 3])
      expect([...a.ops, ...b.ops].map(op => op.seq)).toEqual([head + 1, head + 2, head + 3])
      expect([...a.ops, ...b.ops].map(op => op.op_id)).toEqual(ops.map(op => op.op_id))
      expect(await pull(c, '?since=' + b.head)).toEqual({ ops: [], head: b.head, more: false, min_client_version: '0.1.0' })
    })
    it('validates a stale-base push against ops committed after its base_seq', async () => {
      const a = await client()
      const b = await addDevice(a)
      const { head } = await pull(a)
      const [x, y] = [open('Assets:Stale'), open('Expenses:Stale')]
      expect((await push(a, head, [x, y])).accepted).toHaveLength(2)
      // Device b has not pulled: its transaction is only valid because of a's later opens, and its
      // duplicate open is only invalid because of them.
      const spend = { op_id: crypto.randomUUID(), body: { type: 'transaction', date: '2026-02-01', narration: 'Stale base',
        postings: [{ account: 'Expenses:Stale', units: { number: '3', currency: 'USD' } },
          { account: 'Assets:Stale', units: { number: '-3', currency: 'USD' } }] } }
      const duplicate = { ...open('Assets:Stale') }
      const result = await push(b, head, [spend, duplicate])
      expect(result.accepted.map(op => [op.op_id, op.seq])).toEqual([[spend.op_id, head + 3]])
      expect(result.rejected).toEqual([{ op_id: duplicate.op_id, code: 'invariant', reason: expect.any(String) }])
      expect((await pull(a, '?since=' + head)).ops.map(op => op.op_id)).toEqual([x.op_id, y.op_id, spend.op_id])
    })
    it('applies later ops in one push against earlier ones from the same push', async () => {
      const c = await client()
      const { head } = await pull(c)
      const [x, y] = [open('Assets:Batch'), open('Expenses:Batch')]
      const spend = { op_id: crypto.randomUUID(), body: { type: 'transaction', date: '2026-02-01', narration: 'Same batch',
        postings: [{ account: 'Expenses:Batch', units: { number: '1', currency: 'USD' } },
          { account: 'Assets:Batch', units: { number: '-1', currency: 'USD' } }] } }
      const result = await push(c, head, [x, y, spend])
      expect(result.rejected).toEqual([])
      expect(result.accepted.map(op => op.seq)).toEqual([head + 1, head + 2, head + 3])
    })
    it('returns per-op invariant and schema rejections and commits later valid ops', async () => {
      const c = await client()
      const { head } = await pull(c)
      const first = open('Assets:Source')
      const invalid = { op_id: crypto.randomUUID(), body: { type: 'transaction', date: '2026-02-01',
        narration: 'Unbalanced conformance fixture', postings: [{ account: 'Assets:Source', units: { number: '1', currency: 'USD' } }] } }
      const malformed = { op_id: crypto.randomUUID(), body: { type: 'unknown' } }
      const last = open('Expenses:Meals')
      expect((await push(c, head, [first])).accepted[0].seq).toBe(head + 1)
      const result = await push(c, head, [invalid, malformed, last])
      expect(result.rejected).toEqual([{ op_id: invalid.op_id, code: 'invariant', reason: expect.any(String) },
        { op_id: malformed.op_id, code: 'schema', reason: expect.any(String) }])
      expect(result.accepted.map(op => [op.op_id, op.seq])).toEqual([[last.op_id, head + 2]])
    })
    it('validates the pull range including the maximum page size', async () => {
      const c = await client()
      for (const query of ['?limit=0', '?limit=1001', '?limit=1.5', '?since=-1']) {
        const r = await get(c, query)
        expect(r.status).toBe(400)
        expect(await r.json()).toMatchObject({ error: { code: expect.any(String) } })
      }
      expect((await get(c, '?limit=1000')).status).toBe(200)
    })
  })
}
