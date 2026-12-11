import type { ReactElement } from 'react';
import { ScrollView, Text, View } from 'react-native';
import type { LedgerState } from '../ledger/state';
import type { Op } from '../ops';
import { summarizeEntry, type ActivityCard } from '../present';
import { Banner, Button, Pill, shortDate, useTheme } from '../ui';

// Merges (automatic ones first of all) and the server's automatic categorizations, each
// with Undo. Undoing a merge queues an `unmerge`, which restores both entries.
export function ActivityScreen({ synced, state, cards, remoteNote, more, banner, busy, onUndo, onMore }: {
  synced: boolean;
  state: LedgerState | null;
  // The replica's merges joined with the server's activity (see activityCards).
  cards: ActivityCard[];
  remoteNote: string | null;
  // More activity than one load fetched.
  more: boolean;
  banner: ReactElement | null;
  busy: boolean;
  onUndo: (undo: Op) => void;
  onMore: () => void;
}) {
  const { s } = useTheme();
  const entryOf = (id: string) => state?.get(id)?.entry;
  return <ScrollView contentContainerStyle={[s.content, { paddingTop: 8 }]}>
    <View style={{ gap: 4 }}>
      <Text style={s.largeTitle} accessibilityRole="header">Activity</Text>
      <Text style={s.secondary}>When a bank email matches an entry you made, they are merged. Undo any merge that is wrong.</Text>
    </View>
    {banner}
    {cards.length === 0 && <View style={s.card}><Text style={s.secondary}>No merges yet.</Text></View>}
    {cards.map((card) => {
      if (card.kind === 'remote') {
        const { item, undo } = card;
        return <View key={card.key} style={s.card}>
          <Text style={s.headline}>{item.kind === 'auto_categorize' ? 'Categorized automatically' : 'Merged automatically'}</Text>
          <Text style={s.secondary}>{item.summary}</Text>
          <Text style={s.footnote}>{shortDate(item.created_at.slice(0, 10))}</Text>
          {undo && <Button compact variant="secondary" label="Undo" disabled={busy} onPress={() => onUndo(undo)} />}
        </View>;
      }
      const { record, undo } = card;
      const kept = entryOf(record.keep);
      const absorbed = entryOf(record.absorb);
      const title = kept ? summarizeEntry(kept).title : 'An entry';
      const merchant = absorbed?.type === 'transaction' ? absorbed.meta?.bank_merchant ?? absorbed.payee ?? 'an email' : 'an email';
      return <View key={card.key} style={s.card}>
        <View style={{ gap: 2 }}>
          <Text style={s.headline}>{record.ended === 'voided' ? 'Merge ended' : record.undone ? 'Merge undone' : record.auto ? 'Merged automatically' : 'Merged'}</Text>
          <Text style={s.secondary}>{`${merchant} → ${title}`}{kept ? ` · ${shortDate(kept.date)}` : ''}</Text>
        </View>
        <View style={[s.row, { gap: 8 }]}>
          {record.auto && <Pill label="Auto" />}
          {synced && record.pending && <Pill tone="muted" label="Not synced" />}
        </View>
        {record.ended === 'voided' && <Text style={s.footnote}>The entry was deleted, so the email is back in Review.</Text>}
        {!record.undone && (undo
          ? <Button compact variant="secondary" label="Undo" disabled={busy} onPress={() => onUndo(undo)} />
          : <Text style={s.footnote}>This entry changed after the merge, so it can’t be undone here.</Text>)}
      </View>;
    })}
    {more && <Button variant="secondary" label="Load more" disabled={busy} onPress={onMore} />}
    {remoteNote && <Banner text={remoteNote} />}
  </ScrollView>;
}
