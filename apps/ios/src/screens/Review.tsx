import type { ReactElement } from 'react';
import { ScrollView, Text, View } from 'react-native';
import type { OpRecord } from '../db/oplog';
import { twoDecimals } from '../decimal';
import type { LedgerState } from '../ledger/state';
import { readOp, type Entry } from '../ops';
import { describeOp, mergePair, sourceLabel, summarizeEntry } from '../present';
import type { UnparsedEmail } from '../remote';
import type { StoredResolution } from '../resolutions';
import type { Draft } from '../useLedger';
import { Banner, Button, Pill, formatAmount, shortDate, useTheme } from '../ui';
import { plural } from './Import';

function EntryLine({ entry, label }: { entry: Entry; label?: string }) {
  const { c, s } = useTheme();
  const summary = summarizeEntry(entry);
  const amount = formatAmount(twoDecimals(summary.amount));
  return <View style={[s.row, { alignItems: 'flex-start' }]} accessible
    accessibilityLabel={`${label ? `${label}: ` : ''}${summary.title}, ${shortDate(entry.date)}, ${amount} ${summary.currency}`}>
    <View style={{ flex: 1, gap: 2 }}>
      {label && <Text style={s.eyebrow}>{label}</Text>}
      <Text style={s.headline} numberOfLines={2}>{summary.title}</Text>
      <Text style={s.footnote} numberOfLines={1}>{shortDate(entry.date)}, {entry.date.slice(0, 4)} · {summary.category}</Text>
    </View>
    <View style={{ alignItems: 'flex-end' }}>
      <Text style={[s.amount, !summary.amount.startsWith('-') && { color: c.positive }]}>{amount}</Text>
      <Text style={s.footnote}>{summary.currency}</Text>
    </View>
  </View>;
}

