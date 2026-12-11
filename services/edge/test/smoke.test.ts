import { env } from 'cloudflare:workers'
import { expect, it, vi } from 'vitest'
import worker from '../src/index'
import * as mail from '../src/mailer'
import { base, type Login } from './client'

const secret = 'synthetic-test-secret'
const request = (path: string, bearer?: string, body = '{') => new Request(base + path, {
  method: 'POST', headers: bearer ? { Authorization: 'Bearer ' + bearer } : {}, body,
})

it.each([
  { environment: env.ENVIRONMENT, configSecret: secret, bearer: secret },
  { environment: env.TEST_PRODUCTION_ENVIRONMENT, configSecret: secret, bearer: secret },
  { environment: 'staging', configSecret: secret, bearer: 'wrong-secret' },
  { environment: 'staging', configSecret: secret, bearer: undefined },
  { environment: 'staging', configSecret: undefined, bearer: secret },
  { environment: 'staging', configSecret: '', bearer: secret },
])('hides the smoke route in $environment without both requirements', async ({ environment, configSecret, bearer }) => {
  const bindings = { ...env, ENVIRONMENT: environment, SMOKE_TEST_SECRET: configSecret }
  const actual = await worker.fetch(request('/v1/auth/smoke', bearer), bindings)
  const unknown = await worker.fetch(request('/v1/auth/unknown', bearer), bindings)
  expect(actual.status).toBe(404)
  expect(actual.status).toBe(unknown.status)
  expect(await actual.text()).toBe(await unknown.text())
})

it('issues sessions for one synthetic staging user and permits normal account deletion', async () => {
  const bindings = { ...env, ENVIRONMENT: 'staging', SMOKE_TEST_SECRET: secret }
  const login = async (device_id: string) => {
    const response = await worker.fetch(request('/v1/auth/smoke', secret, JSON.stringify({ device_id })), bindings)
    expect(response.status).toBe(200)
    return response.json<Login>()
  }
  const first = await login('smoke-test-first')
  const second = await login('smoke-test-second')
  expect(first.user_id).toBe(second.user_id)
  expect(second.device_id).toBe('smoke-test-second')

  const headers = { Authorization: 'Bearer ' + first.access_token }
  expect((await worker.fetch(new Request(base + '/v1/sync', { headers }), bindings)).status).toBe(200)
  expect((await worker.fetch(new Request(base + '/v1/me', { method: 'DELETE', headers }), bindings)).status).toBe(204)
  expect((await worker.fetch(new Request(base + '/v1/sync', { headers }), bindings)).status).toBe(401)
})

it('sends staging magic links only to configured team addresses', async () => {
  const bindings = { ...env, ENVIRONMENT: 'staging', STAGING_MAIL_RECIPIENTS: ' Team@example.test ' }
  const send = vi.fn(async () => {})
  const mailer = vi.spyOn(mail, 'mailer').mockReturnValue({ send })
  try {
    for (const email of ['other@example.test', 'team@example.test']) {
      const body = JSON.stringify({ email, code_challenge: 'a'.repeat(43) })
      const response = await worker.fetch(request('/v1/auth/magic/request', undefined, body), bindings)
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ sent: true })
    }
    expect(send).toHaveBeenCalledExactlyOnceWith('team@example.test', expect.any(String))
  } finally {
    mailer.mockRestore()
  }
})
