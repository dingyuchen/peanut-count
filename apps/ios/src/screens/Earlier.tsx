import { useState } from 'react';
import { Modal, ScrollView, Switch, Text, View } from 'react-native';
import type { LegacyChoice } from '../db/schema';
import type { CopyChoice, EarlierLedger } from '../storage';
import { IMPORT_SCOPE } from '../storage';
import { Button, NavBar, Pill, shortDate, useTheme } from '../ui';
import { BottomBar, plural } from './Import';

const span = (ledger: EarlierLedger): string => {
  const dates = ledger.statements.flatMap(({ first, last }) => [first, last]).filter((date): date is string => !!date).sort();
  return dates.length ? `${shortDate(dates[0])} ${dates[0].slice(0, 4)} – ${shortDate(dates.at(-1)!)} ${dates.at(-1)!.slice(0, 4)}` : '';
};

const summary = (ledger: EarlierLedger): string => [
  plural(ledger.statements.length, 'statement'),
  plural(ledger.statements.reduce((total, statement) => total + statement.rows, 0), 'transaction'),
  span(ledger),
].filter(Boolean).join(' · ');

// Asked at the first sign-in when this iPhone has ledgers from before: which belong to
// the account. Only those are added to it and uploaded; the rest stay as they are.
export function LinkLedgersSheet({ who, ledgers, busy, onDone }: {
  who: string;
  ledgers: EarlierLedger[];
  busy: boolean;
  onDone: (choices: Map<string, LegacyChoice>) => void;
}) {
  const { c, s } = useTheme();
  const [linked, setLinked] = useState<Set<string>>(new Set());
  const toggle = (scope: string, on: boolean) => setLinked((previous) => {
    const next = new Set(previous);
    if (on) next.add(scope); else next.delete(scope);
    return next;
  });
  return <Modal visible animationType="slide" presentationStyle="pageSheet">
    <View style={[s.screen, { paddingTop: 8 }]}>
      <NavBar title="Earlier ledgers" />
      <ScrollView contentContainerStyle={[s.content, { paddingTop: 12 }]}>
        <Text style={s.secondary}>
          This iPhone has ledgers from before you signed in to {who}. Choose the ones that belong to this account: their
          statements are added to it and synced. The others stay on this iPhone, unchanged, under Settings.
        </Text>
        {ledgers.map((ledger) => <View key={ledger.scope} style={[s.card, s.row, { justifyContent: 'space-between' }]}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={s.headline}>{ledger.label}</Text>
            <Text style={s.footnote}>{summary(ledger)}</Text>
          </View>
          <Switch value={linked.has(ledger.scope)} trackColor={{ true: c.accent }} accessibilityLabel={`Add ${ledger.label} to this account`}
            onValueChange={(on) => toggle(ledger.scope, on)} />
        </View>)}
      </ScrollView>
      <BottomBar>
        <Button label={linked.size ? `Add ${plural(linked.size, 'ledger')} and sync` : 'Sync without them'} loading={busy} disabled={busy}
          onPress={() => onDone(new Map(ledgers.map(({ scope }) => [scope, linked.has(scope) ? 'linked' : 'kept'])))} />
      </BottomBar>
    </View>
  </Modal>;
}

// Settings: every earlier ledger, what became of it, and how to add it later.
export function EarlierLedgersSection({ ledgers, busy, onLink, onRetry }: {
  ledgers: EarlierLedger[];
  busy: boolean;
  onLink: (ledger: EarlierLedger) => void;
  onRetry: (ledger: EarlierLedger) => void;
}) {
  const { s } = useTheme();
  const [open, setOpen] = useState<string | null>(null);
  if (!ledgers.length) return null;
  return <>
    <Text style={s.sectionLabel}>Earlier ledgers</Text>
    {ledgers.map((ledger) => {
      const failed = ledger.statements.filter(({ outcome }) => outcome === 'failed');
      const review = ledger.statements.filter(({ outcome }) => outcome === 'divergent').length;
      return <View key={ledger.scope} style={s.card}>
        <View style={[s.row, { justifyContent: 'space-between' }]}>
          <Text style={[s.headline, { flex: 1 }]}>{ledger.label}</Text>
          <Pill tone={ledger.choice === 'linked' ? 'accent' : 'muted'} label={ledger.choice === 'linked' ? 'Added' : 'Not added'} />
        </View>
        <Text style={s.footnote}>{summary(ledger)}</Text>
        {failed.length > 0 && <Text style={s.secondary}>
          {plural(failed.length, 'statement')} could not be added: {failed[0].reason}
        </Text>}
        {review > 0 && <Text style={s.secondary}>{plural(review, 'statement')} has another copy with different rows. Pick one in Review.</Text>}
        <View style={[s.row, { gap: 8, flexWrap: 'wrap' }]}>
          {ledger.choice !== 'linked' && <Button compact variant="secondary" label="Add to this ledger" disabled={busy} onPress={() => onLink(ledger)} />}
          {failed.length > 0 && <Button compact variant="secondary" label="Try again" disabled={busy} onPress={() => onRetry(ledger)} />}
          <Button compact variant="plain" label={open === ledger.scope ? 'Hide statements' : 'Show statements'}
            onPress={() => setOpen(open === ledger.scope ? null : ledger.scope)} />
        </View>
        {open === ledger.scope && ledger.statements.map((statement) => <View key={statement.id} style={{ gap: 2 }}>
          <View style={s.divider} />
          <Text style={s.body}>{statement.source} · {statement.currency}</Text>
          <Text style={s.footnote}>
            {[plural(statement.rows, 'row'), statement.first && `${shortDate(statement.first)} – ${shortDate(statement.last!)}`,
              statement.state !== 'sent' && statement.state, statement.outcome && statement.outcome !== 'imported' && statement.outcome]
              .filter(Boolean).join(' · ')}
          </Text>
        </View>)}
      </View>;
    })}
  </>;
}

// Review: copies of one PDF with different rows, to keep one of.
export function DivergentCopies({ groups, labels, busy, onKeep }: {
  groups: { id: string; copies: CopyChoice[] }[];
  labels: ReadonlyMap<string, string>;
  busy: boolean;
  onKeep: (id: string, scope: string | null) => void;
}) {
  const { s } = useTheme();
  if (!groups.length) return null;
  return <>
    <Text style={s.sectionLabel}>Statements with two versions</Text>
    {groups.map(({ id, copies }) => <View key={id} style={s.card}>
      <Text style={s.headline}>{copies[0].statement.source} · {copies[0].statement.currency}</Text>
      <Text style={s.footnote}>The same PDF was imported with different rows. Keep one version.</Text>
      {copies.map((copy) => {
        const total = copy.statement.rows.reduce((sum, row) => sum + Number(row.amount), 0);
        return <View key={copy.scope} style={{ gap: 4 }}>
          <View style={s.divider} />
          <Text style={s.body}>{copy.scope === IMPORT_SCOPE ? 'In this ledger' : labels.get(copy.scope) ?? 'Earlier ledger'}</Text>
          <Text style={s.footnote}>{plural(copy.statement.rows.length, 'row')} · net {total.toFixed(2)} {copy.statement.currency}</Text>
          <Button compact variant="secondary" label={copy.scope === IMPORT_SCOPE ? 'Keep this one' : 'Use this one'} disabled={busy}
            onPress={() => onKeep(id, copy.scope)} />
        </View>;
      })}
      {!copies.some((copy) => copy.scope === IMPORT_SCOPE) && <Button compact variant="plain" label="Leave this PDF out" disabled={busy}
        onPress={() => onKeep(id, null)} />}
    </View>)}
  </>;
}
