import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { Pressable, RefreshControl, SectionList, StyleSheet, Text, View } from 'react-native';
import type { LedgerTransaction } from '../db/queries';
import { formatDecimal, negate, parseDecimal, twoDecimals } from '../decimal';
import { isSourceAccount, summarize } from '../present';
import SpendingCard from '../SpendingCard';
import type { SpendingRow } from '../spending';
import { Banner, Button, Pill, formatAmount, monthTitle, shortDate, useTheme } from '../ui';
import { plural } from './Import';

export interface HomeItem {
  key: string;
  transaction: LedgerTransaction;
  title: string;
  category: string;
  source: string | null;
  amount: string;
  currency: string;
}

// Spending rows for the chart, one per category posting, in two-decimal amounts from the
// source account's side (spending is negative), as the statement rows were.
function spending(items: readonly LedgerTransaction[]): { currency: string; rows: SpendingRow[] }[] {
  const byCurrency = new Map<string, SpendingRow[]>();
  for (const item of items) {
    for (const line of item.lines) {
      if (isSourceAccount(line.account)) continue;
      const rows = byCurrency.get(line.currency) ?? [];
      rows.push({ date: item.date, account: line.account, amount: twoDecimals(formatDecimal(negate(parseDecimal(line.number)))) });
      byCurrency.set(line.currency, rows);
    }
  }
  return [...byCurrency].map(([currency, rows]) => ({ currency, rows }));
}

export function HomeScreen({ items, statusLabel, synced, reviewCount, busy, banner, refreshing, onAdd, onImport, onSync, onReview, onOpen }: {
  items: LedgerTransaction[];
  statusLabel: string;
  synced: boolean;
  reviewCount: number;
  busy: boolean;
  banner: ReactElement | null;
  refreshing: boolean;
  onAdd: () => void;
  onImport: () => void;
  onSync?: () => void;
  onReview: () => void;
  onOpen: (item: HomeItem) => void;
}) {
  const { c, s } = useTheme();
  const rows = useMemo(() => items.map((transaction): HomeItem => {
    const summary = summarize(transaction.payee, transaction.narration, transaction.lines);
    return { key: transaction.id, transaction, ...summary };
  }), [items]);
  const chart = useMemo(() => spending(items), [items]);
  const [chosenMonth, setMonth] = useState<string | null>(null);
  const [currency, setCurrency] = useState<string | null>(null);
  const first = rows.at(-1)?.transaction.date.slice(0, 7);
  const last = rows[0]?.transaction.date.slice(0, 7);
  // Follow the newest month by default, and again after an entry adds a newer one.
  const month = chosenMonth && first && last && chosenMonth >= first && chosenMonth <= last ? chosenMonth : last;
  useEffect(() => { setMonth(null); }, [last]);
  // The list shows the month picked in the spending card, so the two always agree.
  const sections = useMemo(() => {
    const data = rows.filter((row) => row.transaction.date.startsWith(month ?? ''));
    return month ? [{ title: monthTitle(`${month}-01`), data }] : [];
  }, [rows, month]);
  const accounts = new Set(rows.map((row) => row.source)).size;

  const header = <View style={{ gap: 16, paddingTop: 8 }}>
    <View style={{ gap: 6 }}>
      <Text style={s.largeTitle} accessibilityRole="header">Peanut Count</Text>
      <View style={[s.row, { gap: 8, flexWrap: 'wrap' }]}>
        <Pill label="Encrypted" />
        <Pill tone={synced ? 'accent' : 'muted'} label={statusLabel} />
      </View>
    </View>

    <SpendingCard statements={chart} month={month} first={first} last={last} onMonthChange={setMonth}
      currency={currency} onCurrencyChange={setCurrency} />

    <View style={{ gap: 8 }}>
      <Button label="Add transaction" disabled={busy} onPress={onAdd} />
      <Button variant="secondary" label="Import statement PDF" loading={busy} disabled={busy} onPress={onImport} />
      <Text style={[s.footnote, { textAlign: 'center' }]}>Or share a PDF to Peanut Count from Files, Mail or Safari.</Text>
    </View>

    {reviewCount > 0 && <Banner tone="warning" text={`${plural(reviewCount, 'item')} to review.`}>
      <Button compact variant="secondary" label="Open review" onPress={onReview} />
    </Banner>}
    {banner}
  </View>;

  return <SectionList
    sections={sections}
    keyExtractor={(item) => item.key}
    contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 32 }}
    stickySectionHeadersEnabled={false}
    refreshControl={synced && onSync ? <RefreshControl refreshing={refreshing} onRefresh={onSync} tintColor={c.muted} /> : undefined}
    ListHeaderComponent={header}
    ListEmptyComponent={<View style={{ marginTop: 16 }}><EmptyState synced={synced} /></View>}
    renderSectionHeader={({ section }) => <View style={{ marginTop: 24, marginBottom: 8, gap: 2 }}>
      <Text style={[s.sectionLabel, { marginTop: 0, marginBottom: 0 }]}>{section.title} transactions</Text>
      {section.data.length === 0 && <Text style={[s.secondary, { marginLeft: 4, marginTop: 6 }]}>No transactions this month.</Text>}
    </View>}
    renderItem={({ item, index, section }) => <TransactionRow item={item} showSource={accounts > 1} synced={synced}
      first={index === 0} last={index === section.data.length - 1} onPress={() => onOpen(item)} />}
  />;
}