export function ReviewScreen({ synced, state, drafts, conflicts, emails, emailsNote, moreEmails, failedResolutions, copies, busy, banner,
  onConfirm, onEdit, onVoid, onMerge, onKeepBoth, onUndoMerge, onRetry, onDiscard, onEditRejected, onFillEmail, onIgnoreEmail, onReparseEmail,
  onMoreEmails, onRetryResolution, onDismissResolution }: {
  // Signed in, so unsynced changes are worth pointing out.
  synced: boolean;
  state: LedgerState | null;
  drafts: Draft[];
  conflicts: OpRecord[];
  emails: UnparsedEmail[];
  emailsNote: string | null;
  // More unread emails than one load fetched.
  moreEmails: boolean;
  // Emails filled in here that the server refused to mark as done.
  failedResolutions: StoredResolution[];
  // Statements with two versions, from earlier ledgers.
  copies: ReactElement | null;
  banner: ReactElement | null;
  busy: boolean;
  onConfirm: (draft: Draft) => void;
  onEdit: (draft: Draft) => void;
  onVoid: (draft: Draft) => void;
  onMerge: (keep: string, absorb: string) => void;
  onKeepBoth: (draft: Draft) => void;
  onUndoMerge: (mergeOp: string) => void;
  onRetry: (op: OpRecord) => void;
  onDiscard: (op: OpRecord) => void;
  onEditRejected: (op: OpRecord) => void;
  onFillEmail: (email: UnparsedEmail) => void;
  onIgnoreEmail: (email: UnparsedEmail) => void;
  onReparseEmail: (email: UnparsedEmail) => void;
  onMoreEmails: () => void;
  onRetryResolution: (resolution: StoredResolution) => void;
  onDismissResolution: (resolution: StoredResolution) => void;
}) {
  const { s } = useTheme();
  const title = (id: string) => {
    const entry = state?.get(id)?.entry;
    return entry ? summarizeEntry(entry).title : 'an entry';
  };
  const duplicates = drafts.filter((draft) => draft.duplicates.length);
  const plain = drafts.filter((draft) => !draft.duplicates.length);
  const total = drafts.length + conflicts.length + emails.length + failedResolutions.length;

  return <ScrollView contentContainerStyle={[s.content, { paddingTop: 8 }]}>
    <View style={{ gap: 4 }}>
      <Text style={s.largeTitle} accessibilityRole="header">Review</Text>
      <Text style={s.secondary}>{total ? `${plural(total, 'item')} waiting.` : 'Nothing to review. New email entries and sync problems appear here.'}</Text>
    </View>
    {banner}

    {conflicts.length > 0 && <>
      <Text style={s.sectionLabel}>Not accepted by the server</Text>
      {conflicts.map((op) => {
        let editable = false;
        try {
          const parsed = readOp(op.body);
          editable = parsed.op === 'create' && parsed.entry.type === 'transaction';
        } catch { /* shown as unreadable */ }
        return <View key={op.opId} style={s.card}>
          <Text style={s.headline}>{describeOp(op.body, title)}</Text>
          <Text style={s.secondary}>{op.reason ?? 'Rejected.'}</Text>
          <View style={[s.row, { gap: 8, flexWrap: 'wrap' }]}>
            {editable && <Button compact variant="secondary" label="Edit" disabled={busy} onPress={() => onEditRejected(op)} />}
            <Button compact variant="secondary" label="Try again" disabled={busy} onPress={() => onRetry(op)} />
            <Button compact variant="destructive" label="Discard" disabled={busy} onPress={() => onDiscard(op)} />
          </View>
        </View>;
      })}
    </>}

    {duplicates.length > 0 && state && <>
      <Text style={s.sectionLabel}>Possible duplicates</Text>
      {duplicates.map((draft) => <View key={draft.id} style={s.card}>
        <EntryLine entry={draft.entry} label={sourceLabel(draft.entry)} />
        {draft.duplicates.map((other) => {
          const entry = state.get(other)?.entry;
          const pair = mergePair(state, draft, other);
          return entry ? <View key={other} style={{ gap: 12 }}>
            <View style={s.divider} />
            <EntryLine entry={entry} label={sourceLabel(entry)} />
            {pair && <Button compact variant="secondary" label="Merge" disabled={busy} onPress={() => onMerge(pair.keep, pair.absorb)} />}
          </View> : null;
        })}
        <Text style={s.footnote}>Merge if these are the same purchase. The email’s details join your entry.</Text>
        <Button compact variant="plain" label="Keep both" disabled={busy} onPress={() => onKeepBoth(draft)} />
      </View>)}
    </>}

    {plain.length > 0 && <>
      <Text style={s.sectionLabel}>To review</Text>
      {plain.map((draft) => {
        // A draft that absorbed a card hold: it can't be voided while merged, and an edit
        // makes the merge permanent, so Undo comes first (OPS.md, unmerge).
        const merge = state?.mergeKeeping(draft.id) ?? null;
        const undoable = merge !== null && state !== null && state.merges().some((record) => record.opId === merge && state.undoable(record));
        return <View key={draft.id} style={s.card}>
          <EntryLine entry={draft.entry} />
          <View style={[s.row, { gap: 8 }]}>
            <Pill tone="muted" label={merge ? 'Card hold' : sourceLabel(draft.entry)} />
            {synced && draft.pending && <Pill tone="muted" label="Not synced" />}
          </View>
          {merge && <Text style={s.footnote}>
            {undoable ? 'A card hold was matched to this entry. If that’s wrong, undo the merge before you edit it.' : 'A card hold was matched to this entry.'}
          </Text>}
          <View style={[s.row, { gap: 8, flexWrap: 'wrap' }]}>
            <Button compact label="Confirm" disabled={busy} onPress={() => onConfirm(draft)} />
            <Button compact variant="secondary" label="Edit" disabled={busy} onPress={() => onEdit(draft)} />
            {merge
              ? undoable && <Button compact variant="secondary" label="Undo merge" disabled={busy} onPress={() => onUndoMerge(merge)} />
              : <Button compact variant="destructive" label="Void" disabled={busy} onPress={() => onVoid(draft)} />}
          </View>
        </View>;
      })}
    </>}

    {copies}

    {failedResolutions.length > 0 && <Text style={s.sectionLabel}>Emails not marked as done</Text>}
    {failedResolutions.map((resolution) => <View key={resolution.fingerprint} style={s.card}>
      <Text style={s.headline}>{resolution.fields.merchant || 'Filled-in email'}</Text>
      <Text style={s.footnote}>{[resolution.fields.amount && `${resolution.fields.amount} ${resolution.fields.currency ?? ''}`.trim(),
        resolution.fields.date && shortDate(resolution.fields.date)].filter(Boolean).join(' · ')}</Text>
      <Text style={s.secondary}>Its entry is in your ledger, but the server didn’t mark the email as done: {resolution.reason}</Text>
      <View style={[s.row, { gap: 8, flexWrap: 'wrap' }]}>
        <Button compact variant="secondary" label="Try again" disabled={busy} onPress={() => onRetryResolution(resolution)} />
        <Button compact variant="plain" label="Show the email again" disabled={busy} onPress={() => onDismissResolution(resolution)} />
      </View>
    </View>)}

    {(emails.length > 0 || emailsNote) && <Text style={s.sectionLabel}>Unread emails</Text>}
    {emailsNote && <Banner text={emailsNote} />}
    {emails.map((email) => <View key={email.fingerprint} style={s.card}>
      <Text style={s.headline} numberOfLines={2}>{email.subject || '(no subject)'}</Text>
      <Text style={s.footnote}>{email.sender} · {shortDate(email.received_at.slice(0, 10))}</Text>
      <Text style={s.secondary} numberOfLines={4}>{email.snippet}</Text>
      {email.review_reason && <Text style={s.footnote}>{email.review_reason}</Text>}
      <View style={[s.row, { gap: 8, flexWrap: 'wrap' }]}>
        <Button compact variant="secondary" label="Fill in" disabled={busy} onPress={() => onFillEmail(email)} />
        <Button compact variant="plain" label="Read again" disabled={busy} onPress={() => onReparseEmail(email)} />
        <Button compact variant="plain" label="Ignore" disabled={busy} onPress={() => onIgnoreEmail(email)} />
      </View>
    </View>)}
    {moreEmails && <Button variant="secondary" label="Load more emails" disabled={busy} onPress={onMoreEmails} />}
  </ScrollView>;
}
