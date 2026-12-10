export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}
export function invalid(message: string): never { throw new HttpError(400, 'schema', message) }
export function unauthorized(): never { throw new HttpError(401, 'unauthorized', 'Invalid or expired credentials') }
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
// Each op is validated against the full history, so a push is bounded like a pull page.
// (Kept out of index.ts: workerd only accepts handlers and classes as named exports of the entry module.)
export const maxPushOps = 500
export const maxPushBytes = 2 * 1024 * 1024
export function tooLarge(message: string): never { throw new HttpError(413, 'too_large', message) }
// Reads at most maxBytes of a JSON object body; larger bodies are refused without buffering them whole.
export async function readBody(request: Request, maxBytes = 64 * 1024) {
  if (Number(request.headers.get('Content-Length')) > maxBytes) tooLarge('Request body is too large')
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = request.body?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      tooLarge('Request body is too large')
    }
    chunks.push(value)
  }
  let value: unknown
  try { value = JSON.parse(await new Blob(chunks).text()) } catch { invalid('Expected a JSON object') }
  if (!object(value)) invalid('Expected a JSON object')
  return value
}
// The `code` of a ledger core error (CoreError and the errors wrapCore normalizes), if any.
export function errorCode(err: unknown): string | undefined {
  const code = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : undefined
}
export function field(body: Record<string, unknown>, key: string, max = 256) {
  const value = body[key]
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid('Invalid ' + key)
  return value
}
export function deviceId(body: Record<string, unknown>) {
  const id = field(body, 'device_id', 128)
  if (['email', 'system'].includes(id)) invalid('Reserved device_id')
  return id
}
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}
