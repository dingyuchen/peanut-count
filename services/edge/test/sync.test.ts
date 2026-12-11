import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { syncVersion } from '../src/client-version'
import { base, fetcher, login, verifyLink, requestLink, type Login } from './client'
import { syncConformance } from './conformance/sync'

type Account = Login & { email: string }
const account = async (): Promise<Account> => {
  const email = crypto.randomUUID() + '@example.org'
  return { ...await login(email), email }
}
const addDevice = async ({ email }: Account) => (await verifyLink(await requestLink(email))).json<Login>()

syncConformance(base, fetcher, account, addDevice)

describe('minimum client version', () => {
  it.each([
    { header: undefined, status: 200 },
    { header: 'ios/0.1.0', status: 200 },
    { header: 'cli/0.1.0+build.2', status: 200 },
    { header: 'cli/0.10.0-alpha.1', status: 200 },
    { header: 'ios/0.0.99', status: 426 },
    { header: 'ios/0.1.0-rc.1', status: 426 },
    { header: 'cli/0.01.0', status: 200 },
    { header: 'ios/0.1.0-01', status: 200 },
    { header: 'ios/0.0.0, cli/0.1.0', status: 200 },
    { header: 'bad/header', status: 200 },
  ])('returns $status with $header for both sync methods', async ({ header, status }) => {
    const { access_token, device_id } = await login()
    const headers = new Headers({ Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json' })
    if (header !== undefined) headers.set('X-Peanut-Client', header)
    for (const method of ['GET', 'POST']) {
      const body = method === 'POST' ? JSON.stringify({ device_id, base_seq: 0, ops: [] }) : undefined
      const response = await fetcher(base + '/v1/sync', { method, headers, body })
      expect(response.status).toBe(status)
      const result = await response.json()
      if (status === 426) expect(result).toEqual({ code: 'client_too_old', min_client_version: env.MIN_CLIENT_VERSION })
      else expect(result).toMatchObject({ min_client_version: env.MIN_CLIENT_VERSION })
    }
  })

  it('orders numeric, alphanumeric and absent prerelease identifiers', () => {
    const minimum = { ...env, MIN_CLIENT_VERSION: '1.0.0-rc.2' }
    for (const version of ['1.0.0-rc', '1.0.0-rc.1', '1.0.0-rc.2.0', '1.0.0-rc.beta', '1.0.0-rc.10', '1.0.0']) {
      const request = new Request(base, { headers: { 'X-Peanut-Client': 'ios/' + version } })
      expect(syncVersion(request, minimum).tooOld, version).toBe(['1.0.0-rc', '1.0.0-rc.1'].includes(version))
    }
  })
})
