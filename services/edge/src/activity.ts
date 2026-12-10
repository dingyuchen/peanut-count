import { HttpError, invalid, json } from './http'
import type { ledgerClient } from './ledger-client'
import { decode } from './tokens'

// The cursor is the opaque base64url form of the last listed item's ledger seq.
function activityCursor(value: string | null) {
  if (value === null) return null
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(value)) invalid('Invalid activity cursor')
  let decoded: string
  try { decoded = new TextDecoder().decode(decode(value)) } catch { invalid('Invalid activity cursor') }
  if (!/^[1-9]\d{0,15}$/.test(decoded) || !Number.isSafeInteger(Number(decoded))) invalid('Invalid activity cursor')
  return Number(decoded)
}

// C4: `GET /v1/activity?cursor=&limit=` lists automatic merges and categorizations, newest first, each with the op
// body that undoes it while that is still possible. `unmerge_stats` is an additive field (merge counts per template).
export async function activityFeed(request: Request, url: URL, ledger: ReturnType<typeof ledgerClient>) {
  if (request.method !== 'GET') throw new HttpError(404, 'not_found', 'Unknown activity route')
  const raw = url.searchParams.get('limit')
  const limit = raw === null ? 50 : Number(raw)
  if ((raw !== null && !/^\d+$/.test(raw)) || !Number.isInteger(limit) || limit < 1 || limit > 200)
    invalid('limit must be between 1 and 200')
  return json(await ledger.activity(limit, activityCursor(url.searchParams.get('cursor'))))
}