function TransactionRow({ item, showSource, synced, first, last, onPress }: {
  item: HomeItem; showSource: boolean; synced: boolean; first: boolean; last: boolean; onPress: () => void;
}) {
  const { c, s } = useTheme();
  const inflow = !item.amount.startsWith('-');
  const amount = formatAmount(twoDecimals(item.amount));
  const { flag, date } = item.transaction;
  // Waiting to sync means something only once sync is on.
  const pending = synced && item.transaction.pending;
  const notes = [flag === '!' ? 'needs review' : null, pending ? 'not synced yet' : null].filter(Boolean).join(', ');
  return <Pressable onPress={onPress} style={({ pressed }) => [{
    backgroundColor: c.surface, paddingHorizontal: 16, paddingVertical: 12,
    borderTopLeftRadius: first ? 16 : 0, borderTopRightRadius: first ? 16 : 0,
    borderBottomLeftRadius: last ? 16 : 0, borderBottomRightRadius: last ? 16 : 0,
    borderBottomWidth: last ? 0 : StyleSheet.hairlineWidth, borderBottomColor: c.border,
  }, pressed && s.pressed]} accessibilityRole="button"
    accessibilityLabel={`${item.title}, ${shortDate(date)}, ${amount} ${item.currency}, ${item.category}${notes ? `, ${notes}` : ''}`}>
    <View style={s.row}>
      <View style={{ flex: 1, gap: 2 }}>
        <View style={[s.row, { gap: 6 }]}>
          {flag === '!' && <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.warningText }} />}
          <Text style={[s.headline, { flexShrink: 1 }]} numberOfLines={1}>{item.title}</Text>
        </View>
        <Text style={s.footnote} numberOfLines={1}>{shortDate(date)} · {item.category}{pending ? ' · Not synced' : ''}</Text>
        {showSource && item.source && <Text style={s.footnote} numberOfLines={1}>{item.source}</Text>}
      </View>
      <View style={{ alignItems: 'flex-end' }}>
        <Text style={[s.amount, inflow && { color: c.positive }]}>{amount}</Text>
        <Text style={s.footnote}>{item.currency}</Text>
      </View>
    </View>
  </Pressable>;
}

function EmptyState({ synced }: { synced: boolean }) {
  const { s } = useTheme();
  const steps = [
    ['Add a transaction', 'Record a purchase in a few taps, even offline.'],
    ['Import a statement', 'Choose a PDF above, or share one from another app. Text is read on this iPhone.'],
    ['Review and confirm', 'Check each transaction’s category before it goes into your ledger.'],
  ];
  return <View style={[s.card, { gap: 16 }]}>
    <Text style={s.title}>Your ledger is empty</Text>
    {steps.map(([title, body], index) => <View key={title} style={[s.row, { alignItems: 'flex-start' }]}>
      <Text style={[s.statValue, { width: 24, fontSize: 17 }]}>{index + 1}</Text>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={s.headline}>{title}</Text>
        <Text style={s.secondary}>{body}</Text>
      </View>
    </View>)}
    {!synced && <Text style={s.footnote}>Everything stays encrypted on this iPhone. Sync is optional and off until you sign in.</Text>}
  </View>;
}
