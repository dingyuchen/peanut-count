import * as webauthn from '@simplewebauthn/server'
import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { base, fetcher, login, post, requestLink, type Login } from './client'

afterEach(() => { vi.restoreAllMocks() })
const endpoint = '/v1/auth/passkey/'
async function options(route: string, token?: string) {
  return (await post(endpoint + route + '/options', { device_id: 'phone' }, token))
    .json<{ challenge_id: string; options: { challenge: string } }>()
}
const verify = (route: string, challenge_id: string, id: string, token?: string) =>
  post(endpoint + route + '/verify', { challenge_id, response: { id } }, token)

function attestation(id: string) {
  return vi.spyOn(webauthn, 'verifyRegistrationResponse').mockResolvedValue({ verified: true,
    registrationInfo: { fmt: 'none', aaguid: '', credential: { id, publicKey: new Uint8Array([1, 2]), counter: 1 },
      credentialType: 'public-key', attestationObject: new Uint8Array(), userVerified: true,
      credentialDeviceType: 'singleDevice', credentialBackedUp: false, origin: base } })
}

it('provisions a discoverable passkey, binds verification to the RP and persists its counter', async () => {
  const id = crypto.randomUUID()
  const register = attestation(id)
  const start = await options('register')
  const r = await verify('register', start.challenge_id, id)
  expect(r.status).toBe(200)
  const account = await r.json<Login>()
  const checks = { expectedOrigin: base, expectedRPID: 'ledger.example.com', requireUserVerification: true }
  expect(register).toHaveBeenCalledWith(expect.objectContaining({ ...checks, expectedChallenge: start.options.challenge }))
  expect((await verify('register', start.challenge_id, id)).status).toBe(401)
  const authenticate = vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockResolvedValue({ verified: true,
    authenticationInfo: { credentialID: id, newCounter: 3, userVerified: true, credentialDeviceType: 'singleDevice',
      credentialBackedUp: false, origin: base, rpID: 'ledger.example.com' } })
  const next = await options('login')
  expect(await (await verify('login', next.challenge_id, id)).json()).toMatchObject({ user_id: account.user_id, device_id: 'phone' })
  expect(authenticate).toHaveBeenCalledWith(expect.objectContaining({ ...checks, expectedChallenge: next.options.challenge,
    credential: expect.objectContaining({ publicKey: new Uint8Array([1, 2]), counter: 1 }) }))
  expect(await env.REGISTRY.prepare('SELECT sign_count FROM credentials WHERE credential_id=?').bind(id).first('sign_count')).toBe(3)
  expect((await verify('login', next.challenge_id, id)).status).toBe(401)

  const link = await requestLink('passkey@example.org', account.access_token)
  expect((await post('/v1/auth/magic/verify', { token: link, device_id: 'phone' })).status).toBe(401)
  expect(await (await post('/v1/auth/magic/verify', { token: link, device_id: 'phone' }, account.access_token)).json())
    .toMatchObject({ user_id: account.user_id })
  expect((await login('passkey@example.org')).user_id).toBe(account.user_id)
})

it('expires challenges, consumes failed attempts and requires the enrolling account', async () => {
  const id = crypto.randomUUID()
  const a = await login()
  const b = await login()
  const verifier = attestation(id)
  const expired = await options('register')
  await env.REGISTRY.prepare('UPDATE challenges SET expires_at=0 WHERE id=?').bind(expired.challenge_id).run()
  expect((await verify('register', expired.challenge_id, id)).status).toBe(401)
  const bound = await options('register', a.access_token)
  expect((await verify('register', bound.challenge_id, id, b.access_token)).status).toBe(401)
  expect(verifier).not.toHaveBeenCalled()
  const fail = await options('register')
  verifier.mockResolvedValueOnce({ verified: false })
  expect((await verify('register', fail.challenge_id, id)).status).toBe(401)
  expect((await verify('register', fail.challenge_id, id)).status).toBe(401)
  expect(verifier).toHaveBeenCalledTimes(1)
  const good = await options('register', a.access_token)
  expect(await (await verify('register', good.challenge_id, id, a.access_token)).json()).toMatchObject({ user_id: a.user_id })
  expect(await (await fetcher(base + '/.well-known/apple-app-site-association')).json()).toMatchObject({
    webcredentials: { apps: [env.APPLE_APP_ID] },
  })
})
