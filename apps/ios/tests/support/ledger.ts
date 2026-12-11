// A fresh op log on its own database file, migrated like the app's ledger.
import fs from 'node:fs';
import path from 'node:path';
import { defaultDatabaseDirectory, openDatabaseAsync } from 'expo-sqlite';
import migrations from '../../drizzle/migrations';
import { LedgerClient } from '../../src/db/client.ts';
import { OpLog } from '../../src/db/oplog.ts';
import { SyncEngine, type EngineOptions } from '../../src/sync/engine.ts';

let files = 0;

export async function openLog(): Promise<{ log: OpLog; client: LedgerClient; close(): Promise<void> }> {
  const name = `oplog-${process.pid}-${++files}.sqlite3`;
  const client = new LedgerClient(await openDatabaseAsync(name));
  await client.migrate(migrations);
  const log = new OpLog((work) => work(client));
  return {
    log, client,
    close: async () => {
      await client.close();
      fs.rmSync(path.join(defaultDatabaseDirectory, name), { force: true });
    },
  };
}

export async function device(options: EngineOptions = {}) {
  const opened = await openLog();
  const engine = new SyncEngine(opened.log, { debounceMs: 60_000, ...options });
  return { ...opened, engine };
}
