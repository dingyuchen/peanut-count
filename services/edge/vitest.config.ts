import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: { bindings: {
      JWT_SECRET: 'local-test-fixture-secret-with-at-least-32-bytes',
      RAW_EMAIL_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY',
      TEST_MIGRATIONS: await readD1Migrations('./migrations'),
    } },
  })],
  test: { setupFiles: ['./test/setup.ts'] },
})
