import { and, asc, between, desc, eq, inArray, sql } from 'drizzle-orm';
import { periodBounds, type Budget, type BudgetPosting } from '../budgets';
import type { BudgetEntry } from '../ops';
import type { Runner } from './oplog';
import { directives, postings } from './schema';

// Read-only queries over the materialized rows, for the screens.

export interface LedgerLine {
  account: string;
  number: string;
  currency: string;
}

export interface LedgerTransaction {
  id: string;
  type: 'transaction' | 'reverse';
  date: string;
  flag: string;
  payee: string | null;
  narration: string;
  meta: Record<string, string>;
  pending: boolean;
  lines: LedgerLine[];
}

const ACTIVE_ENTRIES = and(eq(directives.status, 'active'), inArray(directives.type, ['transaction', 'reverse']));

// Active transactions and reversals, newest first.
export function transactions(run: Runner): Promise<LedgerTransaction[]> {
  return run(async ({ db }) => {
    const rows = await db.select({
      id: directives.id, type: directives.type, date: directives.date, flag: directives.flag, payee: directives.payee,
      narration: directives.narration, meta: directives.meta, pending: directives.pending,
    }).from(directives).where(ACTIVE_ENTRIES).orderBy(desc(directives.date), desc(directives.id)).all();
    const lines = await db.select({
      id: postings.directiveId, account: postings.account, number: postings.unitsNum, currency: postings.unitsCcy,
    }).from(postings).innerJoin(directives, eq(directives.id, postings.directiveId))
      .where(ACTIVE_ENTRIES).orderBy(asc(postings.directiveId), asc(postings.idx)).all();
    const byId = new Map<string, LedgerLine[]>();
    for (const { id, ...line } of lines) {
      const list = byId.get(id) ?? [];
      list.push(line);
      byId.set(id, list);
    }
    return rows.map((row) => ({
      id: row.id, type: row.type as LedgerTransaction['type'], date: row.date, flag: row.flag ?? '*', payee: row.payee,
      narration: row.narration ?? '', meta: row.meta ? JSON.parse(row.meta) as Record<string, string> : {},
      pending: row.pending === 1, lines: byId.get(row.id) ?? [],
    }));
  });
}

// Budgets and the postings in their current periods.
export function budgetInputs(run: Runner, today: string): Promise<{ budgets: Budget[]; postings: BudgetPosting[] }> {
  return run(async ({ db }) => {
    const rows = await db.select({ id: directives.id, entry: directives.entry }).from(directives)
      .where(and(eq(directives.status, 'active'), eq(directives.type, 'budget'))).orderBy(asc(sql`rowid`)).all();
    const budgets = rows.map(({ id, entry }) => ({ id, entry: JSON.parse(entry) as BudgetEntry }));
    if (!budgets.length) return { budgets, postings: [] };
    const bounds = budgets.map(({ entry }) => periodBounds(entry.period, today));
    const start = bounds.reduce((min, { start }) => (start < min ? start : min), bounds[0].start);
    const end = bounds.reduce((max, { end }) => (end > max ? end : max), bounds[0].end);
    const lines = await db.select({
      account: postings.account, date: directives.date, number: postings.unitsNum, currency: postings.unitsCcy, flag: directives.flag,
    }).from(postings).innerJoin(directives, eq(directives.id, postings.directiveId))
      .where(and(ACTIVE_ENTRIES, between(directives.date, start, end))).all();
    return { budgets, postings: lines };
  });
}

// Accounts in recent use, most recent first, for the account suggestions.
export function recentAccounts(run: Runner): Promise<string[]> {
  return run(async ({ db }) => {
    const rows = await db.select({ account: postings.account, last: sql<string>`max(${directives.date})` })
      .from(postings).innerJoin(directives, eq(directives.id, postings.directiveId))
      .where(ACTIVE_ENTRIES).groupBy(postings.account).orderBy(desc(sql`max(${directives.date})`)).all();
    const opened = await db.select({ entry: directives.entry }).from(directives).where(eq(directives.type, 'open')).all();
    const accounts = rows.map(({ account }) => account);
    for (const { entry } of opened) {
      const { account } = JSON.parse(entry) as { account: string };
      if (!accounts.includes(account)) accounts.push(account);
    }
    return accounts;
  });
}
