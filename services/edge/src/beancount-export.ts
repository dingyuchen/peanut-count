import { HttpError } from './http'
import type { ledgerClient } from './ledger-client'

export const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10)
export const beancountContentType = 'text/plain; charset=utf-8'

export function matchesExportTag(condition: string | null, etag: string) {
  // If-None-Match uses weak comparison. Quoted entity tags may contain commas.
  if (!condition) return false
  if (condition.trim() === '*') return true
  for (const [, tag] of condition.matchAll(/(?:^|,)[ \t]*(?:W\/)?("[^"]*")[ \t]*(?=,|$)/g)) {
    if (tag === etag) return true
  }
  return false
}

export async function downloadBeancount(request: Request, ledger: ReturnType<typeof ledgerClient>) {
  const result = await ledger.conditionalExport(request.headers.get('If-None-Match'))
  if ('error' in result) throw new HttpError(422, result.error.code, result.error.message)
  const headers = { 'Cache-Control': 'private, no-cache', ETag: result.etag, Vary: 'Authorization' }
  if (!('beancount' in result)) return new Response(null, { status: 304, headers })
  // C1 returns complete text from WASM; stream the bytes for the HTTP download.
  return new Response(new Blob([result.beancount]).stream(), { headers: {
    ...headers,
    'Content-Type': beancountContentType,
    'Content-Disposition': `attachment; filename="peanut-count-${utcDay()}.beancount"`,
  } })
}
