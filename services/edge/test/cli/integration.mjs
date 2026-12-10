import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { readFile, readdir, rm, mkdtemp, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const edge = join(root, 'services/edge')
const require = createRequire(import.meta.url)
const wranglerDir = dirname(require.resolve('wrangler/package.json'))
const secret = 'local-cli-integration-fixture-secret-over-32-bytes'
const enabled = process.env.PEANUT_TEST_EDGE_CLI === '1'

function command(executable, args, options) {
  const child = spawn(executable, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.on('error', () => {}) // A failed CLI run may exit before reading stdin.
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout, stderr }))
  })
  return { child, done, stderr: () => stderr }
}

async function magicLink(domain, usedLinks) {
  const dir = join(edge, '.wrangler/tmp/email')
  for (let attempt = 0; attempt < 100; attempt++) {
    const files = await readdir(dir, { recursive: true, withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const file of files.filter(file => file.isFile() && file.name.endsWith('.txt'))) {
      const message = await readFile(join(file.parentPath, file.name), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      const link = message.match(/https?:\/\/[^\s]+\/v1\/auth\/magic\/verify#token=[\w-]+/)
      if (link && new URL(link[0]).hostname === domain && !usedLinks.has(link[0])) {
        usedLinks.add(link[0])
        return link[0]
      }
    }
    await delay(100)
  }
  throw new Error('Wrangler did not capture the sign-in email')
}

function expiredAccessToken(token) {
  const [header, payload] = token.split('.')
  const claims = JSON.parse(Buffer.from(payload, 'base64url'))
  claims.exp = 0
  const unsigned = header + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url')
  return unsigned + '.' + createHmac('sha256', secret).update(unsigned).digest('base64url')
}

test('CLI syncs two devices, refreshes credentials and retains rejected ops', {
  skip: !enabled,
  timeout: 240_000,
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'peanut-edge-cli-'))
  let worker
  t.after(async () => {
    try {
      await worker?.stop()
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })
  execFileSync('cargo', ['build', '--locked', '-p', 'peanut-count'], { cwd: root, stdio: 'inherit' })
  const metadata = JSON.parse(execFileSync('cargo', [
    'metadata', '--locked', '--no-deps', '--format-version', '1',
  ], { cwd: root, encoding: 'utf8' }))
  const binary = join(metadata.target_directory, 'debug/peanut-count')
  const persistTo = join(temp, 'worker')
  const config = join(edge, 'wrangler.jsonc')
  execFileSync(process.execPath, [
    join(wranglerDir, 'bin/wrangler.js'), 'd1', 'migrations', 'apply', 'REGISTRY',
    '--config', config, '--local', '--persist-to', persistTo,
  ], { cwd: edge, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } })

  process.env.WRANGLER_SEND_METRICS = 'false'
  const { unstable_dev } = await import('wrangler')
  const domain = randomUUID() + '.example.org'
  worker = await unstable_dev(join(edge, 'src/index.ts'), {
    config, local: true, port: 0, persist: true, persistTo,
    vars: { JWT_SECRET: secret, APP_DOMAIN: domain },
    experimental: { disableDevRegistry: true, disableExperimentalWarning: true, forceLocal: true },
  })
  const url = 'http://127.0.0.1:' + worker.port
  const first = join(temp, 'first.db')
  const second = join(temp, 'second.db')
  const email = randomUUID() + '@example.org'
  const usedLinks = new Set()

  function cli(db, args, token = '') {
    const env = { ...process.env, PEANUT_SYNC_URL: url }
    delete env.PEANUT_SYNC_TOKEN
    if (token) env.PEANUT_SYNC_TOKEN = token
    return command(binary, ['--db', db, ...args], { cwd: root, env })
  }

  async function run(db, args, { input, code = 0, token } = {}) {
    const { child, done } = cli(db, args, token)
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input))
    const result = await done
    assert.equal(result.code, code, result.stderr)
    return result
  }

  async function login(db) {
    const running = cli(db, ['login', '--email', email])
    try {
      for (let attempt = 0; !running.stderr().includes('Paste the sign-in link'); attempt++) {
        assert.equal(running.child.exitCode, null, running.stderr())
        assert.ok(attempt < 100, 'CLI did not prompt for a magic link')
        await delay(100)
      }
      running.child.stdin.end(await magicLink(domain, usedLinks) + '\n')
      const result = await running.done
      assert.equal(result.code, 0, result.stderr)
    } finally {
      running.child.kill()
    }
  }

  const status = async db => JSON.parse((await run(db, ['status'])).stdout)
  await run(first, ['init'])
  await run(second, ['init'])
  await login(first)
  await login(second)
  const firstPath = first + '.sync.json'
  assert.equal((await stat(firstPath)).mode & 0o777, 0o600)
  const before = JSON.parse(await readFile(firstPath, 'utf8'))
  const secondSession = JSON.parse(await readFile(second + '.sync.json', 'utf8')).session
  assert.notEqual(before.session.device_id, secondSession.device_id)
  assert.equal(before.session.user_id, secondSession.user_id)
  before.session.access_token = expiredAccessToken(before.session.access_token)
  await writeFile(firstPath, JSON.stringify(before))

  const open = { type: 'open', date: '2026-01-01', account: 'Expenses:Coffee' }
  const id = (await run(first, ['add'], { input: open })).stdout.trim()
  assert.equal(id[14], '7')
  assert.deepEqual((await status(first)).pending.map(op => op.state), ['pending'])
  await run(first, ['sync'])
  assert.deepEqual(await status(first), { remote_sequence: 3, pending: [] })
  const rotated = JSON.parse(await readFile(firstPath, 'utf8'))
  assert.notEqual(rotated.session.refresh_token, before.session.refresh_token)
  assert.equal((await stat(firstPath)).mode & 0o777, 0o600)

  await run(second, ['sync'], { token: secondSession.access_token })
  assert.match((await run(second, ['export'])).stdout, /open Expenses:Coffee/)
  await run(first, ['sync'])
  await run(second, ['sync'])
  assert.deepEqual(await status(second), { remote_sequence: 3, pending: [] })

  const duplicate = { ...open, account: 'Expenses:Duplicate' }
  await run(first, ['add'], { input: duplicate })
  const conflictId = (await run(second, ['add'], { input: duplicate })).stdout.trim()
  await run(first, ['sync'])
  const failure = await run(second, ['sync'], { code: 1 })
  assert.match(failure.stderr, new RegExp(conflictId + ': invariant:'))
  const conflicted = await status(second)
  assert.equal(conflicted.remote_sequence, 4)
  assert.deepEqual(conflicted.pending.map(op => [op.id, op.state, op.code, op.entry]), [
    [conflictId, 'conflict', 'invariant', { ...duplicate, currencies: [], booking: 'STRICT' }],
  ])
  await run(second, ['sync'], { code: 1 })
  assert.deepEqual(await status(second), conflicted)
  await run(second, ['discard-pending', conflictId])
  await run(second, ['sync'])
  assert.deepEqual(await status(second), { remote_sequence: 4, pending: [] })

  const draft = {
    type: 'transaction', date: '2026-01-02', flag: '!', narration: 'Coffee',
    postings: [
      { account: 'Assets:Cash', units: { number: '-5', currency: 'USD' } },
      { account: 'Expenses:Coffee', units: { number: '5', currency: 'USD' } },
    ],
  }
  const draftId = (await run(first, ['add'], { input: draft })).stdout.trim()
  await run(first, ['sync'])
  await run(second, ['sync'])
  await run(second, ['amend', draftId], { input: { ...draft, narration: 'Edited coffee' } })
  await run(second, ['sync'])
  await run(first, ['sync'])
  assert.match((await run(first, ['export'])).stdout, /Edited coffee/)
  await run(first, ['void', draftId])
  await run(first, ['sync'])
  await run(second, ['sync'])
  assert.doesNotMatch((await run(second, ['export'])).stdout, /Edited coffee/)

  // Drive the actual CLI past its 100-op pull page size.
  const { remote_sequence: base_seq } = await status(second)
  const response = await fetch(url + '/v1/sync', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + secondSession.access_token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      device_id: secondSession.device_id,
      base_seq,
      ops: Array.from({ length: 101 }, (_, index) => ({
        op_id: randomUUID(),
        body: { ...open, account: 'Expenses:Page' + index },
      })),
    }),
  })
  assert.equal(response.status, 200)
  const page = await response.json()
  assert.deepEqual(page.rejected, [])
  assert.equal(page.head, base_seq + 101)
  await run(first, ['sync'])
  assert.deepEqual(await status(first), { remote_sequence: page.head, pending: [] })
  assert.match((await run(first, ['export'])).stdout, /open Expenses:Page100/)
})
