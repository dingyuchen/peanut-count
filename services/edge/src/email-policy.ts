import type { Header } from 'postal-mime'
import { verifyDkim, type DkimSignatureResult, type KeyResolver } from './dkim'

export const gmailConfirmationSender = 'forwarding-noreply@google.com'

export function domainName(value: string) {
  return value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)
}

export function senderDomain(address: string) {
  const at = address.lastIndexOf('@')
  const domain = address.slice(at + 1).toLowerCase()
  return at > 0 && !/[@\s<>]/.test(address.slice(0, at)) && domainName(domain) ? domain : undefined
}

// Split RFC 8601 result clauses without interpreting semicolons inside comments or quoted values.
function clauses(header: string) {
  const result: string[] = []
  let clause = ''
  let depth = 0
  let quoted = false
  for (let i = 0; i < header.length; i++) {
    const c = header[i]
    if (c === '\\' && (quoted || depth)) {
      if (++i >= header.length) return
      if (quoted) clause += c + header[i]
    } else if (depth) {
      if (c === '(') depth++
      if (c === ')') depth--
    } else if (c === '"') {
      quoted = !quoted
      clause += c
    } else if (quoted) {
      clause += c
    } else if (c === '(') {
      depth = 1
      clause += ' '
    } else if (c === ')') {
      return
    } else if (c === ';') {
      result.push(clause.trim())
      clause = ''
    } else {
      clause += c
    }
  }
  if (depth || quoted) return
  result.push(clause.trim())
  return result
}

type AuthResult = { method: string; result: string; properties: Map<string, string> }

/**
 * Parses one Authentication-Results value (RFC 8601). For diagnostic logs only: the sender and every
 * hop can write this header, and Cloudflare does not document adding its own, so it is never trusted.
 */
export function parseAuthenticationResults(value: string) {
  const [authservId, ...results] = clauses(value) ?? []
  if (!authservId) return
  if (results.length === 1 && /^none$/i.test(results[0])) return { authservId, results: [] }
  const parsed: AuthResult[] = []
  for (const clause of results) {
    const method = /^([a-z][a-z0-9_-]*)(?:\s*\/\s*\d+)?\s*=\s*([a-z][a-z0-9_-]*)/i.exec(clause)
    if (!method) return
    const properties = new Map<string, string>()
    let rest = clause.slice(method[0].length)
    while (rest) {
      const prop = /^\s+(reason|[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s";]+))/i.exec(rest)
      if (!prop) return
      const name = prop[1].toLowerCase()
      if (properties.has(name)) return
      properties.set(name, (prop[2]?.replace(/\\(.)/g, '$1') ?? prop[3]).toLowerCase())
      rest = rest.slice(prop[0].length)
    }
    parsed.push({ method: method[1].toLowerCase(), result: method[2].toLowerCase(), properties })
  }
  return { authservId, results: parsed }
}

// What earlier hops claimed, for the log line. ARC-Authentication-Results start with an i= instance.
function receivedAuthentication(headers: Header[]) {
  return headers.filter(({ key }) => key === 'authentication-results' || key === 'arc-authentication-results')
    .slice(0, 6).map(({ key, value }) => {
      const parsed = parseAuthenticationResults(key === 'authentication-results' ? value : value.replace(/^\s*i\s*=\s*\d+\s*;/i, ''))
      return {
        header: key,
        authserv_id: parsed?.authservId.slice(0, 100) ?? null,
        results: parsed?.results.slice(0, 10).map(({ method, result, properties }) =>
          [`${method}=${result}`, properties.has('header.d') && `header.d=${properties.get('header.d')}`].filter(Boolean).join(' ')) ?? null,
      }
    })
}

// Labels that, under a two-letter country-code TLD, form a public suffix: co.uk, com.sg, com.au, or.jp.
const genericLabels = new Set(['ac', 'ad', 'asn', 'biz', 'co', 'com', 'ed', 'edu', 'firm', 'gen', 'go', 'gob', 'gov',
  'govt', 'gr', 'id', 'idv', 'in', 'ind', 'info', 'int', 'lg', 'ltd', 'me', 'mil', 'ne', 'net', 'nic', 'nom', 'or',
  'org', 'pe', 'per', 'plc', 're', 'sch', 'web'])
// Two-level suffixes outside country-code TLDs.
const twoLevelSuffixes = new Set(['co.com', 'eu.com', 'gb.com', 'gb.net', 'uk.com', 'uk.net', 'us.com', 'eu.org'])

/**
 * The organizational domain used for relaxed DKIM alignment: the last two labels, or the last three when the
 * last two are a known two-level public suffix (a generic label under a two-letter ccTLD, such as co.uk,
 * com.sg or com.au, or one of `twoLevelSuffixes`). This stands in for the Public Suffix List. Treating too
 * much as a suffix only makes alignment stricter. Deeper and private suffixes (city.kawasaki.jp, github.io)
 * are not known, so domains under them align with each other.
 */
export function organizationalDomain(domain: string) {
  const labels = domain.toLowerCase().split('.')
  const [second, top] = labels.slice(-2)
  const suffix = twoLevelSuffixes.has(`${second}.${top}`) || (top?.length === 2 && genericLabels.has(second))
  return labels.slice(suffix ? -3 : -2).join('.')
}

/** Relaxed alignment: the DKIM d= and the From domain share an organizational domain. */
export const aligned = (signingDomain: string, fromDomain: string) =>
  organizationalDomain(signingDomain) === organizationalDomain(fromDomain)

/**
 * Thrown when no aligned signature passed and an aligned key could not be fetched. Let it propagate out
 * of the email handler: Cloudflare then answers with a temporary 4xx and the sending server retries.
 */
export class TemporaryAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TemporaryAuthError'
  }
}

