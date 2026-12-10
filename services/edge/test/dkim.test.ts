import { describe, expect, it } from 'vitest'
import { CachingResolver, DohResolver, txtData, verifyDkim, type DkimSignatureResult, type KeyResolver, type TxtLookup, type VerifyOptions } from '../src/dkim'
import { b64, dohAnswer, dohEndpoint, ed25519Key, fakeResolver, rsaKey, signMessage, type DohEntry, type SignOptions } from './dkim-signer'
import dkimpy from './fixtures/dkimpy.eml?raw'
import rfc8463 from './fixtures/rfc8463.eml?raw'

// The subject ends in "à" (UTF-8 C3 A0): 0xA0 must not be taken for whitespace.
const message = `From: Example Bank <alerts@example-bank.test>
To: user@example.org
Subject: Card alert à
Date: Wed, 09 Dec 2026 09:30:00 +0800
Message-ID: <alert-1@example-bank.test>
MIME-Version: 1.0
Content-Type: text/plain; charset=UTF-8

Kind:  purchase\t
Amount: SGD 12.50


`
const now = 1_796_800_000
const rsa = await rsaKey()
const ed = await ed25519Key()
const bankKey = 'bank._domainkey.example-bank.test'
const resolver = fakeResolver({ [bankKey]: rsa.record, 'ed._domainkey.example-bank.test': ed.record })
const sign = (text: string, options: Partial<SignOptions> = {}) =>
  signMessage(text, { domain: 'example-bank.test', selector: 'bank', key: rsa, ...options })
// Coverage has its own tests; most tests compare verdicts only.
const verdicts = (results: DkimSignatureResult[]) => results.map(({ covered: _, headers: __, ...verdict }) => verdict)
const verify = async (raw: string | Uint8Array, options: VerifyOptions = {}) =>
  verdicts(await verifyDkim(raw, { resolver, now, ...options }))
const result = (outcome: string, reason: string, selector = 'bank', domain = 'example-bank.test') =>
  ({ domain, selector, result: outcome, reason })
const passed = result('pass', 'signature verified')
const withKey = (record: string) => fakeResolver({ [bankKey]: record })

