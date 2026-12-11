import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export interface StatementRow {
  date: string;
  description: string;
  amount: string;
  account: string;
}

export interface Statement {
  id: string;
  source: string;
  currency: string;
  rows: StatementRow[];
}

// Upload state of an imported statement in a sync scope.
export const SENT = 0;
export const PENDING = 1;
// The server holds a different version of the same PDF; both are kept until resolved.
export const CONFLICT = 2;
export type SyncState = typeof SENT | typeof PENDING | typeof CONFLICT;

// Column order matches the tables created before Drizzle, so existing ledgers keep working.
export const statements = sqliteTable('statements', {
  scope: text().notNull(),
  id: text().notNull(),
  body: text({ mode: 'json' }).$type<Statement>().notNull(),
  pending: integer().$type<SyncState>().notNull(),
}, (table) => [primaryKey({ columns: [table.scope, table.id] })]);

export const preferences = sqliteTable('preferences', {
  key: text().primaryKey(),
  value: text().notNull(),
});

export const cursors = sqliteTable('cursors', {
  scope: text().primaryKey(),
  after: integer().notNull(),
});

// The op log (PLAN §8). `seq` is the server's sequence number, set once the server has
// committed the op. Pending ops form the outbox, pushed in `position` order. A conflict
// is an op the server rejected or that no longer passes the checks after a pull; it
// stays here, with the reason, until the user resolves it in the review inbox.
export type OpState = 'pending' | 'synced' | 'conflict';

export const ops = sqliteTable('ops', {
  opId: text('op_id').primaryKey(),
  seq: integer(),
  body: text({ mode: 'json' }).$type<unknown>().notNull(),
  state: text().$type<OpState>().notNull(),
  position: integer().notNull(),
  code: text(),
  reason: text(),
  createdAt: text('created_at').notNull(),
}, (table) => [
  uniqueIndex('ops_seq').on(table.seq),
  index('ops_state').on(table.state, table.position),
]);

// The local materialized view of synced ops and valid pending ops, with the columns of
// the server's tables (PLAN §4.3) plus `entry` (the entry JSON) and `pending` (an
// unsynced op last changed the row).
export const directives = sqliteTable('directives', {
  id: text().primaryKey(),
  type: text().notNull(),
  date: text().notNull(),
  flag: text(),
  payee: text(),
  narration: text(),
  meta: text(),
  links: text(),
  tags: text(),
  status: text().notNull().default('active'),
  entry: text().notNull(),
  pending: integer().notNull().default(0),
}, (table) => [index('directives_date').on(table.type, table.status, table.date)]);

export const postings = sqliteTable('postings', {
  directiveId: text('directive_id').notNull(),
  idx: integer().notNull(),
  account: text().notNull(),
  unitsNum: text('units_num').notNull(),
  unitsCcy: text('units_ccy').notNull(),
  costNum: text('cost_num'),
  costCcy: text('cost_ccy'),
  priceNum: text('price_num'),
  priceCcy: text('price_ccy'),
}, (table) => [
  primaryKey({ columns: [table.directiveId, table.idx] }),
  index('postings_account').on(table.account),
]);

// What the user filled in for an unparsed email (C4 resolve, without the op id).
export interface ResolutionFields {
  date?: string;
  amount?: string;
  currency?: string;
  merchant?: string;
  account?: string;
  category?: string;
}

// Filled-in emails to resolve on the server once their entry is synced, one per email.
// Each is written in the same transaction as its entry's op, follows the entry when a
// rejected op is replaced, and goes away with the op when it is discarded (the email
// then shows in the inbox again). `failed`: the server refused it for good.
export const emailResolutions = sqliteTable('email_resolutions', {
  fingerprint: text().primaryKey(),
  opId: text('op_id').notNull(),
  fields: text({ mode: 'json' }).$type<ResolutionFields>().notNull(),
  state: text().$type<'waiting' | 'failed'>().notNull(),
  reason: text(),
}, (table) => [index('email_resolutions_op').on(table.opId)]);

// Statement scopes from before the op log (the device ledger and each account of the old
// sync server) and what the user chose: `linked` scopes are added to this ledger, `kept`
// ones stay as they are. A scope without a row has not been decided yet. `destination`:
// the user id of the account the choice was made for, written in the same transaction
// that binds the ledger to that account; null when it was made signed out.
export type LegacyChoice = 'linked' | 'kept';
export const legacyScopes = sqliteTable('legacy_scopes', {
  scope: text().primaryKey(),
  choice: text().$type<LegacyChoice>().notNull(),
  destination: text(),
});

// What happened to each statement of a linked scope. `imported`: its ops were queued in
// the same transaction as this row and the ledger's marker. `duplicate`: the same PDF,
// with the same rows, is already in the ledger. `divergent`: another copy of the PDF has
// different rows, so the user picks one in review. `failed`: its rows fail the checks.
// `dismissed`: the user kept another copy.
export type LegacyOutcome = 'imported' | 'duplicate' | 'divergent' | 'failed' | 'dismissed';
export const legacyImports = sqliteTable('legacy_imports', {
  scope: text().notNull(),
  id: text().notNull(),
  outcome: text().$type<LegacyOutcome>().notNull(),
  reason: text(),
}, (table) => [primaryKey({ columns: [table.scope, table.id] })]);
