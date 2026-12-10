import { expect, it } from 'vitest'
import { ledgerCore } from '../src/core-wasm'
import type { EmailLookups, EmailParse } from '../src/core'
import { emailInput, parseMime } from '../src/email'

type Golden = { lookups: Partial<EmailLookups>; result: EmailParse }
const fixtures = import.meta.glob<string>('../../../crates/peanut-core/templates/fixtures/*/*.eml', {
  eager: true, query: '?raw', import: 'default',
})
const expected = import.meta.glob<Golden>('../../../crates/peanut-core/templates/fixtures/*/*.expected.json', {
  eager: true, import: 'default',
})
const templates = import.meta.glob('../../../crates/peanut-core/templates/*.toml', { eager: true, query: '?raw' })

it.todo('M5 matches equivalent direct and inline-forwarded alerts with different hard fingerprints')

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
