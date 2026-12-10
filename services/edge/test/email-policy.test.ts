import { expect, it, vi } from 'vitest'
import { CachingResolver, type KeyResolver } from '../src/dkim'
import { parseMime, rawSender } from '../src/email'
import { aligned, BoundedResolver, gmailConfirmationSender, maxConcurrentLookups, organizationalDomain,
  parseAuthenticationResults, senderPolicy, TemporaryFailure, type IntakeAuth } from '../src/email-policy'
import { readRawMessage } from '../src/raw-message'
import { fakeResolver, rsaKey, signMessage, type SignOptions } from './dkim-signer'

const bank = 'alerts@example-bank.test'
const me = 'me@gmail.com'
const customer = 'customer@example.org'
const key = await rsaKey()
const resolver = fakeResolver(Object.fromEntries([
  'bank._domainkey.example-bank.test', 'mail._domainkey.mail.example-bank.test', 'fwd._domainkey.forwarder.test',
  'bank._domainkey.evil-example-bank.test', 'bank._domainkey.gmail.com', 'bank._domainkey.google.com',
  'bank._domainkey.bank.co.uk', 'bank._domainkey.mail.bank.co.uk', 'bank._domainkey.evilbank.co.uk',
  'bank._domainkey.stmarys.lancs.sch.uk', 'bank._domainkey.mail.stmarys.lancs.sch.uk',
  'bank._domainkey.other.lancs.sch.uk', 'bank._domainkey.lancs.sch.uk',
  'bank._domainkey.alice.github.io', 'bank._domainkey.mail.alice.github.io', 'bank._domainkey.bob.github.io',
].map(name => [name, key.record])))
const unreachable = fakeResolver({ 'bank._domainkey.example-bank.test': { status: 'error', reason: 'DNS status 2' } })
const forged = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example-bank.test\r\n'

const mail = (from: string, to = customer) => `From: ${from}
To: ${to}
Subject: Example Bank card alert
Date: Wed, 09 Dec 2026 09:30:00 +0800
Message-ID: <alert-1@example-bank.test>

Kind: purchase
Amount: SGD 12.50
`
const signed = (from: string, domain: string, selector = 'bank', text = mail(from), options: Partial<SignOptions> = {}) =>
  signMessage(text, { domain, selector, key, ...options })
const bookable = { version: 2, outcome: 'bookable', messageIdSigned: true }

interface Trust { verified?: boolean; allowlisted?: boolean; addresses?: string[]; keys?: KeyResolver }
/** The intake path: one raw reading, the sender read from its sole From field, then the policy. */
async function decide(raw: string, { verified = false, allowlisted = false, addresses = [customer], keys = resolver }: Trust = {},
  log = vi.fn()): Promise<IntakeAuth | 'ambiguous' | undefined> {
  const message = readRawMessage(raw)
  if (message.ambiguity) return 'ambiguous'
  const sender = rawSender(message, await parseMime(message.bytes))
  if (!sender) return
  return senderPolicy(message, sender, 'bounce@forwarder.test', { verified, allowlisted, addresses }, { resolver: keys, log })
}

it('accepts an allowlisted bank signed by its own or an aligned domain', async () => {
  expect(await decide(await signed(bank, 'example-bank.test'), { allowlisted: true })).toEqual(bookable)
  expect(await decide(await signed(bank, 'mail.example-bank.test', 'mail'), { allowlisted: true })).toEqual(bookable)
})

it('rejects a valid signature that is not aligned with From', async () => {
  expect(await decide(await signed(bank, 'forwarder.test', 'fwd'), { allowlisted: true })).toBeUndefined()
  expect(await decide(await signed(bank, 'evil-example-bank.test'), { allowlisted: true })).toBeUndefined()
  expect(await decide(await signed('alerts@bank.co.uk', 'evilbank.co.uk'), { allowlisted: true })).toBeUndefined()
  expect(await decide(await signed('alerts@bank.co.uk', 'mail.bank.co.uk'), { allowlisted: true })).toEqual(bookable)
})

