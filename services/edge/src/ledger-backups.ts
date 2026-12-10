import { beancountContentType, utcDay } from './beancount-export'
import type { ExportResult } from './ledger-do'

export const dailySnapshots = 30

async function pruneDaily(bucket: R2Bucket, prefix: string, oldest: string) {
  let cursor: string | undefined
  const stale: string[] = []
  do {
    const page = await bucket.list({ prefix, cursor })
    for (const { key } of page.objects) {
      if (key.slice(prefix.length, prefix.length + 10) < oldest) stale.push(key)
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  for (let i = 0; i < stale.length; i += 1000) await bucket.delete(stale.slice(i, i + 1000))
}

export async function writeLedgerBackup(bucket: R2Bucket, owner: string, day: string, head: string,
  log: string, exported: ExportResult) {
  const prefix = `users/${owner}/`
  const latest = prefix + 'latest'
  const daily = prefix + 'daily/' + day
  const latestExport = prefix + 'exports/latest.beancount'
  const dailyExport = prefix + 'exports/daily/' + day + '.beancount'
  const archive = await new Response(new Blob([log + '\n']).stream()
    .pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
  const customMetadata = { head }
  const ndjson = { httpMetadata: { contentType: 'application/x-ndjson' }, customMetadata }
  // Clear previous text first, including the pre-M7 keys. An interrupted write can
  // leave text missing, but it cannot leave stale text beside a newer op log.
  await bucket.delete([latestExport, dailyExport, latest + '.beancount', daily + '.beancount'])
  await bucket.put(latest + '.ndjson.gz', archive, ndjson)
  await bucket.put(daily + '.ndjson.gz', archive, ndjson)
  if ('beancount' in exported) {
    const text = { httpMetadata: { contentType: beancountContentType }, customMetadata }
    await bucket.put(latestExport, exported.beancount, text)
    await bucket.put(dailyExport, exported.beancount, text)
  } else {
    console.error('Ledger backup skipped the Beancount export', exported.error.code)
  }
  const oldest = utcDay(Date.parse(day) - (dailySnapshots - 1) * 86_400_000)
  await pruneDaily(bucket, prefix + 'daily/', oldest)
  await pruneDaily(bucket, prefix + 'exports/daily/', oldest)
  return 'beancount' in exported
}
