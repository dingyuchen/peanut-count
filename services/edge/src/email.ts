import { addressParser, type Email } from 'postal-mime'
import { defaultKeyResolver } from './dkim'
import type { Bindings } from './env'
import { BoundedResolver, gmailConfirmationSender, senderDomain, senderPolicy, TemporaryFailure,
  type IntakeAuth, type Sender } from './email-policy'
import { ledgerClient } from './ledger-client'
import { fieldValue, parseMime, readRawMessage, type RawMessage } from './raw-message'
import { Registry } from './registry'

export const maxEmailBytes = 512 * 1024

export { parseMime }

export function emailInput(mail: Email, forwarded = false) {
  return {
    from: (mail.from?.address ?? '').toLowerCase(),
    to: (mail.to ?? []).flatMap(address => address.group
      ? address.group.map(member => member.address) : [address.address]),
    subject: mail.subject ?? '',
    date: mail.date ?? null,
    message_id: mail.messageId ?? null,
    text: mail.text ?? null,
    html: mail.html ?? null,
    forwarded,
    // The core only needs the Message-ID fallback. Authentication was checked at the Worker boundary.
    headers: mail.headers.filter(header => header.key === 'message-id'),
  }
}

export type EmailInput = ReturnType<typeof emailInput>
/** `token` keys the hourly booking budget; `auth` is the intake decision, stored with the row. */
export type EmailDelivery = { email: EmailInput; raw: ArrayBuffer | null; rawFingerprint: string; token: string; auth: IntakeAuth }

/**
 * The email the core sees. A wrapper's Message-ID or Date that the qualifying signature does not sign is withheld.
 * Without a signed Message-ID the core keys deduplication on From, Date, Subject and body, and the policy then
 * requires a signed Date. An attached original's fields are part of the signed body and are kept.
 */
export function signedInput(email: EmailInput, signed: Pick<IntakeAuth, 'messageIdSigned' | 'dateSigned'>): EmailInput {
  if (email.forwarded) return email
  return {
    ...email,
    ...signed.messageIdSigned ? {} : { message_id: null, headers: [] },
    ...signed.dateSigned ? {} : { date: null },
  }
}

/**
 * The sender, read from the one raw From field that DKIM covers. PostalMime parses the same bytes and must
 * read the same single mailbox, or there is no sender.
 */
export function rawSender(message: RawMessage, mail: Email): Sender | undefined {
  const [field, ...others] = message.byName.get('from') ?? []
  if (field === undefined || others.length) return
  const mailboxes = addressParser(fieldValue(message.fields[field]))
  const address = mailboxes.length === 1 ? mailboxes[0].address?.toLowerCase() : undefined
  const domain = address && senderDomain(address)
  if (!domain || address !== mail.from?.address?.toLowerCase() || !singleSender(mail)) return
  return { field, address, domain }
}

function singleSender(mail: Email) {
  const from = mail.headers.filter(header => header.key === 'from')
  return from.length === 1 && addressParser(from[0].value).length === 1 && !!mail.from?.address
}

export async function attachedOriginal(mail: Email) {
  const messages = mail.attachments.filter(attachment => attachment.mimeType === 'message/rfc822')
  if (messages.length !== 1) return null
  try {
    const original = await parseMime(messages[0].content)
    if (singleSender(original)) return emailInput(original, true)
  } catch {
    // The wrapper is still available for review when its attachment is malformed.
  }
  return null
}

export async function rawMimeFingerprint(raw: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)),
    byte => byte.toString(16).padStart(2, '0')).join('')
}

async function readMime(stream: ReadableStream<Uint8Array>) {
  // Cloudflare reports rawSize up front. Also bound the actual stream.
  const reader = stream.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxEmailBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(new Uint8Array(value))
    }
  } finally { reader.releaseLock() }
  return new Blob(chunks).arrayBuffer()
}

export async function receiveEmail(message: ForwardableEmailMessage, env: Bindings) {
  if (message.rawSize > maxEmailBytes) return message.setReject('Message exceeds 512 KB')
  const [local, domain, extra] = message.to.toLowerCase().split('@')
  const token = /^tx\+([a-f0-9]{32})$/.exec(local)?.[1]
  if (!token || extra !== undefined || domain !== env.INGEST_DOMAIN.toLowerCase())
    return message.setReject('Unknown recipient')

  const registry = new Registry(env.REGISTRY)
  const user = await registry.inboundUser(token)
  if (!user) return message.setReject('Unknown recipient')
  // Resource protection before any parsing: every attempt counts, and past the limit the sender retries later.
  if (!await registry.inboundAttempt(token)) throw new TemporaryFailure('Inbound attempt limit reached')
  const reject = async (reason: string) => {
    const allowed = await registry.allowInbound(token)
    message.setReject(allowed ? reason : 'Inbound rejection limit exceeded')
  }

  const raw = await readMime(message.raw)
  if (!raw) return message.setReject('Message exceeds 512 KB')
  // One reading of the header block and body serves DKIM and PostalMime alike. A header block that readers
  // could split differently is refused outright, never held for review.
  const rawMessage = readRawMessage(raw)
  if (rawMessage.ambiguity) {
    console.log(JSON.stringify({ event: 'email_ambiguous_header', user, ambiguity: rawMessage.ambiguity }))
    return reject('Ambiguous message header')
  }
  let mail: Email
  try { mail = await parseMime(rawMessage.bytes) } catch { return reject('Invalid MIME message') }
  const sender = rawSender(rawMessage, mail)
  if (!sender) return reject('Unauthorized sender')
  const trust = sender.address === gmailConfirmationSender ? { verified: false, allowlisted: false, addresses: [] }
    : await registry.inboundTrust(user, sender.address, sender.domain)
  // DKIM is verified before the booking budget is touched. Key lookups that miss the cache are bounded per token.
  // A failed or refused lookup throws TemporaryFailure: Cloudflare then answers 4xx and the sender retries.
  const resolver = new BoundedResolver(defaultKeyResolver, token, () => registry.inboundKeyLookup(token))
  const auth = await senderPolicy(rawMessage, sender, message.from, trust, { resolver })
  if (!auth) return reject('Unauthorized sender')

  // The attached From describes the trusted user's original. It cannot authenticate the wrapper.
  const email = (trust.verified ? await attachedOriginal(mail) : null) ?? emailInput(mail)
  // The ledger debits the booking budget once per distinct message, and decides whether to keep the raw copy.
  await ledgerClient(env.LEDGER.getByName(user)).ingestEmail({
    email: signedInput(email, auth), raw: env.RAW_EMAIL_KEY ? raw : null,
    rawFingerprint: await rawMimeFingerprint(raw), token, auth,
  })
}
