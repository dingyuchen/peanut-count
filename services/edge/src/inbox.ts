import { field, HttpError, invalid, json, readBody, uuid } from './http'
import type { ledgerClient } from './ledger-client'
import { decode } from './tokens'

export type ReviewCorrection = Partial<Record<typeof correctedFields[number], string>>
const correctedFields = ['date', 'amount', 'currency', 'merchant', 'account', 'category'] as const
const fingerprint = /^[a-f0-9]{64}$/
const receivedAt = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

function inboxCursor(value: string | null) {
  if (value === null) return null
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(value)) invalid('Invalid inbox cursor')
  let decoded: string
  try { decoded = new TextDecoder().decode(decode(value)) } catch { invalid('Invalid inbox cursor') }
  const [received_at, fp, extra] = decoded.split('/')
  if (!receivedAt.test(received_at) || !fp || !fingerprint.test(fp) || extra !== undefined)
    invalid('Invalid inbox cursor')
  return { received_at, fingerprint: fp }
}

export async function emailInbox(request: Request, url: URL, ledger: ReturnType<typeof ledgerClient>) {
  if (request.method === 'GET' && url.pathname === '/v1/inbox') {
    const raw = url.searchParams.get('limit')
    const limit = raw === null ? 50 : Number(raw)
    if ((raw !== null && !/^\d+$/.test(raw)) || !Number.isInteger(limit) || limit < 1 || limit > 200)
      invalid('limit must be between 1 and 200')
    return json(await ledger.inbox(limit, inboxCursor(url.searchParams.get('cursor'))))
  }
  if (request.method === 'POST') {
    const action = /^\/v1\/inbox\/([a-f0-9]{64})\/(resolve|dismiss|reparse)$/.exec(url.pathname)
    if (action) {
      const [, fp, operation] = action
      if (operation === 'reparse') {
        const result = await ledger.reparseEmail(fp)
        if ('status' in result) return json(result)
        if (result.error === 'raw_unreadable') throw new HttpError(422, result.error, 'The raw email could not be read')
        throw new HttpError(404, 'not_found', 'No retained raw email')
      }
      if (operation === 'dismiss') {
        if (!await ledger.dismissEmail(fp)) throw new HttpError(404, 'not_found', 'Unknown inbox item')
        return new Response(null, { status: 204 })
      }
      const body = await readBody(request)
      const opId = field(body, 'op_id', 36)
      if (!uuid.test(opId)) invalid('Invalid op_id')
      const corrected: ReviewCorrection = {}
      for (const key of correctedFields) {
        const value = body[key]
        if (value === undefined) continue
        if (typeof value !== 'string' || value.length > 4096) invalid('Invalid ' + key)
        corrected[key] = value
      }
      const result = await ledger.resolveEmail(fp, opId, corrected)
      if (result === 'not_found') throw new HttpError(404, 'not_found', 'Unknown inbox item')
      if (result === 'stale_target') throw new HttpError(409, result, 'The resolving op has not been committed')
      return new Response(null, { status: 204 })
    }
  }
  throw new HttpError(404, 'not_found', 'Unknown inbox route')
}