it('keeps tenants under a shared public suffix apart (*.sch.uk, github.io)', async () => {
  const school = 'office@stmarys.lancs.sch.uk'
  // Another school under the same wildcard suffix, or the suffix itself, cannot sign for this one.
  expect(await decide(await signed(school, 'other.lancs.sch.uk'), { allowlisted: true })).toBeUndefined()
  expect(await decide(await signed(school, 'lancs.sch.uk'), { allowlisted: true })).toBeUndefined()
  expect(await decide(await signed(school, 'mail.stmarys.lancs.sch.uk'), { allowlisted: true })).toEqual(bookable)
  expect(await decide(await signed(school, 'stmarys.lancs.sch.uk'), { allowlisted: true })).toEqual(bookable)
  const pages = 'me@alice.github.io'
  expect(await decide(await signed(pages, 'bob.github.io'), { verified: true })).toBeUndefined()
  expect(await decide(await signed(pages, 'mail.alice.github.io'), { verified: true })).toEqual(bookable)
})

it('never trusts an Authentication-Results header, but logs it', async () => {
  const log = vi.fn()
  expect(await decide(forged + mail(bank), { allowlisted: true }, log)).toBeUndefined()
  expect(log).toHaveBeenCalledWith(expect.objectContaining({
    event: 'email_sender_policy', verdict: 'reject', from_domain: 'example-bank.test', known: true, dkim: [],
    received: [{ header: 'authentication-results', authserv_id: 'mx.cloudflare.net', results: ['dkim=pass header.d=example-bank.test'] }],
  }))
  // A forged pass on top of a real but unaligned signature still fails.
  expect(await decide(forged + await signed(bank, 'forwarder.test', 'fwd'), { allowlisted: true })).toBeUndefined()
  const arc = 'ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=example-bank.test; arc=none\r\n'
  expect(await decide(arc + mail(bank), { allowlisted: true })).toBeUndefined()
})

it('rejects tampered, unknown-sender and unsigned mail', async () => {
  const good = await signed(bank, 'example-bank.test')
  expect(await decide(good.replace('12.50', '1250.00'), { allowlisted: true })).toBeUndefined()
  const lookups = resolver.names.length
  expect(await decide(good)).toBeUndefined()
  expect(resolver.names).toHaveLength(lookups)
  expect(await decide(mail(bank), { allowlisted: true })).toBeUndefined()
  expect(await decide(await signed('not an address', 'example-bank.test'), { allowlisted: true })).toBeUndefined()
})

it('refuses a header block that readers could split differently, before any lookup', async () => {
  const good = await signed(bank, 'example-bank.test')
  expect(await decide('X-Mailer: relay\r\nReceived: a\r\nReceived: b\r\n' + good, { allowlisted: true })).toEqual(bookable)
  const lookups = resolver.names.length
  for (const added of ['Subject: Example Bank refund alert\r\n', 'From: attacker@evil.test\r\n', 'From : attacker@evil.test\r\n',
    'Message-ID: <other@example-bank.test>\r\n', 'not a header line\r\n', ' continued\r\n'])
    expect(await decide(added + good, { allowlisted: true }), added).toBe('ambiguous')
  expect(resolver.names).toHaveLength(lookups)
  // A Content-Type added where the signer listed an absent one breaks the signature.
  expect(await decide('Content-Type: text/html\r\n' + good, { allowlisted: true })).toBeUndefined()
})

it('books only when one aligned signature covers From, Subject, Date and a present Content-Type', async () => {
  const sign = (headers: string[], text = mail(bank)) => signed(bank, 'example-bank.test', 'bank', text, { headers })
  const all = ['from', 'to', 'subject', 'date', 'message-id', 'content-type']
  const without = (name: string) => all.filter(field => field !== name)
  const typed = mail(bank).replace('Message-ID:', 'Content-Type: text/plain; charset=UTF-8\nMessage-ID:')
  const decided = async (raw: Promise<string> | string) => (await decide(await raw, { allowlisted: true }) as IntakeAuth).outcome
  expect(await decided(sign(all, typed))).toBe('bookable')
  for (const name of ['subject', 'date', 'content-type']) expect(await decided(sign(without(name), typed)), name).toBe('dkim_coverage')
  // An absent Content-Type needs no signature. An absent Subject must be listed, so adding one breaks the signature.
  expect(await decided(sign(without('content-type')))).toBe('bookable')
  const untitled = mail(bank).replace('Subject: Example Bank card alert\n', '')
  expect(await decided(sign(all, untitled))).toBe('bookable')
  expect(await decided(sign(without('subject'), untitled))).toBe('dkim_coverage')
  expect(await decide('Subject: Example Bank refund alert\r\n' + await sign(all, untitled), { allowlisted: true })).toBeUndefined()
  // A Message-ID outside the signature still admits the mail, but must not key deduplication.
  expect(await decide(await sign(without('message-id')), { allowlisted: true })).toEqual({ ...bookable, messageIdSigned: false })
  const log = vi.fn()
  await decide(await sign(without('date')), { allowlisted: true }, log)
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'accept', outcome: 'dkim_coverage', unsigned: ['date'] }))
})

