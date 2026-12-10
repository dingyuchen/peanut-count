import { expect, it, vi } from 'vitest'
import { parseMime } from '../src/email'
import { aligned, gmailConfirmationSender, organizationalDomain, parseAuthenticationResults, senderAllowed,
  TemporaryAuthError } from '../src/email-policy'
import { fakeResolver, rsaKey, signMessage } from './dkim-signer'

const bank = 'alerts@example-bank.test'
const me = 'me@gmail.com'
const key = await rsaKey()
const resolver = fakeResolver(Object.fromEntries([
  'bank._domainkey.example-bank.test', 'mail._domainkey.mail.example-bank.test', 'fwd._domainkey.forwarder.test',
  'bank._domainkey.evil-example-bank.test', 'bank._domainkey.gmail.com', 'bank._domainkey.google.com',
  'bank._domainkey.bank.co.uk', 'bank._domainkey.mail.bank.co.uk', 'bank._domainkey.evilbank.co.uk',
].map(name => [name, key.record])))
const unreachable = fakeResolver({ 'bank._domainkey.example-bank.test': { status: 'error', reason: 'DNS status 2' } })
const forged = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example-bank.test\r\n'

const mail = (from: string) => `From: ${from}
To: tx+00000000000000000000000000000000@ingest.example.com
Subject: Example Bank card alert
Date: Wed, 09 Dec 2026 09:30:00 +0800
Message-ID: <alert-1@example-bank.test>

Kind: purchase
Amount: SGD 12.50
`
const signed = (from: string, domain: string, selector = 'bank', text = mail(from)) =>
  signMessage(text, { domain, selector, key })

interface Trust { verified?: boolean; allowlisted?: boolean; keys?: typeof resolver }
async function allowed(raw: string, from: string, { verified = false, allowlisted = false, keys = resolver }: Trust = {},
  log = vi.fn()) {
  const { headers } = await parseMime(raw)
  return senderAllowed(headers, from, 'bounce@forwarder.test', verified, allowlisted, raw, { resolver: keys, log })
}

it('accepts an allowlisted bank signed by its own or an aligned domain', async () => {
  expect(await allowed(await signed(bank, 'example-bank.test'), bank, { allowlisted: true })).toBe(true)
  expect(await allowed(await signed(bank, 'mail.example-bank.test', 'mail'), bank, { allowlisted: true })).toBe(true)
})

it('rejects a valid signature that is not aligned with From', async () => {
  expect(await allowed(await signed(bank, 'forwarder.test', 'fwd'), bank, { allowlisted: true })).toBe(false)
  expect(await allowed(await signed(bank, 'evil-example-bank.test'), bank, { allowlisted: true })).toBe(false)
  expect(await allowed(await signed('alerts@bank.co.uk', 'evilbank.co.uk'), 'alerts@bank.co.uk', { allowlisted: true })).toBe(false)
  expect(await allowed(await signed('alerts@bank.co.uk', 'mail.bank.co.uk'), 'alerts@bank.co.uk', { allowlisted: true })).toBe(true)
})

it('never trusts an Authentication-Results header, but logs it', async () => {
  const log = vi.fn()
  expect(await allowed(forged + mail(bank), bank, { allowlisted: true }, log)).toBe(false)
  expect(log).toHaveBeenCalledWith(expect.objectContaining({
    event: 'email_sender_policy', verdict: 'reject', from_domain: 'example-bank.test', known: true, dkim: [],
    received: [{ header: 'authentication-results', authserv_id: 'mx.cloudflare.net', results: ['dkim=pass header.d=example-bank.test'] }],
  }))
  // A forged pass on top of a real but unaligned signature still fails.
  expect(await allowed(forged + await signed(bank, 'forwarder.test', 'fwd'), bank, { allowlisted: true })).toBe(false)
  const arc = 'ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=example-bank.test; arc=none\r\n'
  expect(await allowed(arc + mail(bank), bank, { allowlisted: true })).toBe(false)
})

it('rejects tampered, unknown-sender and unsigned mail', async () => {
  const good = await signed(bank, 'example-bank.test')
  expect(await allowed(good.replace('12.50', '1250.00'), bank, { allowlisted: true })).toBe(false)
  const lookups = resolver.names.length
  expect(await allowed(good, bank)).toBe(false)
  expect(resolver.names).toHaveLength(lookups)
  expect(await allowed(mail(bank), bank, { allowlisted: true })).toBe(false)
  expect(await allowed(good, 'not an address', { allowlisted: true })).toBe(false)
})

it('rejects a signed message with an unsigned copy of a singleton field added above', async () => {
  const good = await signed(bank, 'example-bank.test')
  expect(await allowed('X-Mailer: relay\r\n' + good, bank, { allowlisted: true })).toBe(true)
  const log = vi.fn()
  expect(await allowed('Subject: Example Bank refund alert\r\n' + good, bank, { allowlisted: true }, log)).toBe(false)
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'reject', duplicate_field: 'subject', dkim: [] }))
  // Content-Type is outside this h=, so DKIM still passes; the duplicate alone is refused.
  const loose = await signMessage(mail(bank).replace('Message-ID:', 'Content-Type: text/plain\nMessage-ID:'),
    { domain: 'example-bank.test', selector: 'bank', key, headers: ['from', 'subject', 'date', 'message-id'] })
  expect(await allowed(loose, bank, { allowlisted: true })).toBe(true)
  expect(await allowed('Content-Type: text/html\r\n' + loose, bank, { allowlisted: true })).toBe(false)
})

