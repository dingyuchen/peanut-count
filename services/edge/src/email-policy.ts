import { addressParser } from 'postal-mime'
import { getDomain } from 'tldts'
import { verifyDkim, type CachingResolver, type DkimSignatureResult, type KeyResolver, type TxtLookup } from './dkim'
import { fieldValue, octets, parseMime, type RawField, type RawMessage } from './raw-message'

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
 * Parses one Authentication-Results value (RFC 8601). For diagnostic logs only. Cloudflare documents
 * prepending its own field on the receiving MX, but the sender and every earlier hop can write one too, and
 * the Worker verifies DKIM itself, so no Authentication-Results field is ever trusted.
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
function receivedAuthentication(message: RawMessage) {
  return message.fields.filter(({ name }) => name === 'authentication-results' || name === 'arc-authentication-results')
    .slice(0, 6).map(field => {
      const value = fieldValue(field)
      const parsed = parseAuthenticationResults(field.name === 'authentication-results' ? value : value.replace(/^\s*i\s*=\s*\d+\s*;/i, ''))
      return {
        header: field.name,
        authserv_id: parsed?.authservId.slice(0, 100) ?? null,
        results: parsed?.results.slice(0, 10).map(({ method, result, properties }) =>
          [`${method}=${result}`, properties.has('header.d') && `header.d=${properties.get('header.d')}`].filter(Boolean).join(' ')) ?? null,
      }
    })
}

/**
 * The organizational domain used for relaxed DKIM alignment: the registrable domain under the Public Suffix
 * List, ICANN and private sections both (tldts, pinned). Tenants under a shared suffix (*.sch.uk, github.io)
 * get distinct organizational domains. A public suffix itself is its own organizational domain.
 */
export function organizationalDomain(domain: string) {
  const lower = domain.toLowerCase()
  return getDomain(lower, { allowPrivateDomains: true, extractHostname: false }) ?? lower
}

/** Relaxed alignment: the DKIM d= and the From domain share an organizational domain. */
export const aligned = (signingDomain: string, fromDomain: string) =>
  organizationalDomain(signingDomain) === organizationalDomain(fromDomain)

/**
 * Thrown when mail should be retried later: no aligned signature passed and an aligned key could not be fetched,
 * or a lookup or attempt limit is saturated. Let it propagate out of the email handler: Cloudflare then answers
 * with a temporary 4xx and the sending server retries.
 */
export class TemporaryFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TemporaryFailure'
  }
}

// Key lookups that miss the cache run at most this many at a time per token in one isolate.
export const maxConcurrentLookups = 4
const inflight = new Map<string, number>()

/**
 * Bounds the DKIM key lookups one inbound token can cause (finding 7). Cached answers are free. A miss must
 * get a slot (at most `maxConcurrentLookups` at a time per token in this isolate) and be admitted by `admit`,
 * the token's hourly budget across isolates. A refused lookup is a resolver error, so the signature is
 * temperror and the message is tempfailed without any DNS query.
 */
export class BoundedResolver implements KeyResolver {
  constructor(private readonly cache: CachingResolver, private readonly token: string,
    private readonly admit: () => Promise<boolean>) {}

  async txt(name: string): Promise<TxtLookup> {
    const hit = this.cache.peek(name)
    if (hit) return hit
    const running = inflight.get(this.token) ?? 0
    if (running >= maxConcurrentLookups) return { status: 'error', reason: 'too many concurrent key lookups' }
    inflight.set(this.token, running + 1)
    try {
      if (!await this.admit()) return { status: 'error', reason: 'key lookup limit reached' }
      return await this.cache.txt(name)
    } finally {
      const left = (inflight.get(this.token) ?? 1) - 1
      if (left) inflight.set(this.token, left)
      else inflight.delete(this.token)
    }
  }
}

export interface PolicyOptions {
  resolver?: KeyResolver
  /** Verification time in Unix seconds. */
  now?: number
  log?: (entry: Record<string, unknown>) => void
}

const logJson = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry))

/** Bumped whenever what admits mail, or what lets admitted mail book automatically, changes. Stored per row. */
export const authPolicyVersion = 3

/**
 * What the intake decided for accepted mail. Only `bookable` mail may create a ledger entry, at intake or on
 * reparse; the others are review reasons.
 */
export type IntakeOutcome = 'bookable' | 'dkim_coverage' | 'unverified_recipient'

export interface IntakeAuth {
  version: number
  outcome: IntakeOutcome
  /** The Message-ID field was signed, so it may key deduplication. */
  messageIdSigned: boolean
  /** The Date field (or its absence) was signed. An unsigned Date is withheld from the core. */
  dateSigned: boolean
}

/** The sole From field of the raw message and the address read from it. */
export interface Sender { field: number; address: string; domain: string }

export interface SenderTrust {
  /** The From address is one of the user's verified addresses: a manual forward. */
  verified: boolean
  /** The From domain is on the user's bank allowlist: an automatic forward. */
  allowlisted: boolean
  /** The user's verified addresses, lowercased. */
  addresses: string[]
}

/**
 * The key a mailbox is matched on: the lowercased address. Gmail ignores dots and a +tag in the local part and
 * delivers googlemail.com to gmail.com, so those addresses are reduced to the mailbox they reach.
 */
export function mailboxKey(address: string) {
  const lower = address.toLowerCase()
  const at = lower.lastIndexOf('@')
  const domain = lower.slice(at + 1)
  if (at < 1 || (domain !== 'gmail.com' && domain !== 'googlemail.com')) return lower
  const local = lower.slice(0, at).split('+')[0].replace(/\./g, '')
  return local ? `${local}@gmail.com` : lower
}