it('takes coverage from a single signature', async () => {
  // A full signature without Message-ID and a partial one with it: the Message-ID does not key deduplication.
  const full = await signed(bank, 'example-bank.test', 'bank', mail(bank), { headers: ['from', 'to', 'subject', 'date'] })
  const both = await signed(bank, 'mail.example-bank.test', 'mail', full, { headers: ['from', 'message-id'] })
  expect(await decide(both, { allowlisted: true })).toEqual({ ...bookable, messageIdSigned: false })
  const complete = await signed(bank, 'mail.example-bank.test', 'mail', full)
  expect(await decide(complete, { allowlisted: true })).toEqual(bookable)
})

it('books a bank alert only when a signed To or Cc names one of the user\'s verified addresses', async () => {
  const outcome = async (raw: string, addresses = [customer]) =>
    (await decide(raw, { allowlisted: true, addresses }) as IntakeAuth).outcome
  expect(await outcome(await signed(bank, 'example-bank.test'))).toBe('bookable')
  expect(await outcome(await signed(bank, 'example-bank.test'), ['someone@example.org'])).toBe('unverified_recipient')
  expect(await outcome(await signed(bank, 'example-bank.test', 'bank', mail(bank, 'Customer <CUSTOMER@example.org>')))).toBe('bookable')
  expect(await outcome(await signed(bank, 'example-bank.test', 'bank', mail(bank, 'Card holders: x@example.org, customer@example.org;'))))
    .toBe('bookable')
  const copied = mail(bank, 'someone@example.org').replace('Subject:', `Cc: ${customer}\nSubject:`)
  expect(await outcome(await signed(bank, 'example-bank.test', 'bank', copied, {
    headers: ['from', 'to', 'cc', 'subject', 'date', 'message-id'] }))).toBe('bookable')
  // The recipient must be signed, and a blind copy names nobody.
  expect(await outcome(await signed(bank, 'example-bank.test', 'bank', mail(bank), {
    headers: ['from', 'subject', 'date', 'message-id'] }))).toBe('unverified_recipient')
  expect(await outcome(await signed(bank, 'example-bank.test', 'bank', mail(bank).replace(`To: ${customer}\n`, '')))).toBe('unverified_recipient')
  // A manual forward and a Gmail confirmation are not bound to a recipient.
  expect(await decide(await signed(me, 'gmail.com', 'bank', mail(me, 'tx+0@ingest.example.com')), { verified: true, addresses: [me] }))
    .toEqual(bookable)
})

it('accepts a manual forward only from a verified address with an aligned signature', async () => {
  const forward = await signed(me, 'gmail.com')
  expect(await decide(forward, { verified: true })).toEqual(bookable)
  expect(await decide(forward)).toBeUndefined()
  expect(await decide(await signed(me, 'forwarder.test', 'fwd'), { verified: true })).toBeUndefined()
  expect(await decide(mail(me), { verified: true })).toBeUndefined()
})

it('requires a google.com signature for Gmail forwarding confirmations', async () => {
  expect(await decide(await signed(gmailConfirmationSender, 'google.com'))).toEqual(bookable)
  expect(await decide(await signed(gmailConfirmationSender, 'gmail.com'))).toBeUndefined()
  expect(await decide(forged.replace('example-bank.test', 'google.com') + mail(gmailConfirmationSender))).toBeUndefined()
})

it('tempfails when an aligned key cannot be fetched, and never accepts', async () => {
  const good = await signed(bank, 'example-bank.test')
  const log = vi.fn()
  await expect(decide(good, { allowlisted: true, keys: unreachable }, log)).rejects.toThrow(TemporaryFailure)
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'tempfail', dkim: [
    { domain: 'example-bank.test', selector: 'bank', result: 'temperror', reason: 'key lookup failed: DNS status 2' }] }))
  // Unknown senders are rejected before any lookup.
  expect(await decide(good, { keys: unreachable })).toBeUndefined()
  // Another aligned signature that passes decides.
  const both = await signed(bank, 'mail.example-bank.test', 'mail', good)
  const mixed = fakeResolver({ 'bank._domainkey.example-bank.test': { status: 'error', reason: 'timeout' },
    'mail._domainkey.mail.example-bank.test': key.record })
  expect(await decide(both, { allowlisted: true, keys: mixed })).toEqual(bookable)
})

