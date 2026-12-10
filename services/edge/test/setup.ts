import { applyD1Migrations, type D1Migration } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeAll, vi } from 'vitest'
import type { Bindings } from '../src/env'

declare global { namespace Cloudflare { interface Env extends Bindings { TEST_MIGRATIONS: D1Migration[] } } }
vi.mock('../src/core-wasm', async () => {
  const { FakeCore } = await import('./fake-core')
  return { ledgerCore: () => new FakeCore() }
})
beforeAll(() => applyD1Migrations(env.REGISTRY, env.TEST_MIGRATIONS))
