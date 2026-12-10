import { expect, it } from 'vitest'
import { senderAllowed } from '../src/email-policy'

const from = 'alerts@example-bank.test'
const envelope = 'autoforward@forwarder.test'
const passed = 'mx.cloudflare.net; dkim=pass header.d=example-bank.test'
const failed = 'mx.cloudflare.net; dkim=fail header.d=example-bank.test'
const result = (value: string) => ({ key: 'authentication-results', originalKey: 'Authentication-Results', value })

it.each([
  [true, [passed]],
  [true, ['mx.cloudflare.net 1; spf=fail smtp.mailfrom=forwarder.test; dkim=pass (note; comment (nested)) header.i=@example-bank.test']],
  [true, ['mx.cloudflare.net; dkim=pass reason="forwarded; checked" header.d="example-bank.test"; dmarc=pass header.from=example-bank.test']],
  [false, [failed]],
  [false, ['mx.cloudflare.net; spf=pass smtp.mailfrom=example-bank.test']],
  [false, ['mx.cloudflare.net; dkim=pass header.d=forwarder.test; dmarc=pass header.from=example-bank.test']],
  [false, ['mx.cloudflare.net; dkim=pass header.d=evil.example-bank.test']],
  [false, [failed, passed]],
  [false, ['attacker.test; dkim=pass header.d=example-bank.test', passed]],
  [false, ['mx.cloudflare.net; dkim=pass (unclosed comment header.d=example-bank.test']],
  [false, ['mx.cloudflare.net; dkim=pass header.d=example-bank.test header.d=evil.test']],
  [false, ['mx.cloudflare.net; spf=pass reason="contains dkim=pass header.d=example-bank.test"']],
  [false, []],
] as [boolean, string[]][])('requires receiver-authenticated, aligned DKIM (%s, %j)', (allowed, values) => {
  expect(senderAllowed(values.map(result), from, envelope, false, true)).toBe(allowed)
})

it('does not trust a claimed ARC authentication result', () => {
  const headers = [result('mx.cloudflare.net; arc=pass'),
    { ...result('i=1; mx.forwarder.test; dkim=pass header.d=example-bank.test'), key: 'arc-authentication-results' }]
  expect(senderAllowed(headers, from, envelope, false, true)).toBe(false)
})

it('rejects unknown senders, and requires authentication for verified manual forwards', () => {
  expect(senderAllowed([result(passed)], from, envelope, false, false)).toBe(false)
  expect(senderAllowed([result(passed)], from, envelope, true, false)).toBe(true)
  expect(senderAllowed([result(failed)], from, from, true, false)).toBe(false)
  const spf = result('mx.cloudflare.net; spf=pass smtp.mailfrom=alerts@example-bank.test')
  expect(senderAllowed([spf], from, from, true, false)).toBe(true)
  expect(senderAllowed([spf], from, envelope, true, false)).toBe(false)
})
