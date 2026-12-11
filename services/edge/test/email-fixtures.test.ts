import { expect, it } from 'vitest'
import { ledgerCore } from '../src/core-wasm'
import type { EmailLookups, EmailParse, MatchRequest, Op } from '../src/core'
import { emailInput, parseMime } from '../src/email'

type Golden = { lookups: Partial<EmailLookups>; result: EmailParse }
const fixtures = import.meta.glob<string>('../../../crates/peanut-core/templates/fixtures/*/*.eml', {
  eager: true, query: '?raw', import: 'default',
})
const expected = import.meta.glob<Golden>('../../../crates/peanut-core/templates/fixtures/*/*.expected.json', {
  eager: true, import: 'default',
})
const templates = import.meta.glob('../../../crates/peanut-core/templates/*.toml', { eager: true, query: '?raw' })

// Hard fingerprints cannot equate a direct alert with an inline forward of it (CONTRACTS "Email deduplication
// boundary"). The matcher does: the second copy is committed as a draft that names the first, and is never merged.
it('matches equivalent direct and inline-forwarded alerts with different hard fingerprints', async () => {
  const core = ledgerCore()
  const lookups: EmailLookups = { account_hints: [{ bank: 'example-bank', card_last4: '4242', account: 'Liabilities:Card' }],
    category_rules: [], merchant_aliases: [], payee_history: [] }
  const parse = async (name: string) => {
    const path = Object.keys(fixtures).find(key => key.endsWith(`/example-bank/${name}.eml`))!
    const parsed = core.parseEmail(emailInput(await parseMime(fixtures[path])), lookups)
    if (parsed.status !== 'parsed') throw new Error(`${name} did not parse`)
    return parsed
  }
  const [direct, forwarded] = [await parse('purchase'), await parse('gmail-forward')]
  expect(direct.fingerprint).not.toBe(forwarded.fingerprint)
  const history: Op[] = ['Liabilities:Card', 'Expenses:Uncategorized'].map(account => ({ op_id: 'open-' + account,
    body: { op: 'create', entry: { type: 'open', date: '2026-01-01', account } } }))
  const match: MatchRequest = { source: 'email', settings: { auto_merge: true }, merchant_aliases: [], merge_op_id: 'merge-1' }
  const first = core.apply(history, { op_id: 'direct', body: direct.op_body }, match)
  expect(first.match).toEqual({ outcome: 'create', candidates: [] })
  history.push({ op_id: 'direct', body: first.body })
  const second = core.apply(history, { op_id: 'forwarded', body: forwarded.op_body }, match)
  expect(second.match).toMatchObject({ outcome: 'create_with_hint', possible_duplicate_of: ['direct'],
    candidates: [{ id: 'direct', relation: 'duplicate', exact_amount: true, days: 0, auto: false }] })
  expect(second.merge).toBeUndefined()
  expect(second.body).toMatchObject({ op: 'create', entry: { flag: '!', meta: { possible_duplicate_of: 'direct' } } })
})

it('has a golden pair for each fixture and a corpus for every template', () => {
  expect(Object.keys(fixtures).length).toBeGreaterThanOrEqual(3)
  expect(Object.keys(fixtures).map(path => path.replace(/\.eml$/, '.expected.json')).sort())
    .toEqual(Object.keys(expected).sort())
  const issuers = Object.keys(templates).map(path => /\/([^/]+)\.toml$/.exec(path)![1])
  expect([...new Set(Object.keys(fixtures).map(path => path.split('/').at(-2)))].sort()).toEqual(issuers.sort())
  for (const issuer of issuers) {
    expect(Object.keys(fixtures).filter(path => path.includes(`/fixtures/${issuer}/`)).length).toBeGreaterThanOrEqual(3)
  }
})

for (const [path, raw] of Object.entries(fixtures)) {
  it(`parses ${path.split('/').slice(-2).join('/')}`, async () => {
    const golden = expected[path.replace(/\.eml$/, '.expected.json')]
    const email = emailInput(await parseMime(raw))
    const core = ledgerCore()
    expect(core.fingerprint(email)).toEqual({ fingerprint: golden.result.fingerprint })
    expect(core.parseEmail(email, {
      account_hints: [], category_rules: [], merchant_aliases: [], payee_history: [], ...golden.lookups,
    })).toEqual(golden.result)
  })
}
