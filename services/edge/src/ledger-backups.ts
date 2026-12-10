import { beancountContentType, utcDay } from './beancount-export'
import type { ExportResult } from './ledger-do'

export const dailySnapshots = 30
type BackupBucket = Pick<R2Bucket, 'delete' | 'list' | 'put'>

async function pruneDaily(bucket: BackupBucket, prefix: string, oldest: string, keepNewest = false) {
  let cursor: string | undefined
  let newest = ''
  const stale: string[] = []
  do {
    const page = await bucket.list({ prefix, cursor })
    for (const { key } of page.objects) {
      if (key > newest) newest = key
      if (key.slice(prefix.length, prefix.length + 10) < oldest) stale.push(key)
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  const expired = keepNewest ? stale.filter(key => key !== newest) : stale
  for (let i = 0; i < expired.length; i += 1000) await bucket.delete(expired.slice(i, i + 1000))
}

export async function writeLedgerBackup(bucket: BackupBucket, owner: string, day: string, head: string,
  log: string, exported: ExportResult) {
  const prefix = `users/${owner}/`
  const snapshots = ['latest', 'daily/' + day].map(stem => ({
    log: prefix + stem + '.ndjson.gz',
    text: prefix + 'exports/' + stem + '.beancount',
    legacy: prefix + stem + '.beancount',
  }))
  const archive = await new Response(new Blob([log + '\n']).stream()
    .pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
  const customMetadata = { head }
  const ndjson = { httpMetadata: { contentType: 'application/x-ndjson' }, customMetadata }
  if ('error' in exported) {
    await bucket.delete(snapshots.flatMap(({ text, legacy }) => [text, legacy]))
    for (const snapshot of snapshots) await bucket.put(snapshot.log, archive, ndjson)
    console.error('Ledger backup skipped the Beancount export', exported.error.code)
  } else {
    const text = { httpMetadata: { contentType: beancountContentType }, customMetadata }
    const awaitingText = new Set<typeof snapshots[number]>()
    try {
      for (const snapshot of snapshots) {
        await bucket.put(snapshot.log, archive, ndjson)
        awaitingText.add(snapshot)
      }
      await bucket.delete(snapshots.map(snapshot => snapshot.legacy))
      for (const snapshot of snapshots) {
        await bucket.put(snapshot.text, exported.beancount, text)
        awaitingText.delete(snapshot)
      }
    } catch (error) {
      // Clear stale text only where the op log advanced without a matching replacement.
      if (awaitingText.size) await bucket.delete(Array.from(awaitingText).flatMap(({ text, legacy }) => [text, legacy]))
      throw error
    }
  }
  const oldest = utcDay(Date.parse(day) - (dailySnapshots - 1) * 86_400_000)
  await pruneDaily(bucket, prefix + 'daily/', oldest)
  await pruneDaily(bucket, prefix + 'exports/daily/', oldest, true)
  return 'beancount' in exported
}
