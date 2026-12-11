import { deleteAccount, sweepDeletions } from './account'
import { activityFeed } from './activity'
import { downloadBeancount } from './beancount-export'
import { queueDailyExports } from './export-cron'
import { ledgerClient } from './ledger-client'
import { syncVersion } from './client-version'
import type { Json } from './core'
import { auth, authenticate } from './auth'
import { receiveEmail } from './email'
import { TemporaryFailure } from './email-policy'
import { emailSettings } from './email-settings'
import { emailInbox } from './inbox'
import type { Bindings } from './env'
import { deviceId, HttpError, invalid, json, maxPushBytes, maxPushOps, object, readBody, tooLarge } from './http'
import { Registry } from './registry'
export { UserLedger } from './ledger-do'

function cursor(url: URL, key: string, fallback: number) {
  const raw = url.searchParams.get(key)
  if (raw === null) return fallback
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) invalid('Invalid ' + key)
  return Number(raw)
}

// Native clients receive the same URL as a universal link. A browser GET never consumes the token.
const magicLanding = `<!doctype html><meta charset="utf-8"><title>peanut-count</title>
<button id="verify">Sign in to peanut-count</button><p id="status" role="status"></p>
<script>
const token = new URLSearchParams(location.hash.slice(1)).get('token')
history.replaceState(null, '', location.pathname)
const status = document.querySelector('#status')
document.querySelector('button').onclick = async function () {
  // A web client that requested the link stored its verifier here. Links only work where they were requested.
  const verifier = localStorage.peanutLinkVerifier
  if (!verifier) { status.textContent = 'Open this link on the device that requested it.'; return }
  this.disabled = true
  try {
    const device = localStorage.peanutDevice || (localStorage.peanutDevice = crypto.randomUUID())
    const r = await fetch(location.pathname, { method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({token, verifier, device_id:device}) })
    if (!r.ok) throw new Error()
    const session = await r.json()
    sessionStorage.peanutSession = JSON.stringify(session)
    status.textContent = 'Signed in as ' + session.email + '.'
  } catch { status.textContent = 'Sign-in failed. Request a new link.' }
}
</script>`

function isSync(request: Request) {
  return (request.method === 'GET' || request.method === 'POST') && new URL(request.url).pathname === '/v1/sync'
}

async function route(request: Request, env: Bindings) {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method
  const registry = new Registry(env.REGISTRY)
  if (method === 'GET' && path === '/.well-known/apple-app-site-association')
    return json({ webcredentials: { apps: [env.APPLE_APP_ID] },
      applinks: { details: [{ appIDs: [env.APPLE_APP_ID], components: [{ '/': '/v1/auth/magic/verify' }] }] } })
  if (method === 'GET' && path === '/v1/auth/magic/verify')
    return new Response(magicLanding, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" } })
  if (path.startsWith('/v1/auth/')) {
    if (method === 'POST') return auth(request, env, registry, path)
    throw new HttpError(404, 'not_found', 'Unknown auth route')
  }
  const deleting = method === 'DELETE' && path === '/v1/me'
  const identity = await authenticate(request, env, registry, deleting)
  const user = identity.sub
  const ledger = ledgerClient(env.LEDGER.getByName(user))
  if (deleting) {
    await deleteAccount(env, user)
    return new Response(null, { status: 204 })
  }
  if (method === 'GET' && path === '/v1/me')
    return json({ user_id: user, inbound_address: 'tx+' + await registry.alias(user) + '@' + env.INGEST_DOMAIN })
  if (method === 'POST' && path === '/v1/me/inbound/rotate')
    return json({ inbound_address: 'tx+' + await registry.rotateAlias(user) + '@' + env.INGEST_DOMAIN })
  if (path === '/v1/settings' || path.startsWith('/v1/settings/'))
    return emailSettings(request, path, registry, user, ledger)
  if (path === '/v1/inbox' || path.startsWith('/v1/inbox/')) return emailInbox(request, url, ledger)
  if (path === '/v1/activity') return activityFeed(request, url, ledger)
  if (method === 'GET' && path === '/v1/export.beancount') return downloadBeancount(request, ledger)
  if (isSync(request)) {
    const { min_client_version, tooOld } = syncVersion(request, env)
    if (tooOld) return json({ code: 'client_too_old', min_client_version }, 426)
    if (method === 'GET') {
      const limit = cursor(url, 'limit', 500)
      if (limit < 1 || limit > 1000) invalid('limit must be between 1 and 1000')
      return json({ ...await ledger.pull(cursor(url, 'since', 0), limit), min_client_version })
    }
    const body = await readBody(request, maxPushBytes)
    if (deviceId(body) !== identity.device_id) throw new HttpError(403, 'device_mismatch', 'Session belongs to another device')
    if (typeof body.base_seq !== 'number' || !Number.isSafeInteger(body.base_seq) || body.base_seq < 0) invalid('Invalid base_seq')
    if (!Array.isArray(body.ops)) invalid('Expected an ops array')
    if (body.ops.length > maxPushOps) tooLarge(`Push at most ${maxPushOps} ops per request`)
    const ops = body.ops.map((op: unknown) => {
      if (!object(op) || typeof op.op_id !== 'string') invalid('Each op needs an op_id')
      return { op_id: op.op_id, body: (op.body ?? null) as Json }
    })
    return json({ ...await ledger.push(identity.device_id, body.base_seq, ops), min_client_version })
  }
  throw new HttpError(404, 'not_found', 'Unknown route')
}

export default {
  async fetch(request: Request, env) {
    try { return await route(request, env) } catch (err) {
      const metadata = isSync(request) ? { min_client_version: env.MIN_CLIENT_VERSION } : {}
      if (err instanceof HttpError) return json({ error: { code: err.code, message: err.message }, ...metadata }, err.status)
      console.error('Edge request failed', err instanceof Error ? err.name : 'Unknown error')
      return json({ error: { code: 'internal', message: 'Request failed' }, ...metadata }, 500)
    }
  },
  async scheduled(_controller, env) {
    const jobs = ['account deletion sweep', 'daily export fan-out'] as const
    const results = await Promise.allSettled([sweepDeletions(env), queueDailyExports(env)])
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected')
        console.error('Scheduled job failed', jobs[i], result.reason instanceof Error ? result.reason.name : 'Unknown error')
    }
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  },
  async email(message, env) {
    try { await receiveEmail(message, env) } catch (error) {
      console.error('Email handler failed', error instanceof TemporaryFailure ? 'retry requested' : 'internal')
      if (error instanceof TemporaryFailure) throw error
      throw new Error('Email handler failed')
    }
  },
} satisfies ExportedHandler<Bindings>
