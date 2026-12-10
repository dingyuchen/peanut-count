import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFile, readdir, rm, mkdtemp, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

function seedLegacyDb(path, ops) {
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      CREATE TABLE entries (
        local_seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        request_body TEXT, remote_seq INTEGER UNIQUE, discarded INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE sync_peer (singleton INTEGER PRIMARY KEY, id TEXT NOT NULL) STRICT;
      INSERT INTO sync_peer VALUES(1, 'legacy-peer');
      PRAGMA user_version = 1;
    `)
    const insert = db.prepare('INSERT INTO entries(id, body, remote_seq) VALUES(?, ?, ?)')
    for (const { id, body, seq = null } of ops) insert.run(id, JSON.stringify(body), seq)
  } finally {
    db.close()
  }
}

function proxyEdge(upstreamUrl) {
  const pushes = []
  let loseResponseFor
  const server = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const url = new URL(request.url, upstreamUrl)
      if (request.method === 'POST' && url.pathname === '/v1/sync') {
        pushes.push({ count: JSON.parse(body).ops.length, bytes: body.length })
      }

      const upstream = await fetch(url, {
        method: request.method,
        headers: {
          ...(request.headers.authorization && { Authorization: request.headers.authorization }),
          ...(request.headers['content-type'] && { 'Content-Type': request.headers['content-type'] }),
        },
        body: body.length ? body : undefined,
      })
      const bytes = Buffer.from(await upstream.arrayBuffer())
      if (request.method === 'POST' && url.pathname === loseResponseFor && upstream.ok) {
        loseResponseFor = undefined
        response.writeHead(503).end('simulated upstream response loss')
        return
      }
      response.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') ?? 'text/plain',
      }).end(bytes)
    } catch (error) {
      response.writeHead(500).end(String(error))
    }
  })
  return {
    server,
    pushes,
    loseNextResponse(path) { loseResponseFor = path },
  }
}

test('CLI syncs, downloads exports, migrates history and recovers from edge failures', {
  skip: !enabled,
  timeout: 240_000,
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'peanut-edge-cli-'))
  let worker
  let proxy
  t.after(async () => {
    try {
      if (proxy?.server.listening) {
        const closed = new Promise(resolve => proxy.server.close(resolve))
        proxy.server.closeAllConnections()
        await closed
      }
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
  proxy = proxyEdge('http://127.0.0.1:' + worker.port)
  proxy.server.listen(0, '127.0.0.1')
  await once(proxy.server, 'listening')
  const url = 'http://127.0.0.1:' + proxy.server.address().port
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
      return result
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
  assert.doesNotMatch((await run(second, ['export', '--remote'])).stdout, /open Expenses:Coffee/)
  proxy.loseNextResponse('/v1/auth/refresh')
  const lostRefresh = await run(first, ['sync'], { code: 1 })
  assert.match(lostRefresh.stderr, /503/)
  assert.deepEqual(JSON.parse(await readFile(firstPath, 'utf8')), before)
  // The edge already rotated this token. Retrying within the grace window succeeds.
  await run(first, ['sync'])
  assert.deepEqual(await status(first), { remote_sequence: 3, pending: [] })
  const rotated = JSON.parse(await readFile(firstPath, 'utf8'))
  assert.notEqual(rotated.session.refresh_token, before.session.refresh_token)
  assert.equal((await stat(firstPath)).mode & 0o777, 0o600)

  const secondPath = second + '.sync.json'
  const secondStatus = await status(second)
  const secondCredentials = JSON.parse(await readFile(secondPath, 'utf8'))
  secondCredentials.session.access_token = expiredAccessToken(secondCredentials.session.access_token)
  await writeFile(secondPath, JSON.stringify(secondCredentials))
  const downloaded = await run(second, ['export', '--remote'])
  assert.match(downloaded.stdout, /open Expenses:Coffee/)
  assert.deepEqual(await status(second), secondStatus)
  const secondRotated = JSON.parse(await readFile(secondPath, 'utf8'))
  assert.notEqual(secondRotated.session.refresh_token, secondCredentials.session.refresh_token)

  const expired = {
    ...rotated,
    session: {
      ...rotated.session,
      access_token: expiredAccessToken(rotated.session.access_token),
      refresh_token: 'invalid-refresh-token',
    },
  }
  await writeFile(firstPath, JSON.stringify(expired))
  const failedRefresh = await run(first, ['sync'], { code: 1 })
  assert.match(failedRefresh.stderr, /run peanut-count login again/)
  assert.deepEqual(JSON.parse(await readFile(firstPath, 'utf8')), expired)

  await writeFile(firstPath, '{')
  await run(first, ['sync'], { code: 1 })
  const recovered = await login(first)
  assert.match(recovered.stderr, /Could not load saved edge credentials/)
  assert.equal((await stat(firstPath)).mode & 0o777, 0o600)

  await run(second, ['sync'], { token: secondRotated.session.access_token })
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
  assert.match((await run(second, ['export', '--remote'])).stdout, /open Expenses:Duplicate/)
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

  // Migrate both confirmed history and an outbox. Drop the response to the
  // first full batch after the edge has applied it, so the CLI retries its prefix.
  const legacy = join(temp, 'legacy.db')
  const duplicateDefault = randomUUID()
  const oldOpen = { ...open, account: 'Expenses:Legacy' }
  const oldTransaction = {
    ...draft,
    flag: '*',
    narration: 'Legacy transaction',
    postings: [draft.postings[0], { ...draft.postings[1], account: oldOpen.account }],
  }
  const pageOps = Array.from({ length: 101 }, (_, index) => ({
    id: randomUUID(),
    body: { ...open, account: 'Expenses:Page' + index },
  }))
  seedLegacyDb(legacy, [
    { id: duplicateDefault, body: { ...open, account: 'Assets:Cash' }, seq: 1 },
    { id: randomUUID(), body: oldOpen, seq: 2 },
    { id: randomUUID(), body: oldTransaction },
    ...pageOps,
  ])
  await login(legacy)
  assert.equal((await status(legacy)).pending.length, 104)
  const { remote_sequence: beforeMigration } = await status(second)
  proxy.pushes.length = 0
  proxy.loseNextResponse('/v1/sync')
  const migration = await run(legacy, ['sync'], { code: 1 })
  assert.match(migration.stderr, new RegExp(duplicateDefault + ': invariant:'))
  assert.deepEqual(proxy.pushes.map(push => push.count), [100, 50, 50, 4])
  const migrated = await status(legacy)
  assert.equal(migrated.remote_sequence, beforeMigration + 103)
  assert.deepEqual(migrated.pending.map(op => [op.id, op.code]), [[duplicateDefault, 'invariant']])
  await run(legacy, ['export'], { code: 1 })
  await run(legacy, ['discard-pending', duplicateDefault])
  await run(legacy, ['sync'])
  await run(second, ['sync'])
  assert.deepEqual(await status(second), { remote_sequence: migrated.remote_sequence, pending: [] })
  const secondExport = (await run(second, ['export'])).stdout
  assert.match(secondExport, /Legacy transaction/)
  assert.match(secondExport, /open Expenses:Page100/)
  assert.equal((await run(legacy, ['export'])).stdout, secondExport)

  // Three valid ops fit within the count limit but exceed the byte limit together.
  const largeMeta = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [
    'bulk' + index, 'x'.repeat(4096),
  ]))
  for (let index = 0; index < 3; index++) {
    await run(legacy, ['add'], {
      input: { ...oldTransaction, narration: 'Large ' + index, meta: largeMeta },
    })
  }
  proxy.pushes.length = 0
  await run(legacy, ['sync'])
  assert.deepEqual(proxy.pushes.map(push => push.count), [2, 1])
  assert.ok(proxy.pushes[0].bytes + proxy.pushes[1].bytes > 2 * 1024 * 1024)
  assert.ok(proxy.pushes.every(push => push.bytes <= 2 * 1024 * 1024))
  assert.deepEqual(await status(legacy), { remote_sequence: migrated.remote_sequence + 3, pending: [] })

  // The edge matcher (M5 review finding 1). A card alert is simulated as an email-sourced draft. A confirmed CLI
  // entry that two alerts could match comes back as a hinted draft: an annotation, not an ID collision.
  const alert = (link, date) => ({
    type: 'transaction', date, flag: '!', payee: 'SQ *BLUE BOTTLE', narration: 'Card purchase', links: [link],
    meta: { source: 'email', kind: 'purchase', bank_merchant: 'SQ *BLUE BOTTLE' },
    postings: [
      { account: 'Assets:Cash', units: { number: '-4.50', currency: 'USD' } },
      { account: 'Expenses:Coffee', units: { number: '4.50', currency: 'USD' } },
    ],
  })
  const coffee = date => ({
    type: 'transaction', date, flag: '*', payee: 'Blue Bottle', narration: 'Coffee',
    postings: [
      { account: 'Expenses:Coffee', units: { number: '4.50', currency: 'USD' } },
      { account: 'Assets:Cash', units: { number: '-4.50', currency: 'USD' } },
    ],
  })
  for (const link of ['email-cli-a', 'email-cli-b']) await run(first, ['add'], { input: alert(link, '2026-02-03') })
  await run(first, ['sync'])
  await run(second, ['add'], { input: coffee('2026-02-03') })
  await run(second, ['sync'])
  assert.deepEqual((await status(second)).pending, [])
  const hinted = (await run(second, ['export'])).stdout
  assert.match(hinted, /2026-02-03 ! "Blue Bottle" "Coffee"\n {2}possible_duplicate_of: "[\w-]+,[\w-]+"\n/)
  await run(second, ['sync'])
  assert.deepEqual((await status(second)).pending, [])

  // A single match merges automatically: the CLI accepts its push and pulls the system merge op.
  await run(first, ['sync'])
  await run(first, ['add'], { input: alert('email-cli-c', '2026-02-10') })
  await run(first, ['sync'])
  await run(second, ['add'], { input: coffee('2026-02-10') })
  await run(second, ['sync'])
  assert.deepEqual((await status(second)).pending, [])
  await run(first, ['sync'])
  const merged = (await run(first, ['export'])).stdout
  assert.equal(merged.match(/^2026-02-10 /gm)?.length, 1, merged)
  assert.match(merged, /2026-02-10 \* "Blue Bottle" "Coffee" \^email-cli-c\n(?: {2}.*\n)* {2}auto_merged: "true"\n/)
  assert.equal((await run(second, ['export'])).stdout, merged)
})