it('accepts a manual forward only from a verified address with an aligned signature', async () => {
  const forward = await signed(me, 'gmail.com')
  expect(await allowed(forward, me, { verified: true })).toBe(true)
  expect(await allowed(forward, me)).toBe(false)
  expect(await allowed(await signed(me, 'forwarder.test', 'fwd'), me, { verified: true })).toBe(false)
  expect(await allowed(mail(me), me, { verified: true })).toBe(false)
})

it('requires a google.com signature for Gmail forwarding confirmations', async () => {
  expect(await allowed(await signed(gmailConfirmationSender, 'google.com'), gmailConfirmationSender)).toBe(true)
  expect(await allowed(await signed(gmailConfirmationSender, 'gmail.com'), gmailConfirmationSender)).toBe(false)
  expect(await allowed(forged.replace('example-bank.test', 'google.com') + mail(gmailConfirmationSender),
    gmailConfirmationSender)).toBe(false)
})

it('tempfails when an aligned key cannot be fetched, and never accepts', async () => {
  const good = await signed(bank, 'example-bank.test')
  const log = vi.fn()
  await expect(allowed(good, bank, { allowlisted: true, keys: unreachable }, log)).rejects.toThrow(TemporaryAuthError)
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'tempfail', dkim: [
    { domain: 'example-bank.test', selector: 'bank', result: 'temperror', reason: 'key lookup failed: DNS status 2' }] }))
  // Unknown senders are rejected before any lookup.
  expect(await allowed(good, bank, { keys: unreachable })).toBe(false)
  // Another aligned signature that passes decides.
  const both = await signed(bank, 'mail.example-bank.test', 'mail', good)
  const mixed = fakeResolver({ 'bank._domainkey.example-bank.test': { status: 'error', reason: 'timeout' },
    'mail._domainkey.mail.example-bank.test': key.record })
  expect(await allowed(both, bank, { allowlisted: true, keys: mixed })).toBe(true)
})

it.each([
  ['example-bank.test', 'example-bank.test'], ['mail.alerts.example-bank.test', 'example-bank.test'],
  ['alerts.bank.co.uk', 'bank.co.uk'], ['bank.com.sg', 'bank.com.sg'], ['x.bank.com.au', 'bank.com.au'],
  ['m.bank.co.jp', 'bank.co.jp'], ['bank.asn.au', 'bank.asn.au'], ['a.b.uk.com', 'b.uk.com'], ['co.uk', 'co.uk'],
  ['mail.Bank.COM', 'bank.com'], ['dbs.com', 'dbs.com'], ['bank.io', 'bank.io'],
])('organizational domain of %s is %s', (domain, organization) => {
  expect(organizationalDomain(domain)).toBe(organization)
})

it('aligns only within one organizational domain', () => {
  expect(aligned('mail.example-bank.test', 'example-bank.test')).toBe(true)
  expect(aligned('example-bank.test', 'alerts.example-bank.test')).toBe(true)
  expect(aligned('co.uk', 'bank.co.uk')).toBe(false)
  expect(aligned('other.com.sg', 'bank.com.sg')).toBe(false)
  expect(aligned('gmail.com', 'google.com')).toBe(false)
})

it('parses Authentication-Results for diagnostics', () => {
  expect(parseAuthenticationResults(
    'mx.cloudflare.net 1; spf=fail smtp.mailfrom=forwarder.test; dkim=pass (note; comment (nested)) header.i=@example-bank.test',
  )).toEqual({ authservId: 'mx.cloudflare.net 1', results: [
    { method: 'spf', result: 'fail', properties: new Map([['smtp.mailfrom', 'forwarder.test']]) },
    { method: 'dkim', result: 'pass', properties: new Map([['header.i', '@example-bank.test']]) },
  ] })
  expect(parseAuthenticationResults(
    'mx.google.com; dkim=pass reason="forwarded; checked" header.d="example-bank.test"; dmarc=pass header.from=example-bank.test',
  )).toEqual({ authservId: 'mx.google.com', results: [
    { method: 'dkim', result: 'pass', properties: new Map([['reason', 'forwarded; checked'], ['header.d', 'example-bank.test']]) },
    { method: 'dmarc', result: 'pass', properties: new Map([['header.from', 'example-bank.test']]) },
  ] })
  expect(parseAuthenticationResults('mx.cloudflare.net; none')).toEqual({ authservId: 'mx.cloudflare.net', results: [] })
  expect(parseAuthenticationResults('mx.cloudflare.net; spf=pass reason="contains dkim=pass header.d=example-bank.test"')
    ?.results.map(({ method }) => method)).toEqual(['spf'])
  for (const malformed of [
    'mx.cloudflare.net; dkim=pass (unclosed comment header.d=example-bank.test',
    'mx.cloudflare.net; dkim=pass header.d=example-bank.test header.d=evil.test',
    'mx.cloudflare.net; =pass', '',
  ]) expect(parseAuthenticationResults(malformed)).toBeUndefined()
})
