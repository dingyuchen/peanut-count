import type { LedgerCore, Op, PostingRow } from '../src/core'
import { object } from '../src/http'

// Fixture projection only. The conformance rejection is a genuinely unbalanced transaction
// when submitted to a real backend. Its narration selects the stubbed response here.
export class FakeCore implements LedgerCore {
  version() { return { core: 'fixture', format: 1 } }
  check() { return { ok: true as const } }
  apply(_ops: Op[], { op_id, body }: Op) {
    if (!object(body) || typeof body.date !== 'string' || typeof body.type !== 'string' ||
      !['transaction', 'open', 'close', 'price', 'balance', 'commodity', 'reverse'].includes(body.type))
      throw Object.assign(new Error('Malformed entry'), { code: 'schema' })
    if (body.invalid || body.narration === 'Unbalanced conformance fixture')
      throw Object.assign(new Error('Fixture invariant failure'), { code: 'invariant' })
    const postings: PostingRow[] = []
    for (const [idx, item] of (Array.isArray(body.postings) ? body.postings : []).entries()) {
      if (!object(item) || typeof item.account !== 'string' || !object(item.units) ||
        typeof item.units.number !== 'string' || typeof item.units.currency !== 'string')
        throw Object.assign(new Error('Malformed posting'), { code: 'schema' })
      postings.push({ directive_id: op_id, idx, account: item.account, units_num: item.units.number,
        units_ccy: item.units.currency, cost_num: null, cost_ccy: null, price_num: null, price_ccy: null })
    }
    return { body, directives: [{ id: op_id, type: body.type, date: body.date, flag: body.type === 'transaction' ? '*' : null,
      payee: typeof body.payee === 'string' ? body.payee : null, narration: typeof body.narration === 'string' ? body.narration : null,
      meta: null, links: null, tags: null, status: 'active' }], postings, status_changes: [] }
  }
  export(ops: Op[]) {
    return { beancount: ops.map(({ body }) => object(body) ? `${body.date} ${body.type} ${body.account ?? ''}\n` : '').join('') }
  }
}
