import { useState, type ReactElement } from 'react';
import { Keyboard, KeyboardAvoidingView, ScrollView, Text, View } from 'react-native';
import { remaining, type BudgetLine } from '../budgets';
import { add, formatDecimal, isDecimal, parseDecimal, sign, toHundredths } from '../decimal';
import { isAccount, isCommodity } from '../ledger/checks';
import type { Period } from '../ops';
import { Button, Chips, Field, Meter, Segmented, formatCents, shortDate, useTheme } from '../ui';

const PERIOD_LABELS: Record<Period, string> = { daily: 'Today', weekly: 'This week', monthly: 'This month', quarterly: 'This quarter', yearly: 'This year' };
const share = (part: bigint, whole: bigint): number => (whole > 0n ? Number((part * 10000n) / whole) / 10000 : 0);

export interface BudgetForm {
  account: string;
  period: Period;
  amount: string;
  currency: string;
}

function BudgetCard({ line, busy, onEdit, onRemove }: { line: BudgetLine; busy: boolean; onEdit: () => void; onRemove: () => void }) {
  const { c, s } = useTheme();
  const total = toHundredths(parseDecimal(line.amount.number));
  const confirmed = toHundredths(line.confirmed);
  const pending = toHundredths(line.pending);
  const left = remaining(line);
  const over = sign(left) < 0;
  return <View style={s.card} accessible={false}>
    <View style={[s.row, { justifyContent: 'space-between' }]}>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={s.headline} numberOfLines={1}>{line.account.replace(/^Expenses:/, '')}</Text>
        <Text style={s.footnote}>{PERIOD_LABELS[line.period]} · {shortDate(line.start)} to {shortDate(line.end)}</Text>
      </View>
      <Text style={[s.amount, over && { color: c.danger }]}
        accessibilityLabel={`${over ? 'Over by' : 'Left'} ${formatCents(over ? -toHundredths(left) : toHundredths(left))} ${line.amount.currency}`}>
        {formatCents(over ? -toHundredths(left) : toHundredths(left))} {over ? 'over' : 'left'}
      </Text>
    </View>
    <Meter first={share(confirmed, total)} second={share(pending, total)} over={over} />
    <Text style={s.footnote} accessibilityLabel={`${formatCents(confirmed)} confirmed and ${formatCents(pending)} pending review of ${formatCents(total)} ${line.amount.currency}`}>
      {formatCents(confirmed)} confirmed{pending ? ` + ${formatCents(pending)} to review` : ''} of {formatCents(total)} {line.amount.currency}
    </Text>
    <View style={[s.row, { gap: 8 }]}>
      <Button compact variant="plain" label="Change" disabled={busy} onPress={onEdit} />
      <Button compact variant="plain" label="Remove" disabled={busy} onPress={onRemove} />
    </View>
  </View>;
}

export function BudgetsScreen({ lines, accounts, currency, banner, busy, onSave, onRemove }: {
  lines: BudgetLine[];
  accounts: readonly string[];
  currency: string;
  banner: ReactElement | null;
  busy: boolean;
  onSave: (form: BudgetForm, replaces: string | null) => void;
  onRemove: (line: BudgetLine) => void;
}) {
  const { s } = useTheme();
  const blank: BudgetForm = { account: '', period: 'monthly', amount: '', currency };
  const [form, setForm] = useState<BudgetForm>(blank);
  const [editing, setEditing] = useState<string | null>(null);
  const update = (patch: Partial<BudgetForm>) => setForm((previous) => ({ ...previous, ...patch }));
  const account = form.account.trim();
  const valid = isAccount(account) && account.startsWith('Expenses:') && isDecimal(form.amount.trim())
    && sign(parseDecimal(form.amount.trim())) > 0 && isCommodity(form.currency.trim());
  const totals = new Map<string, bigint>();
  for (const line of lines) {
    const spent = toHundredths(add(line.confirmed, line.pending));
    totals.set(line.amount.currency, (totals.get(line.amount.currency) ?? 0n) + spent);
  }
  const categories = accounts.filter((value) => value.startsWith('Expenses:') && !lines.some((line) => line.account === value)).slice(0, 6);

  return <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
    <ScrollView contentContainerStyle={[s.content, { paddingTop: 8 }]} keyboardShouldPersistTaps="handled">
      <View style={{ gap: 4 }}>
        <Text style={s.largeTitle} accessibilityRole="header">Budgets</Text>
        <Text style={s.secondary}>Each budget covers a category and everything under it. Entries still to review count separately.</Text>
      </View>
      {[...totals].map(([code, spent]) => <Text key={code} style={s.footnote}>Spent against budgets: {formatCents(spent)} {code}</Text>)}
      {lines.map((line) => <BudgetCard key={line.id} line={line} busy={busy} onRemove={() => onRemove(line)} onEdit={() => {
        setEditing(line.id);
        setForm({ account: line.account, period: line.period, amount: formatDecimal(parseDecimal(line.amount.number)), currency: line.amount.currency });
      }} />)}
      {banner}
      <Text style={s.sectionLabel}>{editing ? 'Change budget' : 'New budget'}</Text>
      <View style={s.card}>
        <Field label="Category" placeholder="Expenses:Groceries" value={form.account} editable={!editing}
          onChangeText={(value) => update({ account: value })} />
        {!editing && <Chips values={categories} onSelect={(value) => update({ account: value })} />}
        <Segmented label="Period" value={form.period} onChange={(period) => update({ period })}
          options={[{ value: 'weekly', label: 'Week' }, { value: 'monthly', label: 'Month' }, { value: 'quarterly', label: 'Quarter' }, { value: 'yearly', label: 'Year' }]} />
        <View style={[s.row, { alignItems: 'flex-start' }]}>
          <Field style={{ flex: 1 }} label="Amount" placeholder="300.00" keyboardType="decimal-pad" value={form.amount}
            onChangeText={(value) => update({ amount: value.replace(',', '.') })} />
          <Field style={{ width: 96 }} label="Currency" placeholder="SGD" autoCapitalize="characters" value={form.currency}
            onChangeText={(value) => update({ currency: value.toUpperCase() })} />
        </View>
        <Button label={editing ? 'Save budget' : 'Add budget'} disabled={!valid || busy} onPress={() => {
          Keyboard.dismiss();
          onSave({ ...form, account, amount: form.amount.trim(), currency: form.currency.trim() }, editing);
          setForm(blank);
          setEditing(null);
        }} />
        {editing && <Button variant="plain" label="Cancel" onPress={() => { setEditing(null); setForm(blank); }} />}
      </View>
    </ScrollView>
  </KeyboardAvoidingView>;
}