export interface PolicyOptions {
  resolver?: KeyResolver
  /** Verification time in Unix seconds. */
  now?: number
  log?: (entry: Record<string, unknown>) => void
}

const logJson = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry))

// RFC 6376 §8.15: h= picks the bottom instance of a field, so a copy added above a signed field is unsigned,
// yet a parser may read it. Mail with two of any field the parser relies on is refused.
const singletons = ['from', 'sender', 'subject', 'date', 'message-id', 'mime-version', 'content-type',
  'content-transfer-encoding']
const duplicateField = (headers: Header[]) => singletons.find(name => headers.filter(({ key }) => key === name).length > 1)

/**
 * Sender policy (PLAN §6.1). The From address must be a known sender: an allowlisted bank domain (auto-forward),
 * one of the user's verified addresses (manual forward), or Gmail's forwarding confirmation sender. The message
 * must also carry a DKIM signature that verifies over `raw` and whose d= is aligned with the From domain, and
 * no duplicate singleton fields. Received Authentication-Results and ARC headers are only logged.
 */
export async function senderAllowed(headers: Header[], from: string, envelope: string,
  verified: boolean, allowlisted: boolean, raw: ArrayBuffer | Uint8Array | string, options: PolicyOptions = {}) {
  const domain = senderDomain(from)
  if (!domain) return false
  const known = from === gmailConfirmationSender || allowlisted || verified
  const duplicate = duplicateField(headers)
  // Skip DNS work for refused mail, and verify only signatures that could authorize this From.
  const dkim: DkimSignatureResult[] = known && !duplicate
    ? await verifyDkim(raw, { resolver: options.resolver, now: options.now, select: signer => aligned(signer, domain) })
    : []
  const pass = dkim.some(({ result, domain: signer }) => result === 'pass' && aligned(signer, domain))
  const temporary = !pass && dkim.some(({ result, domain: signer }) => result === 'temperror' && aligned(signer, domain))
  ;(options.log ?? logJson)({
    event: 'email_sender_policy', verdict: pass ? 'accept' : temporary ? 'tempfail' : 'reject', from_domain: domain,
    envelope_domain: senderDomain(envelope) ?? null, known, duplicate_field: duplicate ?? null, dkim,
    received: receivedAuthentication(headers),
  })
  if (temporary) throw new TemporaryAuthError(`DKIM key lookup failed for ${domain}`)
  return pass
}
