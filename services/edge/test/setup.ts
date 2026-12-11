import { applyD1Migrations, type D1Migration } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeAll } from 'vitest'
import type { Bindings } from '../src/env'

declare global { namespace Cloudflare { interface Env extends Bindings { TEST_MIGRATIONS: D1Migration[]; TEST_PRODUCTION_ENVIRONMENT: string } } }
beforeAll(() => applyD1Migrations(env.REGISTRY, env.TEST_MIGRATIONS))
