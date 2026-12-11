import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON } from '@simplewebauthn/server'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Bindings } from './env'
import { deviceId, field, HttpError, invalid, json, object, readBody, unauthorized } from './http'
import { mailer } from './mailer'
import { Registry } from './registry'
import { randomToken, sign, verify } from './tokens'

export async function authenticate(request: Request, env: Bindings, registry: Registry, deleting = false) {
  const match = /^Bearer ([^ ]+)$/i.exec(request.headers.get('Authorization') ?? '')
  if (!match) unauthorized()
  const identity = await verify(env.JWT_SECRET, match[1])
  await registry.authorize(identity, deleting)
  return identity
}

const smokePath = '/v1/auth/smoke'
const smokeUser = '00000000-0000-4000-8000-000000000001'
const digest = (value: string) => createHash('sha256').update(value).digest()
const authPaths = new Set([
  '/v1/auth/magic/request',
  '/v1/auth/magic/verify',
  '/v1/auth/refresh',
  '/v1/auth/passkey/register/options',
  '/v1/auth/passkey/register/verify',
  '/v1/auth/passkey/login/options',
  '/v1/auth/passkey/login/verify',
])
const unknownAuth = () => new HttpError(404, 'not_found', 'Unknown auth route')

export async function auth(request: Request, env: Bindings, registry: Registry, path: string) {
  if (path === smokePath) {
    const bearer = /^Bearer ([^ ]+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1]
    if (env.ENVIRONMENT !== 'staging' || !env.SMOKE_TEST_SECRET || !bearer ||
      !timingSafeEqual(digest(bearer), digest(env.SMOKE_TEST_SECRET))) throw unknownAuth()
  } else if (!authPaths.has(path)) {
    throw unknownAuth()
  }
  const body = await readBody(request)
  const origin = 'https://' + env.APP_DOMAIN
  const caller = async () => request.headers.has('Authorization') ? (await authenticate(request, env, registry)).sub : null
  async function sessionResponse(user: string, device: string, extra: Record<string, string> = {}) {
    if (!await registry.activeUser(user)) unauthorized()
    await env.LEDGER.getByName(user).init()
    const token = randomToken()
    const session = await registry.createSession(user, device, token)
    return tokens(session, token, extra)
  }
  async function tokens(session: { id: string; user_id: string; device_id: string }, token: string, extra: Record<string, string> = {}) {
    return json({ access_token: await sign(env.JWT_SECRET, { sub: session.user_id, device_id: session.device_id, sid: session.id }),
      refresh_token: token, expires_in: 900, device_id: session.device_id, user_id: session.user_id, ...extra })
  }
  switch (path) {
    case smokePath: {
      const device = deviceId(body)
      await registry.ensureSmokeUser(smokeUser)
      return sessionResponse(smokeUser, device)
    }
    case '/v1/auth/magic/request': {
      const email = field(body, 'email', 254).trim().toLowerCase()
      if (!/^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/.test(email)) invalid('Invalid email')
      // PKCE-style binding: the requester keeps a random verifier and sends base64url(SHA-256(verifier)).
      // Without the verifier a forwarded link cannot sign anyone in (login CSRF).
      const challenge = field(body, 'code_challenge', 43)
      if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) invalid('Invalid code_challenge')
      const user = await caller()
      await registry.limit(email, request.headers.get('CF-Connecting-IP') ?? 'local')
      if (env.ENVIRONMENT === 'staging' &&
        !env.STAGING_MAIL_RECIPIENTS?.split(',').some(recipient => recipient.trim().toLowerCase() === email))
        return json({ sent: true }, 202)
      const token = randomToken()
      await registry.saveLink(token, email, user, challenge)
      await mailer(env).send(email, origin + '/v1/auth/magic/verify#token=' + token)
      return json({ sent: true }, 202)
    }
    case '/v1/auth/magic/verify': {
      const device = deviceId(body)
      const verifier = field(body, 'verifier', 128)
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) invalid('Invalid verifier')
      const link = await registry.consumeLink(field(body, 'token'), verifier, await caller())
      // The email lets the client show which account it signed in to.
      return sessionResponse(await registry.verifiedEmailUser(link.email, link.user_id), device, { email: link.email })
    }
    case '/v1/auth/refresh': {
      const token = randomToken()
      return tokens(await registry.rotateSession(field(body, 'refresh_token'), token), token)
    }
    case '/v1/auth/passkey/register/options': {
      const device = deviceId(body)
      const existing = await caller()
      const user = existing ?? crypto.randomUUID()
      const options = await generateRegistrationOptions({ rpName: 'peanut-count', rpID: env.APP_DOMAIN,
        userID: new TextEncoder().encode(user), userName: user,
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' } })
      const id = await registry.saveChallenge(existing ? 'enroll' : 'signup', options.challenge, user, device)
      return json({ challenge_id: id, options })
    }
    case '/v1/auth/passkey/register/verify': {
      const existing = await caller()
      const c = await registry.consumeChallenge(field(body, 'challenge_id'), existing ? 'enroll' : 'signup')
      if (!c.user_id || (existing && existing !== c.user_id)) unauthorized()
      if (!object(body.response)) invalid('Expected a registration response')
      const verified = await verifyRegistrationResponse({ response: body.response as unknown as RegistrationResponseJSON,
        expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: env.APP_DOMAIN, requireUserVerification: true })
        .catch(() => unauthorized())
      if (!verified.verified) unauthorized()
      await registry.saveCredential(c.user_id, !existing, verified.registrationInfo.credential)
      return sessionResponse(c.user_id, c.device_id)
    }
    case '/v1/auth/passkey/login/options': {
      const device = deviceId(body)
      const options = await generateAuthenticationOptions({ rpID: env.APP_DOMAIN, userVerification: 'required' })
      return json({ challenge_id: await registry.saveChallenge('login', options.challenge, null, device), options })
    }
    case '/v1/auth/passkey/login/verify': {
      const c = await registry.consumeChallenge(field(body, 'challenge_id'), 'login')
      if (!object(body.response)) invalid('Expected an authentication response')
      const { user, credential } = await registry.getCredential(field(body.response, 'id', 2048))
      const result = await verifyAuthenticationResponse({ response: body.response as unknown as AuthenticationResponseJSON,
        credential, expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: env.APP_DOMAIN,
        requireUserVerification: true }).catch(() => unauthorized())
      if (!result.verified) unauthorized()
      await registry.updateCounter(credential.id, credential.counter, result.authenticationInfo.newCounter)
      return sessionResponse(user, c.device_id)
    }
    default: throw unknownAuth()
  }
}
