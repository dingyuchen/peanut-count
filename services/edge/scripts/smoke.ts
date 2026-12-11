import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { unstable_readConfig } from 'wrangler'

const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, env: { type: 'string' } } })
const target = values.env
assert(values['base-url'], 'Pass --base-url with the deployed edge origin')
const base = new URL(values['base-url'])
assert(target === 'staging' || target === 'production', 'Pass --env staging or --env production')
assert((base.protocol === 'https:' || (base.protocol === 'http:' && base.hostname === '127.0.0.1')) &&
  base.pathname === '/' && !base.username && !base.password && !base.search && !base.hash,
  'Pass an HTTPS origin or a local HTTP origin at 127.0.0.1 via --base-url')
const secret = process.env.SMOKE_TEST_SECRET
assert(target !== 'staging' || secret, 'Set SMOKE_TEST_SECRET for the staging sign-in')

const { vars } = unstable_readConfig({ config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)), env: target })
assert.equal(vars.ENVIRONMENT, target, 'Wrong ENVIRONMENT in Wrangler configuration')
const { APPLE_APP_ID: appID, MIN_CLIENT_VERSION: minimum } = vars
assert(typeof minimum === 'string' && typeof appID === 'string', 'Configure the app ID and minimum version')
const appIDSeparator = appID.indexOf('.')
const bundleID = 'org.peanutcount.ios' + (target === 'staging' ? '.staging' : '')
assert(appIDSeparator > 0 && appID.slice(appIDSeparator + 1) === bundleID, 'APPLE_APP_ID must name the expected iOS variant')

async function call(path: string, status: number, init: RequestInit = {}) {
  const response = await fetch(new URL(path, base), { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) })
  assert.equal(response.status, status, `${init.method ?? 'GET'} ${path} returned HTTP ${response.status}, expected ${status}`)
  return response
}

const aasa = await call('/.well-known/apple-app-site-association', 200)
assert.match(aasa.headers.get('Content-Type') ?? '', /^application\/json\b/)
assert.deepEqual(await aasa.json(), {
  webcredentials: { apps: [appID] },
  applinks: { details: [{ appIDs: [appID], components: [{ '/': '/v1/auth/magic/verify' }] }] },
})

for (const method of ['GET', 'POST']) {
  const response = await call('/v1/sync', 401, { method })
  const payload = await response.json()
  assert.equal(payload.error.code, 'unauthorized')
  assert.equal(payload.min_client_version, minimum)
}

for (const path of [
  'magic/request', 'magic/verify', 'refresh',
  'passkey/register/options', 'passkey/register/verify', 'passkey/login/options', 'passkey/login/verify',
]) {
  const response = await call('/v1/auth/' + path, 400, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  })
  assert.deepEqual(await response.json(), { error: { code: 'schema', message: 'Expected a JSON object' } })
}
await call('/v1/auth/smoke', 404, { method: 'POST' })

if (target === 'staging') {
  const device_id = 'smoke-' + crypto.randomUUID()
  const signedIn = await call('/v1/auth/smoke', 200, {
    method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id }),
  })
  const { access_token } = await signedIn.json()
  assert(typeof access_token === 'string' && access_token.length > 0, 'Missing smoke access token')
  const headers = { Authorization: 'Bearer ' + access_token, 'X-Peanut-Client': 'cli/' + minimum }
  try {
    const rejected = await call('/v1/sync', 426, { headers: { ...headers, 'X-Peanut-Client': 'cli/0.0.0-0' } })
    assert.deepEqual(await rejected.json(), { code: 'client_too_old', min_client_version: minimum })

    const initial = await (await call('/v1/sync', 200, { headers })).json()
    assert.equal(initial.min_client_version, minimum)
    const account = 'Assets:Smoke' + crypto.randomUUID().replaceAll('-', '')
    const op = { op_id: crypto.randomUUID(), body: { type: 'open', date: new Date().toISOString().slice(0, 10), account } }
    const push = async () => (await call('/v1/sync', 200, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id, base_seq: initial.head, ops: [op] }),
    })).json()
    const pushed = await push()
    assert.equal(pushed.min_client_version, minimum)
    assert.equal(pushed.accepted.length, 1)
    assert.deepEqual(pushed.rejected, [])
    assert.equal(pushed.accepted[0].op_id, op.op_id)
    assert.equal(pushed.accepted[0].seq, initial.head + 1)

    const pulled = await (await call('/v1/sync?since=' + initial.head, 200, { headers })).json()
    assert.equal(pulled.min_client_version, minimum)
    assert.equal(pulled.more, false)
    assert.deepEqual(pulled.ops, [{ op_id: op.op_id, seq: initial.head + 1, body: pushed.accepted[0].annotated_body }])
    assert.deepEqual(await push(), pushed)

    const exported = await call('/v1/export.beancount', 200, { headers })
    assert.match(exported.headers.get('Content-Type') ?? '', /^text\/plain\b/)
    assert((await exported.text()).includes(account), 'Export omitted the smoke op')
  } finally {
    await call('/v1/me', 204, { method: 'DELETE', headers })
  }
  await call('/v1/sync', 401, { headers })
}

console.log(`Edge smoke checks passed (${target})`)
