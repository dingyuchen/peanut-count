import type { Dispatch, ReactElement, ReactNode, SetStateAction } from 'react';
import { FlatList, KeyboardAvoidingView, ScrollView, Switch, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { currencyPattern, validAccount, type DateOrder } from '../parser';
import type { StatementRow } from '../storage';
import { Banner, Button, Chips, Field, NavBar, Segmented, formatAmount, formatCents, shortDate, toCents, useTheme } from '../ui';

// The two steps of a PDF statement import: the statement's details, then a review of the
// parsed rows. Posting the reviewed rows queues them as transactions (see storage.ts).

export const isStatementAccount = (value: string): boolean => validAccount(value) && /^(Assets|Liabilities):/.test(value);
export const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

export interface DraftRow extends StatementRow {
  excluded?: boolean;
}

// A statement being imported: the PDF's text, the details entered on the setup
// screen, and (after "Find transactions") the parsed rows under review.
export interface Draft {
  id: string;
  text: string;
  source: string;
  currency: string;
  order: DateOrder;
  detected: DateOrder | 'ISO' | null;
  rows: DraftRow[] | null;
  skipped: number;
}

export interface ReviewDraft extends Draft {
  rows: DraftRow[];
}

export type SetDraft = Dispatch<SetStateAction<Draft | null>>;

// `compact` while the keyboard is up: the home indicator is under the keyboard then.
export function BottomBar({ children, compact }: { children: ReactNode; compact?: boolean }) {
  const { s } = useTheme();
  const insets = useSafeAreaInsets();
  return <View style={[s.bottomBar, { paddingBottom: compact ? 12 : Math.max(insets.bottom, 12) }]}>{children}</View>;
}

function Stat({ value, label }: { value: string; label: string }) {
  const { s } = useTheme();
  return <View style={s.stat}>
    <Text style={s.statValue} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
    <Text style={s.statLabel}>{label}</Text>
  </View>;
}

export function SetupScreen({ draft, setDraft, known, banner, onCancel, onContinue }: {
  draft: Draft;
  setDraft: SetDraft;
  known: { sources: string[]; currencies: string[] };
  banner: ReactElement | null;
  onCancel: () => void;
  onContinue: () => void;
}) {
  const { s } = useTheme();
  const update = (patch: Partial<Draft>) => setDraft((previous) => previous && { ...previous, ...patch });
  const source = draft.source.trim();
  const currency = draft.currency.trim().toUpperCase();
  const sourceInvalid = source.length > 0 && !isStatementAccount(source);
  const ready = isStatementAccount(source) && currencyPattern.test(currency);
  // Only ask about the date format when the statement's dates leave it open. When it
  // is ambiguous, ask in the bottom bar, which rides above the keyboard and never scrolls away.
  const dateFormat = draft.detected === 'ISO'
    ? <Text style={s.footnote}>Dates on this statement use YYYY-MM-DD.</Text>
    : <Segmented label="Date format on the statement" value={draft.order} onChange={(order) => update({ order })}
      options={[{ value: 'MDY', label: 'MM/DD/YYYY' }, { value: 'DMY', label: 'DD/MM/YYYY' }]} />;
  const ambiguous = !draft.detected;

  return <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
    <NavBar left={<Button compact variant="plain" label="Cancel" onPress={onCancel} />} title="Import" />
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive">
      <View style={{ gap: 4, marginTop: 8 }}>
        <Text style={s.eyebrow}>Step 1 of 2</Text>
        <Text style={s.title}>Statement details</Text>
        <Text style={s.secondary}>The PDF was read on this iPhone. It is never uploaded.</Text>
      </View>

      <View style={s.card}>
        <Field label="Statement account" placeholder="Assets:Checking" value={draft.source}
          onChangeText={(value) => update({ source: value })} invalid={sourceInvalid} returnKeyType="next"
          hint={sourceInvalid ? 'Use an Assets: or Liabilities: account, e.g. Liabilities:CreditCard.' : 'The account this statement belongs to.'} />
        <Chips values={known.sources.filter((value) => value !== source)} onSelect={(value) => update({ source: value })} />
        <View style={s.divider} />
        <Field label="Currency" placeholder="USD" value={draft.currency} maxLength={3}
          onChangeText={(value) => update({ currency: value.toUpperCase() })} autoCapitalize="characters" returnKeyType="done" />
        <Chips values={known.currencies.filter((value) => value !== currency)} onSelect={(value) => update({ currency: value })} />
        {!ambiguous && <View style={s.divider} />}
        {!ambiguous && dateFormat}
        {!ambiguous && draft.detected !== 'ISO' && <Text style={s.footnote}>Detected from the dates on the statement.</Text>}
      </View>
      {banner}
    </ScrollView>
    <BottomBar>
      {ambiguous && <View style={{ gap: 6, marginBottom: 4 }}>
        {dateFormat}
        <Text style={s.footnote}>Look for a date with a day above 12 to tell which format the statement uses.</Text>
      </View>}
      <Button label="Find transactions" disabled={!ready} onPress={onContinue} />
    </BottomBar>
  </KeyboardAvoidingView>;
}

export function ImportReviewScreen({ draft, setDraft, banner, busy, onBack, onSubmit }: {
  draft: ReviewDraft;
  setDraft: SetDraft;
  banner: ReactElement | null;
  busy: boolean;
  onBack: () => void;
  onSubmit: () => void;
}) {
  const { c, s } = useTheme();
  const included = draft.rows.filter((row) => !row.excluded);
  const totals = included.reduce(([inflow, outflow], row) => {
    const cents = toCents(row.amount);
    return cents > 0n ? [inflow + cents, outflow] : [inflow, outflow + cents];
  }, [0n, 0n]);
  const rowInvalid = (row: DraftRow): boolean => !validAccount(row.account.trim()) || row.account.trim() === draft.source;
  const invalid = included.filter(rowInvalid).length;
  const edit = (index: number, patch: Partial<DraftRow>) => setDraft((previous) => previous?.rows ? {
    ...previous,
    rows: previous.rows.map((row, position) => position === index ? { ...row, ...patch } : row),
  } : previous);

  return <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
    <NavBar left={<Button compact variant="plain" label="‹ Back" disabled={!!busy} onPress={onBack} />} title="Review" />
    <FlatList
      data={draft.rows}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={[s.content, { gap: 10 }]}
      keyExtractor={(_, index) => String(index)}
      ListHeaderComponent={<View style={{ gap: 16, marginTop: 8, marginBottom: 6 }}>
        <View style={{ gap: 4 }}>
          <Text style={s.eyebrow}>Step 2 of 2</Text>
          <Text style={s.title}>{plural(draft.rows.length, 'transaction')} found</Text>
          <Text style={s.secondary}>{draft.source} · {draft.currency}</Text>
        </View>
        <View style={[s.card, s.row, { gap: 0 }]}>
          <Stat value={formatCents(totals[0])} label="Money in" />
          <Stat value={formatCents(totals[1])} label="Money out" />
        </View>
        {draft.skipped > 0 && <Banner tone="warning"
          text={`${plural(draft.skipped, 'dated line')} could not be read. Compare these transactions with the PDF before adding them.`} />}
      </View>}
      renderItem={({ item, index }) => {
        const position = draft.rows.slice(0, index).filter((row) => !row.excluded).length;
        const bad = !item.excluded && rowInvalid(item);
        return <View style={[s.card, item.excluded && { opacity: 0.55 }]}>
          <View style={[s.row, { alignItems: 'flex-start' }]}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={s.headline} numberOfLines={2}>{item.description}</Text>
              <Text style={s.footnote}>{shortDate(item.date)}, {item.date.slice(0, 4)}</Text>
            </View>
            <Text style={[s.amount, !item.amount.startsWith('-') && { color: c.positive }]}>{formatAmount(item.amount)}</Text>
          </View>
          {!item.excluded && <Field label="Category" placeholder="Expenses:Groceries" value={item.account} invalid={bad}
            accessibilityLabel={`Category for ${item.description}`}
            hint={bad ? 'Enter a valid account that differs from the statement account.'
              : position === 0 ? 'The account this money came from or went to, e.g. Expenses:Dining.' : undefined}
            onChangeText={(value) => edit(index, { account: value })} />}
          <View style={s.row}>
            <Text style={[s.secondary, { flex: 1 }]}>Include in ledger</Text>
            <Switch value={!item.excluded} onValueChange={(value) => edit(index, { excluded: !value })}
              trackColor={{ true: c.accent }} accessibilityLabel={`Include ${item.description}`} />
          </View>
        </View>;
      }}
      ListFooterComponent={banner}
    />
    <BottomBar>
      {invalid > 0 && <Text style={[s.footnote, { textAlign: 'center', color: c.danger }]}>{plural(invalid, 'row')} need a valid account.</Text>}
      <Button label={included.length ? `Add ${plural(included.length, 'transaction')}` : 'Select transactions to add'}
        loading={busy} disabled={!included.length || invalid > 0 || !!busy} onPress={onSubmit} />
    </BottomBar>
  </KeyboardAvoidingView>;
}