it('bounds key lookups that miss the cache, per token, and tempfails past the bound', async () => {
  const inner = fakeResolver({ 'bank._domainkey.example-bank.test': key.record })
  const cache = new CachingResolver(inner)
  let budget = 1
  const admitted: string[] = []
  const bounded = new BoundedResolver(cache, 'token-a', async () => { admitted.push('a'); return budget-- > 0 })
  const good = await signed(bank, 'example-bank.test')
  expect(await decide(good, { allowlisted: true, keys: bounded })).toEqual(bookable)
  // A cached key costs nothing, even with the budget spent.
  expect(await decide(good, { allowlisted: true, keys: bounded })).toEqual(bookable)
  expect([inner.names.length, admitted.length]).toEqual([1, 1])
  // An uncached selector past the budget is never looked up.
  const other = await signed(bank, 'example-bank.test', 'other')
  await expect(decide(other, { allowlisted: true, keys: bounded })).rejects.toThrow(TemporaryFailure)
  expect([inner.names.length, admitted.length]).toEqual([1, 2])
  // Concurrent misses per token are capped in the isolate; other tokens are unaffected.
  const release: (() => void)[] = []
  const slow: KeyResolver = { txt: () => new Promise(resolve => release.push(() => resolve({ status: 'missing', ttl: 0 }))) }
  const stalled = new BoundedResolver(new CachingResolver(slow), 'token-b', async () => true)
  const pending = Array.from({ length: maxConcurrentLookups }, (_, i) => stalled.txt(`s${i}._domainkey.example-bank.test`))
  await vi.waitFor(() => expect(release).toHaveLength(maxConcurrentLookups))
  expect(await stalled.txt('extra._domainkey.example-bank.test')).toEqual({ status: 'error', reason: 'too many concurrent key lookups' })
  expect(await new BoundedResolver(cache, 'token-c', async () => true).txt('bank._domainkey.example-bank.test'))
    .toMatchObject({ status: 'found' })
  for (const done of release) done()
  await Promise.all(pending)
  expect(release).toHaveLength(maxConcurrentLookups)
})

it.each([
  ['example-bank.test', 'example-bank.test'], ['mail.alerts.example-bank.test', 'example-bank.test'],
  ['alerts.bank.co.uk', 'bank.co.uk'], ['bank.com.sg', 'bank.com.sg'], ['x.bank.com.au', 'bank.com.au'],
  ['m.bank.co.jp', 'bank.co.jp'], ['bank.asn.au', 'bank.asn.au'], ['a.b.uk.com', 'b.uk.com'], ['co.uk', 'co.uk'],
  ['mail.Bank.COM', 'bank.com'], ['dbs.com', 'dbs.com'], ['bank.io', 'bank.io'],
  // Wildcard, deeper and private suffixes from the Public Suffix List.
  ['mail.stmarys.lancs.sch.uk', 'stmarys.lancs.sch.uk'], ['lancs.sch.uk', 'lancs.sch.uk'],
  ['www.city.kawasaki.jp', 'city.kawasaki.jp'], ['x.foo.kawasaki.jp', 'x.foo.kawasaki.jp'],
  ['mail.alice.github.io', 'alice.github.io'], ['github.io', 'github.io'], ['github.com', 'github.com'],
])('organizational domain of %s is %s', (domain, organization) => {
  expect(organizationalDomain(domain)).toBe(organization)
})

it('aligns only within one organizational domain', () => {
  expect(aligned('mail.example-bank.test', 'example-bank.test')).toBe(true)
  expect(aligned('example-bank.test', 'alerts.example-bank.test')).toBe(true)
  expect(aligned('co.uk', 'bank.co.uk')).toBe(false)
  expect(aligned('other.com.sg', 'bank.com.sg')).toBe(false)
  expect(aligned('gmail.com', 'google.com')).toBe(false)
  expect(aligned('other.lancs.sch.uk', 'stmarys.lancs.sch.uk')).toBe(false)
  expect(aligned('bob.github.io', 'alice.github.io')).toBe(false)
  expect(aligned('github.io', 'alice.github.io')).toBe(false)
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
