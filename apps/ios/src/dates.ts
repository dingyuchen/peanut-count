// Calendar dates as the ledger stores them: YYYY-MM-DD, a real day of the Gregorian
// calendar, in years 1 to 9999. Shared by the op parser, the ledger checks and the forms.

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// A YYYY-MM-DD string that names a real day: no month 13, no February 30. A string that
// matches the pattern can still be an invalid Date, whose toISOString throws, so the
// timestamp is checked first.
export function isCalendarDate(text: string): boolean {
  if (!DATE.test(text)) return false;
  const time = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === text;
}

// A calendar date the ledger accepts: also a positive four-digit year.
export function isLedgerDate(text: string): boolean {
  const year = Number(text.slice(0, 4));
  return isCalendarDate(text) && year >= 1 && year <= 9999;
}