/**
 * Whether PostalMime reads this Content-Type field as a multipart root. PostalMime decides from the value alone:
 * a multipart/* type with a non-empty ASCII boundary, or else text/plain. So PostalMime is asked directly. Under
 * a multipart root, a body line that is no delimiter is preamble and is dropped. Under any other type it comes
 * back as text, HTML or an attachment.
 */
async function multipartRoot(field: RawField) {
  try {
    const probe = await parseMime(octets(`${field.raw}\r\n\r\npostal-probe\r\n`))
    return !probe.text && !probe.html && !probe.attachments.length
  } catch {
    return false
  }
}

// Fields the core interprets, each of which must be signed: its instance covered, or, when absent, its absence
// (the name listed in h=). An unsigned field could be added, changed or deleted, and a deleted one cannot be told
// apart from one never sent. Subject picks the template. Content-Type and Content-Transfer-Encoding decide how the
// signed body bytes decode, so they also decide the fingerprint and every value read from the body.
const interpreted = ['from', 'subject', 'content-type', 'content-transfer-encoding']

async function coverage(message: RawMessage, result: DkimSignatureResult, addresses: Set<string> | undefined) {
  const covers = (name: string) => {
    const index = message.byName.get(name)?.[0]
    return index === undefined ? !!result.headers?.includes(name) : !!result.covered?.includes(index)
  }
  const messageId = message.byName.has('message-id') && covers('message-id')
  const date = covers('date')
  let missing = interpreted.filter(name => !covers(name))
  // A multipart root applies its own transfer encoding only to the preamble and epilogue. Each part's encoding is
  // inside the signed body, so a signed multipart Content-Type that PostalMime parses as one needs no signed CTE.
  const contentType = message.byName.get('content-type')?.[0]
  if (missing.includes('content-transfer-encoding') && !missing.includes('content-type') && contentType !== undefined &&
    await multipartRoot(message.fields[contentType])) missing = missing.filter(name => name !== 'content-transfer-encoding')
  // Date only keys the fallback fingerprint, used when no signed Message-ID does.
  if (!messageId && !date) missing.push('date')
  // An automatic bank forward must name this user: a signed To or Cc with one of their verified addresses.
  const recipient = !addresses || ['to', 'cc'].some(name => message.byName.has(name) && covers(name) &&
    addressParser(fieldValue(message.fields[message.byName.get(name)![0]]), { flatten: true })
      .some(mailbox => addresses.has(mailboxKey(mailbox.address ?? ''))))
  const outcome: IntakeOutcome = missing.length ? 'dkim_coverage' : recipient ? 'bookable' : 'unverified_recipient'
  return { outcome, missing, recipient, messageId, date }
}

const outcomeRank: Record<IntakeOutcome, number> = { bookable: 0, unverified_recipient: 1, dkim_coverage: 2 }

/**
 * Sender policy (PLAN §6.1) over the one validated reading of the message. An ambiguous reading is refused. The
 * From address must be a known sender: an allowlisted bank domain (auto-forward), one of the user's verified
 * addresses (manual forward), or Gmail's forwarding confirmation sender. A DKIM signature aligned with the From
 * domain must verify and cover the very From field that `sender` was read from. Received Authentication-Results
 * and ARC fields are only logged.
 *
 * Accepted mail books automatically only when one such signature also signs the fields the core interprets
 * (`interpreted`, and Date unless a signed Message-ID keys deduplication) and, for a bank forward, a To or Cc
 * naming one of the user's verified addresses. Otherwise it is held for review. An unsigned Message-ID or Date
 * is withheld from the core.
 */
export async function senderPolicy(message: RawMessage, sender: Sender, envelope: string, trust: SenderTrust,
  options: PolicyOptions = {}): Promise<IntakeAuth | undefined> {
  const log = options.log ?? logJson
  if (message.ambiguity) {
    log({ event: 'email_sender_policy', verdict: 'reject', from_domain: sender.domain, ambiguity: message.ambiguity })
    return
  }
  const gmail = sender.address === gmailConfirmationSender
  const known = gmail || trust.verified || trust.allowlisted
  // Skip DNS work for refused mail, and verify only signatures that could authorize this From.
  const dkim: DkimSignatureResult[] = known
    ? await verifyDkim(message, { resolver: options.resolver, now: options.now, select: signer => aligned(signer, sender.domain) })
    : []
  const passes = dkim.filter(({ result, domain, covered }) =>
    result === 'pass' && aligned(domain, sender.domain) && !!covered?.includes(sender.field))
  const temporary = !passes.length && dkim.some(({ result, domain }) => result === 'temperror' && aligned(domain, sender.domain))
  const bank = !gmail && !trust.verified
  const addresses = bank ? new Set(trust.addresses.map(mailboxKey)) : undefined
  const [best] = (await Promise.all(passes.map(result => coverage(message, result, addresses))))
    .sort((a, b) => outcomeRank[a.outcome] - outcomeRank[b.outcome] || Number(b.messageId) - Number(a.messageId) ||
      Number(b.date) - Number(a.date))
  log({
    event: 'email_sender_policy', verdict: best ? 'accept' : temporary ? 'tempfail' : 'reject', from_domain: sender.domain,
    envelope_domain: senderDomain(envelope) ?? null, known, path: gmail ? 'gmail' : bank ? 'bank' : 'forward',
    outcome: best?.outcome ?? null, unsigned: best?.missing ?? null, message_id_signed: best?.messageId ?? null,
    date_signed: best?.date ?? null, dkim: dkim.map(({ covered: _, headers: __, ...verdict }) => verdict),
    received: receivedAuthentication(message),
  })
  if (temporary) throw new TemporaryFailure(`DKIM key lookup failed for ${sender.domain}`)
  return best && { version: authPolicyVersion, outcome: best.outcome, messageIdSigned: best.messageId, dateSigned: best.date }
}
