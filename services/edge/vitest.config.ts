import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'
import { unstable_readConfig } from 'wrangler'

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: { bindings: {
      JWT_SECRET: 'local-test-fixture-secret-with-at-least-32-bytes',
      RAW_EMAIL_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY',
      TEST_PRODUCTION_ENVIRONMENT: unstable_readConfig({ config: './wrangler.jsonc', env: 'production' }).vars.ENVIRONMENT,
      TEST_MIGRATIONS: await readD1Migrations('./migrations'),
    } },
  })],
  test: { setupFiles: ['./test/setup.ts'] },
})