describe('signature verification', () => {
  it('verifies the RFC 8463 example message (ed25519-sha256 and rsa-sha256)', async () => {
    const keys = fakeResolver({
      'brisbane._domainkey.football.example.com': 'v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=',
      'test._domainkey.football.example.com': 'v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDkHlOQoBTzWR' +
        'iGs5V6NpP3idY6Wk08a5qhdR6wy5bdOKb2jLQiY/J16JYi0Qvx/byYzCNb3W91y3FutAC' +
        'DfzwQ/BC/e/8uBsCR+yz1Lxj+PL6lHvqMKrM3rG4hstT5QjvHO9PzoxZyVYLzBfO2EeC3' +
        'Ip3G+2kryOTIKT+l/K4w3QIDAQAB',
    })
    expect(verdicts(await verifyDkim(rfc8463, { resolver: keys, now: 1528637909 + 60 }))).toEqual([
      result('pass', 'signature verified', 'brisbane', 'football.example.com'),
      result('pass', 'signature verified', 'test', 'football.example.com'),
    ])
    const tampered = rfc8463.replace('Is dinner ready?', 'Is lunch ready?')
    expect((await verifyDkim(tampered, { resolver: keys, now: 1528637909 })).map(r => r.reason))
      .toEqual(['signature does not verify', 'signature does not verify'])
  })

  it('verifies simple/simple and relaxed/relaxed signatures made by dkimpy 1.1.8', async () => {
    const record = 'v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC21bEQqEVuI2gsZogsuunS3+XoVshvy9WxWJ1O7P8+mVbkKU' +
      '/qC1Omok9hoM4eNh2PeVw02s/FxFZ5wVRcDvfp1JhBFagn7ODPDoU72D+acmNe/GOJ722ZD0iUDrLLWM7bni+DShKl+s6Q+XMGjmMWHWfya/5brem' +
      'AdDGtaNDM/QIDAQAB'
    const keys = fakeResolver({ 'simple._domainkey.example-bank.test': record, 'relaxed._domainkey.example-bank.test': record })
    const check = async (raw: string) => verdicts(await verifyDkim(raw, { resolver: keys, now: 1796888419 }))
    expect(await check(dkimpy)).toEqual([result('pass', 'signature verified', 'relaxed'), result('pass', 'signature verified', 'simple')])
    expect(await check(dkimpy.replace('Subject: Card  alert\r\n  folded', 'Subject: Card alert\r\n folded'))).toEqual([
      result('pass', 'signature verified', 'relaxed'), result('fail', 'signature does not verify', 'simple')])
    expect(await check(dkimpy.replace('Kind:  purchase \t', 'Kind: purchase'))).toEqual([
      result('pass', 'signature verified', 'relaxed'), result('fail', 'body hash mismatch', 'simple')])
  })

  it.each(['relaxed/relaxed', 'simple/simple', 'relaxed/simple', 'simple/relaxed'] as const)('passes %s', async canonicalization => {
    const signed = await sign(message, { canonicalization })
    expect(await verify(signed)).toEqual([passed])
    // The same bytes with bare LF line endings, as bytes.
    expect(await verify(new TextEncoder().encode(signed.replace(/\r\n/g, '\n')))).toEqual([passed])
  })

  it('passes ed25519-sha256 from a generated key', async () => {
    expect(await verify(await sign(message, { key: ed, selector: 'ed' }))).toEqual([result('pass', 'signature verified', 'ed')])
  })

  it('accepts whitespace changes under relaxed canonicalization only', async () => {
    const reformat = (text: string) => text.replace('Subject: Card alert', 'Subject:   Card \r\n\talert')
      .replace('Amount: SGD 12.50', 'Amount:  SGD  12.50  ') + '\r\n\r\n'
    expect(await verify(reformat(await sign(message)))).toEqual([passed])
    expect(await verify(reformat(await sign(message, { canonicalization: 'simple/simple' })))).toEqual([
      result('fail', 'body hash mismatch')])
  })

  it('fails a changed body or a changed signed header', async () => {
    const signed = await sign(message)
    expect(await verify(signed.replace('12.50', '99.50'))).toEqual([result('fail', 'body hash mismatch')])
    expect(await verify(signed + 'Appended line\r\n')).toEqual([result('fail', 'body hash mismatch')])
    expect(await verify(signed.replace('Card alert', 'Card notice'))).toEqual([result('fail', 'signature does not verify')])
    expect(await verify(signed.replace('alerts@example-bank', 'alerts2@example-bank'))).toEqual([
      result('fail', 'signature does not verify')])
  })

  it('fails added copies of over-signed or listed-but-absent headers', async () => {
    const signed = await sign(message, { headers: ['from', 'subject', 'reply-to', 'from'] })
    expect(await verify(signed)).toEqual([passed])
    expect(await verify('Reply-To: attacker@evil.test\r\n' + signed)).toEqual([result('fail', 'signature does not verify')])
    expect(await verify('From: attacker@evil.test\r\n' + signed)).toEqual([result('fail', 'signature does not verify')])
    // Headers outside h= are not covered.
    expect(await verify('X-Note: added in transit\r\n' + signed)).toEqual([passed])
  })

  it('never selects the signature being verified as a signed DKIM-Signature instance (RFC 6376 §3.5)', async () => {
    const first = await sign(message)
    const defaults = ['from', 'to', 'subject', 'date', 'message-id', 'mime-version', 'content-type', 'content-transfer-encoding',
      'from', 'subject']
    // The second signer covers the first signature and over-signs DKIM-Signature against later additions.
    const second = await sign(first, { headers: [...defaults, 'dkim-signature', 'dkim-signature'] })
    expect(await verify(second)).toEqual([passed, passed])
    // A later signature placed below the earlier one still covers the earlier one, not itself.
    const once = await sign(first, { headers: [...defaults, 'dkim-signature'] })
    const field = once.slice(0, once.length - first.length)
    const split = first.indexOf('\r\n\r\n') + 2
    expect(await verify(first.slice(0, split) + field + first.slice(split))).toEqual([passed, passed])
    // Under simple header canonicalization, a change to the covered signature breaks the covering one, even a
    // change the earlier (relaxed) signature itself tolerates.
    const strict = await sign(first, { headers: [...defaults, 'dkim-signature'], canonicalization: 'simple/simple' })
    expect(await verify(strict)).toEqual([passed, passed])
    expect(await verify(strict.replace('c=relaxed/relaxed; d=', 'c=relaxed/relaxed;  d=')))
      .toEqual([result('fail', 'signature does not verify'), passed])
  })

  it('fails a signature whose l= does not cover the whole body', async () => {
    expect(await verify(await sign(message, { bodyLength: 10 }))).toEqual([result('fail', 'l= covers only part of the body')])
    // "Kind: purchase\r\nAmount: SGD 12.50\r\n" in relaxed form is 35 octets.
    expect(await verify(await sign(message, { bodyLength: 35 }))).toEqual([passed])
    expect(await verify(await sign(message, { bodyLength: 35 }) + 'Pay attacker\r\n')).toEqual([
      result('fail', 'l= covers only part of the body')])
    const longer = (await sign(message, { bodyLength: 35 })).replace('l=35', 'l=36')
    expect(await verify(longer)).toEqual([result('fail', 'l= is longer than the body')])
  })

  it('checks x= expiry and t= against the clock', async () => {
    expect(await verify(await sign(message, { timestamp: now - 100, expiration: now + 100 }))).toEqual([passed])
    expect(await verify(await sign(message, { timestamp: now - 100, expiration: now - 1 }))).toEqual([
      result('fail', 'signature expired (x=)')])
    expect(await verify(await sign(message, { timestamp: now + 7200 }))).toEqual([
      result('permerror', 'signature timestamp (t=) is in the future')])
    expect(await verify(await sign(message, { timestamp: now, expiration: now - 10 }))).toEqual([
      result('permerror', 'x= is not after t=')])
    // RFC 6376 §3.5: x= MUST be greater than t=. Equal is the boundary.
    expect(await verify(await sign(message, { timestamp: now, expiration: now }))).toEqual([
      result('permerror', 'x= is not after t=')])
    expect(await verify(await sign(message, { timestamp: now - 1, expiration: now }))).toEqual([passed])
  })

  it('maps key lookup outcomes', async () => {
    const signed = await sign(message)
    expect(await verify(signed, { resolver: withKey('v=DKIM1; k=rsa; p=') })).toEqual([result('fail', 'key revoked')])
    expect(await verify(signed, { resolver: fakeResolver({}) })).toEqual([result('permerror', 'no key record')])
    const servfail: TxtLookup = { status: 'error', reason: 'DNS status 2' }
    expect(await verify(signed, { resolver: fakeResolver({ [bankKey]: servfail }) })).toEqual([
      result('temperror', 'key lookup failed: DNS status 2')])
    const throwing: KeyResolver = { txt: () => Promise.reject(new Error('socket closed')) }
    expect(await verify(signed, { resolver: throwing })).toEqual([result('temperror', 'key lookup failed: Error: socket closed')])
    const two: TxtLookup = { status: 'found', records: [rsa.record, rsa.record], ttl: 60 }
    expect(await verify(signed, { resolver: fakeResolver({ [bankKey]: two }) })).toEqual([
      result('permerror', 'several key records')])
  })

  it('honours key record tags', async () => {
    const signed = await sign(message)
    const p = rsa.record.slice(rsa.record.indexOf('p='))
    const cases: [string, ReturnType<typeof result>][] = [
      [`v=DKIM1; h=sha1:sha256; s=email; k=rsa; ${p}`, passed],
      [`v=DKIM1; s=*; t=s; ${p}`, passed],
      [`v=DKIM1; h=sha1; ${p}`, result('permerror', 'key does not allow sha256')],
      [`v=DKIM1; k=ed25519; ${p}`, result('permerror', 'key type does not match a=')],
      [`v=DKIM1; s=other; ${p}`, result('permerror', 'key is not for email')],
      [`v=DKIM2; ${p}`, result('permerror', 'unsupported key record version')],
      // RFC 6376 §3.6.1: v=, if present, MUST be the first tag.
      [`k=rsa; v=DKIM1; ${p}`, result('permerror', 'v= is not the first key record tag')],
      [`k=rsa; ${p}`, passed],
      [`v=DKIM1; t=y; ${p}`, result('neutral', 'signature verifies, but the key is in testing mode (t=y)')],
      ['v=DKIM1; k=rsa', result('permerror', 'key record has no p= tag')],
      ['v=DKIM1; p=!!!', result('permerror', 'malformed p= tag')],
      ['v=DKIM1; p=AAAA', result('permerror', 'malformed RSA key')],
      ['v=DKIM1; p; k=rsa', result('permerror', 'malformed key record')],
    ]
    for (const [record, expected] of cases) expect(await verify(signed, { resolver: withKey(record) })).toEqual([expected])
    const sub = await sign(message, { identity: 'alerts@mail.example-bank.test' })
    expect(await verify(sub)).toEqual([passed])
    expect(await verify(sub, { resolver: withKey(`v=DKIM1; t=s; ${p}`) })).toEqual([
      result('permerror', 'key requires i= to use d= exactly (t=s)')])
  })

  it('accepts a bare PKCS#1 RSA key and enforces RSA key sizes', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 1024,
      publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair
    const signed = await sign(message, { key: { algorithm: 'rsa-sha256', privateKey: pair.privateKey, record: '' } })
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey
    expect(await verify(signed, { resolver: withKey(`p=${b64(pkcs1(jwk))}`) })).toEqual([passed])
    const small = base64url(new Uint8Array(64).fill(0xc5))
    expect(await verify(signed, { resolver: withKey(`p=${b64(pkcs1({ n: small, e: 'AQAB' }))}`) })).toEqual([
      result('permerror', 'RSA key of 512 bits is below 1024')])
  })

  it('rejects malformed or unsupported signature fields', async () => {
    const signed = await sign(message)
    const edit = (from: string, to: string) => verify(signed.replace(from, to))
    expect(await edit('a=rsa-sha256', 'a=rsa-sha1')).toEqual([result('permerror', 'rsa-sha1 is not accepted (RFC 8301)')])
    expect(await edit('a=rsa-sha256', 'a=rsa-sha512')).toEqual([result('permerror', 'unsupported algorithm')])
    expect(await edit('v=1', 'v=2')).toEqual([result('permerror', 'unsupported version')])
    expect(await edit('v=1;', 'v=1; v=1;')).toEqual([result('permerror', 'malformed tag list', '', '')])
    expect(await edit('c=relaxed/relaxed', 'c=relaxed/fancy')).toEqual([result('permerror', 'unsupported canonicalization')])
    expect(await edit('h=from:to:subject:date:message-id:mime-version:content-type:content-transfer-encoding:from:subject', 'h=to:subject'))
      .toEqual([result('permerror', 'h= does not sign From')])
    expect(await edit('h=from:', 'q=dns/other; h=from:')).toEqual([result('permerror', 'unsupported q= query method')])
    expect(await edit('h=from:', 'i=alerts@evil.test; h=from:')).toEqual([result('permerror', 'i= is not within d=')])
    // AUID grammar (RFC 6376 §3.5): [Local-part] "@" domain-name, the local part dkim-quoted-printable.
    for (const identity of ['@example-bank.test', 'card.alerts@example-bank.test', 'a=40b@mail.example-bank.test'])
      expect(await verify(await sign(message, { identity })), identity).toEqual([passed])
    for (const identity of ['alerts@x@example-bank.test', 'alerts.@example-bank.test', 'al erts@example-bank.test',
      'alerts@example-bank.test.', 'alerts@-bad.example-bank.test', 'example-bank.test'])
      expect(await verify(await sign(message, { identity })), identity).toEqual([result('permerror', 'malformed i= tag')])
    expect(await edit('bh=', 'bh=AAAA')).toEqual([result('permerror', 'malformed bh= tag')])
    expect(await edit('d=example-bank.test', 'd=bad_domain.test')).toEqual([
      result('permerror', 'malformed d= tag', 'bank', 'bad_domain.test')])
    expect(await edit(' s=bank;', ' x=1;')).toEqual([result('permerror', 'missing s= tag', '')])
    expect(await edit('h=from:', 'q=dns/txt; h=from:')).toEqual([result('fail', 'signature does not verify')])
  })

  it('evaluates at most five signatures, and only selected ones', async () => {
    let signed = message
    for (let i = 0; i < 6; i++) signed = await sign(signed)
    const results = await verify(signed)
    expect(results.slice(0, 5)).toEqual(Array(5).fill(passed))
    expect(results[5]).toEqual(result('neutral', 'not evaluated: over the limit of 5 signatures'))
    const mixed = await signMessage(await sign(message), { domain: 'forwarder.test', selector: 'fwd', key: rsa })
    const lookups = fakeResolver({ [bankKey]: rsa.record })
    expect(await verify(mixed, { resolver: lookups, select: domain => domain === 'example-bank.test' })).toEqual([
      result('neutral', 'not evaluated: d= not selected', 'fwd', 'forwarder.test'), passed])
    expect(lookups.names).toEqual([bankKey])
    expect(await verify(message)).toEqual([])
  })

  it('stays fast on adversarial whitespace', async () => {
    // The header stays under the 64 KiB header cap; the body has no cap below the 512 KiB message limit.
    const spaces = ' \t'.repeat(100_000)
    const hostile = message.replace('Subject: Card alert', `Subject: Card${spaces.slice(0, 60_000)}alert`) +
      `x${spaces}y${spaces}\n${spaces}`
    expect(await verify(await sign(hostile))).toEqual([passed])
    // Over the cap, the header block is not read at all, so no signature is found.
    expect(await verify(await sign(message.replace('Subject: Card alert', `Subject: Card${spaces}alert`)))).toEqual([])
  })
})

