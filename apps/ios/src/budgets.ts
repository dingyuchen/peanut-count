// Budgets (Fava's `custom "budget"`): a budget on `Expenses:X` covers X and every account
// under it, and stays in effect until the account's next budget. Spending is summed per
// period, split into confirmed (`*`) and pending review (`!`) entries.

import { add, negate, parseDecimal, ZERO, type Decimal } from './decimal';
import type { Amount, BudgetEntry, Period } from './ops';

export interface Budget {
  id: string;
  entry: BudgetEntry;
}

export interface BudgetPosting {
  account: string;
  date: string;
  number: string;
  currency: string;
  flag: string | null;
}

export interface BudgetLine {
  id: string;
  account: string;
  period: Period;
  amount: Amount;
  start: string;
  end: string;
  confirmed: Decimal;
  pending: Decimal;
}

const iso = (date: Date): string => date.toISOString().slice(0, 10);
const utc = (date: string): Date => new Date(`${date}T00:00:00Z`);

// The first and last day of the period that contains `today`. Weeks start on Monday.
export function periodBounds(period: Period, today: string): { start: string; end: string } {
  const day = utc(today);
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth();
  switch (period) {
    case 'daily':
      return { start: today, end: today };
    case 'weekly': {
      const offset = (day.getUTCDay() + 6) % 7;
      const start = new Date(day.getTime() - offset * 86400000);
      return { start: iso(start), end: iso(new Date(start.getTime() + 6 * 86400000)) };
    }
    case 'monthly':
      return { start: iso(new Date(Date.UTC(year, month, 1))), end: iso(new Date(Date.UTC(year, month + 1, 0))) };
    case 'quarterly': {
      const first = month - (month % 3);
      return { start: iso(new Date(Date.UTC(year, first, 1))), end: iso(new Date(Date.UTC(year, first + 3, 0))) };
    }
    case 'yearly':
      return { start: `${String(year).padStart(4, '0')}-01-01`, end: `${String(year).padStart(4, '0')}-12-31` };
  }
}

// The budget in effect for each account on `today`: its latest budget dated on or
// before today. Ties on one date go to the later-created budget, as in Fava.
export function effectiveBudgets(budgets: readonly Budget[], today: string): Budget[] {
  const latest = new Map<string, Budget>();
  for (const budget of budgets) {
    if (budget.entry.date > today) continue;
    const current = latest.get(budget.entry.account);
    if (!current || budget.entry.date >= current.entry.date) latest.set(budget.entry.account, budget);
  }
  return [...latest.values()].sort((a, b) => a.entry.account.localeCompare(b.entry.account));
}

export const covers = (budgetAccount: string, account: string): boolean =>
  account === budgetAccount || account.startsWith(`${budgetAccount}:`);

// Spending against each budget in effect, for the period containing `today`. An
// expense posting adds to it and a refund (a negative expense posting) reduces it.
export function rollup(budgets: readonly Budget[], postings: readonly BudgetPosting[], today: string): BudgetLine[] {
  return effectiveBudgets(budgets, today).map(({ id, entry }) => {
    const { start, end } = periodBounds(entry.period, today);
    let confirmed: Decimal = ZERO;
    let pending: Decimal = ZERO;
    for (const posting of postings) {
      if (posting.currency !== entry.amount.currency || posting.date < start || posting.date > end) continue;
      if (!covers(entry.account, posting.account)) continue;
      const value = parseDecimal(posting.number);
      if (posting.flag === '!') pending = add(pending, value);
      else confirmed = add(confirmed, value);
    }
    return { id, account: entry.account, period: entry.period, amount: entry.amount, start, end, confirmed, pending };
  });
}

// Left to spend: the budget minus confirmed and pending spending.
export const remaining = (line: BudgetLine): Decimal =>
  add(parseDecimal(line.amount.number), negate(add(line.confirmed, line.pending)));
