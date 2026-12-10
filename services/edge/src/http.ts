export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}
export function invalid(message: string): never { throw new HttpError(400, 'schema', message) }
export function unauthorized(): never { throw new HttpError(401, 'unauthorized', 'Invalid or expired credentials') }
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export async function readBody(request: Request) {
  let value: unknown
  try { value = await request.json() } catch { invalid('Expected a JSON object') }
  if (!object(value)) invalid('Expected a JSON object')
  return value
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