describe('DNS-over-HTTPS key lookup', () => {
  const record = 'v=DKIM1; k=rsa; p=' + 'A'.repeat(400)
  const table = { [bankKey]: record, 'down._domainkey.example-bank.test': 'servfail' }

  it('queries the JSON API and joins split TXT strings', async () => {
    const requests: Request[] = []
    const resolver = new DohResolver(async (url, init) => {
      requests.push(new Request(url, init))
      return dohAnswer(table, new URL(url).searchParams.get('name')!)
    })
    expect(await resolver.txt(bankKey)).toEqual({ status: 'found', records: [record], ttl: 300 })
    expect(requests[0].url).toBe(`${dohEndpoint}?name=${bankKey}&type=TXT`)
    expect(requests[0].headers.get('accept')).toBe('application/dns-json')
    expect(await resolver.txt('missing._domainkey.example-bank.test')).toEqual({ status: 'missing', ttl: 120 })
    expect(await resolver.txt('down._domainkey.example-bank.test')).toEqual({ status: 'error', reason: 'DNS status 2' })
  })

  it('reports transport failures and odd answers', async () => {
    const answer = (body: unknown, status = 200) => new DohResolver(async () => Response.json(body, { status })).txt(bankKey)
    expect(await new DohResolver(() => Promise.reject(new Error('offline'))).txt(bankKey)).toEqual({
      status: 'error', reason: 'DNS query failed: offline' })
    expect(await answer({}, 503)).toEqual({ status: 'error', reason: 'DNS query returned HTTP 503' })
    expect(await new DohResolver(async () => new Response('<html>')).txt(bankKey)).toEqual({
      status: 'error', reason: 'DNS answer is not JSON' })
    const question = [{ name: `${bankKey}.`, type: 16 }]
    const txt = (data: string, name = bankKey, TTL = 30) => ({ name: `${name}.`, type: 16, TTL, data })
    const soa = (minimum: number, TTL = 3600) =>
      ({ name: 'example-bank.test.', type: 6, TTL, data: `ns.test. host.test. 1 7200 3600 1209600 ${minimum}` })
    expect(await answer({ Status: 0, Question: question, Answer: [txt('"v=DKIM1; " "p=AB"')] })).toEqual({
      status: 'found', records: ['v=DKIM1; p=AB'], ttl: 30 })
    expect(await answer({ Status: 0, Question: question, Answer: [txt('"unterminated')] })).toEqual({
      status: 'error', reason: 'DNS answer has malformed TXT data' })
    // NODATA and NXDOMAIN are cached for the SOA minimum (at most five minutes), or not at all without an SOA.
    expect(await answer({ Status: 0, Question: question, Answer: [], Authority: [soa(45)] })).toEqual({ status: 'missing', ttl: 45 })
    expect(await answer({ Status: 3, Question: question, Authority: [soa(900, 20)] })).toEqual({ status: 'missing', ttl: 20 })
    expect(await answer({ Status: 3, Question: question, Authority: [soa(86_400, 86_400)] })).toEqual({ status: 'missing', ttl: 300 })
    expect(await answer({ Status: 0, Question: question })).toEqual({ status: 'missing', ttl: 0 })
    // Truncated, malformed or off-question answers are errors (temperror), never a missing key.
    const errors: [unknown, string][] = [
      [{ Status: 0, TC: true, Question: question, Answer: [txt('"p=AB"')] }, 'DNS answer is truncated'],
      [{ Status: 2, Question: question }, 'DNS status 2'],
      [{ Status: 5, Question: question }, 'DNS status 5'],
      [{ Question: question, Answer: [txt('"p=AB"')] }, 'DNS answer is malformed'],
      [{ Status: 0, Answer: [txt('"p=AB"')] }, 'DNS answer is for another question'],
      [{ Status: 0, Question: [{ name: 'other._domainkey.example-bank.test.', type: 16 }], Answer: [txt('"p=AB"')] },
        'DNS answer is for another question'],
      [{ Status: 0, Question: [{ name: `${bankKey}.`, type: 1 }], Answer: [txt('"p=AB"')] }, 'DNS answer is for another question'],
      [{ Status: 0, Question: question, Answer: [{ name: `${bankKey}.`, type: 16, data: '"p=AB"' }] }, 'DNS answer is malformed'],
      [{ Status: 0, Question: question, Answer: [txt('"p=AB"')], Authority: 'none' }, 'DNS answer is malformed'],
      [{ Status: 3, Question: question, Answer: [txt('"p=AB"')], Authority: [soa(60)] }, 'DNS answer is malformed'],
      [{ Status: 0, Question: question, Answer: [], Authority: [{ ...soa(60), data: 'ns.test. host.test.' }] },
        'DNS answer has a malformed SOA record'],
    ]
    for (const [body, reason] of errors) expect(await answer(body), reason).toEqual({ status: 'error', reason })
  })

  it('follows the CNAME chain and uses only the records at its end', async () => {
    const answer = (body: unknown) => new DohResolver(async () => Response.json(body)).txt(bankKey)
    const question = [{ name: bankKey.toUpperCase(), type: 16 }]
    const alias = (name: string, target: string, TTL = 900) => ({ name: `${name}.`, type: 5, TTL, data: `${target}.` })
    const txt = (name: string, data: string, TTL = 600) => ({ name: `${name}.`, type: 16, TTL, data })
    // The TTL is the lowest along the chain.
    expect(await answer({ Status: 0, Question: question, Answer: [
      alias(bankKey, 'k1.keys.test', 60), alias('k1.keys.test', 'k2.keys.test'), txt('k2.keys.test', '"p=AB"'),
    ] })).toEqual({ status: 'found', records: ['p=AB'], ttl: 60 })
    // Records off the chain are ignored: a TXT record at another owner is not the key.
    expect(await answer({ Status: 0, Question: question, Answer: [
      alias(bankKey, 'k1.keys.test'), txt('attacker.test', '"p=AB"'),
    ], Authority: [{ name: 'keys.test.', type: 6, TTL: 300, data: 'ns.test. h.test. 1 2 3 4 30' }] })).toEqual({ status: 'missing', ttl: 30 })
    expect(await answer({ Status: 0, Question: question, Answer: [txt('attacker.test', '"p=AB"')] })).toEqual({ status: 'missing', ttl: 0 })
    // A chain that stops without an answer, loops, forks or runs too long is an error.
    const broken: [unknown[], string][] = [
      [[alias(bankKey, 'k1.keys.test')], 'DNS answer ends the CNAME chain without an answer'],
      [[alias(bankKey, 'k1.keys.test'), alias('k1.keys.test', bankKey)], 'DNS answer has a malformed CNAME chain'],
      [[alias(bankKey, 'k1.keys.test'), alias(bankKey, 'k2.keys.test'), txt('k1.keys.test', '"p=AB"')],
        'DNS answer has a malformed CNAME chain'],
      [[...Array.from({ length: 9 }, (_, i) => alias(i ? `k${i}.test` : bankKey, `k${i + 1}.test`)), txt('k9.test', '"p=AB"')],
        'DNS answer has a malformed CNAME chain'],
    ]
    for (const [records, reason] of broken)
      expect(await answer({ Status: 0, Question: question, Answer: records }), reason).toEqual({ status: 'error', reason })
  })

  it('picks up a rotated key once the alias TTL runs out, even when the old key TTL has not', async () => {
    let clock = 0
    const [v1, v2] = [await rsaKey(), await rsaKey()]
    const keys: Record<string, DohEntry> = {
      [bankKey]: { cname: 'bank-v1.keys.provider.test', ttl: 60 },
      'bank-v1.keys.provider.test': { txt: v1.record, ttl: 3600 },
      'bank-v2.keys.provider.test': { txt: v2.record, ttl: 3600 },
    }
    const queries: string[] = []
    const resolver = new CachingResolver(new DohResolver(async url => {
      const name = new URL(url).searchParams.get('name')!
      queries.push(name)
      return dohAnswer(keys, name)
    }), { now: () => clock })
    const [before, after] = [await sign(message, { key: v1 }), await sign(message, { key: v2 })]
    expect(await verify(before, { resolver })).toEqual([passed])
    keys[bankKey] = { cname: 'bank-v2.keys.provider.test', ttl: 60 }
    clock = 59_999
    expect(await verify(after, { resolver })).toEqual([result('fail', 'signature does not verify')])
    clock = 60_000
    expect(await verify(after, { resolver })).toEqual([passed])
    expect(queries).toEqual([bankKey, bankKey])
  })

  it('decodes TXT presentation escapes', () => {
    expect(txtData('"a\\"b\\\\c\\059d" "e"')).toBe('a"b\\c;de')
    expect(txtData('v=DKIM1; p=AB')).toBe('v=DKIM1; p=AB')
    expect(txtData('"a" x')).toBeUndefined()
  })

  it('caches answers for their TTL, but not failures', async () => {
    let clock = 0
    let calls = 0
    const answers: TxtLookup[] = [
      { status: 'error', reason: 'down' },
      { status: 'found', records: ['one'], ttl: 60 },
      { status: 'found', records: ['two'], ttl: 99_999 },
      { status: 'missing', ttl: 0 },
    ]
    const cache = new CachingResolver({ txt: async () => answers[calls++] }, { now: () => clock, maxTtl: 3600 })
    expect(await cache.txt('A')).toEqual(answers[0])
    expect(await cache.txt('a')).toEqual(answers[1])
    clock = 59_999
    expect(await cache.txt('a')).toEqual(answers[1])
    clock = 60_000
    expect(await cache.txt('a')).toEqual(answers[2])
    clock += 3_599_999
    expect(await cache.txt('a')).toEqual(answers[2])
    expect(calls).toBe(3)
    clock += 1
    expect(await cache.txt('a')).toEqual(answers[3])
    expect(calls).toBe(4)
  })

  it('evicts the oldest entry when full', async () => {
    const names: string[] = []
    const cache = new CachingResolver({ async txt(name) { names.push(name); return { status: 'found', records: [name], ttl: 60 } } },
      { now: () => 0, maxEntries: 2 })
    for (const name of ['a', 'b', 'a', 'c', 'b', 'a']) await cache.txt(name)
    expect(names).toEqual(['a', 'b', 'c', 'a'])
  })
})

function base64url(bytes: Uint8Array) {
  return b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// RSAPublicKey ::= SEQUENCE { modulus INTEGER, publicExponent INTEGER }, DER-encoded.
function pkcs1(jwk: { n?: string; e?: string }) {
  const bytes = (value: string) => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  const der = (tag: number, content: number[]) => {
    const n = content.length
    return [tag, ...(n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]), ...content]
  }
  const integer = (value: Uint8Array) => der(0x02, value[0] & 0x80 ? [0, ...value] : [...value])
  return new Uint8Array(der(0x30, [...integer(bytes(jwk.n!)), ...integer(bytes(jwk.e!))]))
}
