import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, AppState, Linking, ScrollView, StatusBar, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { requireNativeModule } from 'expo';
import { fetch as expoFetch } from 'expo/fetch';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import { useIncomingShare } from 'expo-sharing';
import { Account, SignedOutError, isMagicLink, type Session } from './auth';
import { periodBounds, type BudgetLine } from './budgets';
import { DEFAULT_SERVER } from './config';
import { OpLog, type OpRecord } from './db/oplog';
import type { MergeRecord } from './ledger/state';
import {
  amendOp, budgetEntry, createOp, dismissDuplicateOp, mergeOp, readOp, transaction, unmergeOp, voidOp, type Op,
} from './ops';
import { detectDateOrder, parseStatement, validAccount, type DateOrder } from './parser';
import { passkeys } from './passkey';
import { today } from './present';
import { HttpError, NetworkError, type Fetch } from './net';
import { HttpTransport, Remote, ResolutionQueue, unavailable, type ActivityItem, type Settings, type UnparsedEmail } from './remote';
import { BudgetsScreen, type BudgetForm } from './screens/Budgets';
import { ActivityScreen } from './screens/Activity';
import { blankForm, entryOf, formOf, type EntryForm } from './entryForm';
import { EntrySheet } from './screens/Entry';
import { HomeScreen, type HomeItem } from './screens/Home';
import { ImportReviewScreen, SetupScreen, plural, type Draft as ImportDraft, type ReviewDraft } from './screens/Import';
import { ReviewScreen } from './screens/Review';
import { SettingsScreen, type RemoteSection } from './screens/Settings';
import { LockedLedgerError, eraseLocalLedger, importStatement, migrateStatements, statements, withLedger, IMPORT_SCOPE } from './storage';
import type { SyncEngine } from './sync/engine';
import { Banner, Button, TabBar, useTheme, type BannerTone } from './ui';
import { createEngine, useLedger, type Draft } from './useLedger';

const pdf = requireNativeModule<{ read(uri: string): Promise<{ id: string; text: string }> }>('StatementPdf');

const account = new Account(expoFetch as unknown as Fetch, passkeys);
const remote = new Remote(account);
const preferences = new OpLog(withLedger);
// Filled-in emails, resolved on the server once their entries have synced (C4).
const resolutions = new ResolutionQueue({
  get: () => preferences.preference('inbox.resolutions'),
  set: (value) => preferences.setPreference('inbox.resolutions', value),
}, remote);
const isSynced = async (opId: string) => (await preferences.all()).some((op) => op.opId === opId && op.state === 'synced');
// The account this device's ledger syncs with. Its ops never go to another account.
const BOUND_USER = 'sync.user';
const NOT_AVAILABLE = 'Email ingestion isn’t available on this server yet.';

type Tab = 'ledger' | 'review' | 'budgets' | 'activity' | 'settings';
type Phase = 'loading' | 'locked' | 'ready';
type Notice = { tone: BannerTone; text: string } | null;
type Sheet =
  | { kind: 'new'; initial: EntryForm }
  | { kind: 'edit'; draft: Draft; initial: EntryForm }
  | { kind: 'rejected'; op: OpRecord; initial: EntryForm }
  | { kind: 'email'; email: UnparsedEmail; initial: EntryForm };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export default function App() {
  const { c, dark } = useTheme();
  return <SafeAreaProvider>
    <StatusBar barStyle={dark ? 'light-content' : 'dark-content'} />
    <SafeAreaView style={{ flex: 1, backgroundColor: c.background }} edges={['top', 'left', 'right']}>
      <Ledger />
    </SafeAreaView>
  </SafeAreaProvider>;
}

function Ledger() {
  const insets = useSafeAreaInsets();
  const [phase, setPhase] = useState<Phase>('loading');
  const [lockReason, setLockReason] = useState('');
  const [engine, setEngine] = useState<SyncEngine | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [tab, setTab] = useState<Tab>('ledger');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [importDraft, setImportDraft] = useState<ImportDraft | null>(null);
  const [server, setServer] = useState(DEFAULT_SERVER);
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const [remoteState, setRemoteState] = useState<RemoteSection>({ inboundAddress: null, settings: null, confirmations: [], note: null });
  const [emails, setEmails] = useState<UnparsedEmail[]>([]);
  const [emailsNote, setEmailsNote] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [activityNote, setActivityNote] = useState<string | null>(null);
  const [defaults, setDefaults] = useState<{ source: string; currency: string; order: DateOrder }>({ source: '', currency: '', order: 'MDY' });
  const active = useRef(false);
  const share = useIncomingShare();
  const data = useLedger(engine);

  const syncFailed = useCallback((error: unknown) => {
    if (error instanceof SignedOutError) setNotice({ tone: 'warning', text: error.message });
    else if (!(error instanceof NetworkError)) setNotice({ tone: 'error', text: `Sync failed. ${message(error)}` });
  }, []);

  // Starts syncing for a session, unless this ledger already syncs with another account.
  const connect = useCallback(async (target: SyncEngine, current: Session | null) => {
    if (!current) {
      target.setTransport(null);
      return;
    }
    const bound = await preferences.preference(BOUND_USER);
    if (bound && bound !== current.userId) {
      target.setTransport(null);
      Alert.alert('This iPhone’s ledger belongs to another account',
        'Entries made here only sync with the account they were made for. Erase this iPhone’s ledger to use the account you signed in to.', [
          { text: 'Sign out', style: 'cancel', onPress: () => { account.signOut().catch(() => {}); } },
          { text: 'Erase and continue', style: 'destructive', onPress: () => {
            eraseLocalLedger().then(boot).catch((error: unknown) => setNotice({ tone: 'error', text: message(error) }));
          } },
        ]);
      return;
    }
    if (!bound) await preferences.setPreference(BOUND_USER, current.userId);
    target.setTransport(new HttpTransport(account, current.deviceId));
    target.sync().catch(syncFailed);
  }, [syncFailed]);

  async function boot() {
    setPhase('loading');
    try {
      const next = createEngine();
      await next.rebase();
      const failed = await migrateStatements(next);
      if (failed) setNotice({ tone: 'warning', text: `${plural(failed, 'earlier import')} could not be added to the ledger.` });
      const current = await account.load().catch(() => null);
      setSession(current);
      if (current) setServer(current.server);
      setPendingEmail((await account.pendingLink().catch(() => null))?.email ?? null);
      setEngine(next);
      setPhase('ready');
      await connect(next, current);
    } catch (error) {
      if (error instanceof LockedLedgerError) {
        setLockReason(error.message);
        setPhase('locked');
      } else {
        setNotice({ tone: 'error', text: message(error) });
        setPhase('ready');
      }
    }
  }

  useEffect(() => { boot(); }, []);

  // A revoked session stops sync; the ledger stays.
  useEffect(() => account.subscribe((next) => {
    setSession(next);
    if (!next) engine?.setTransport(null);
  }), [engine]);

  // After each sync that completes, resolve the emails whose entries are now on the server.
  useEffect(() => {
    if (!engine) return;
    let last = engine.status.lastSyncedAt;
    return engine.subscribe(() => {
      const { phase, lastSyncedAt } = engine.status;
      if (phase === 'idle' && lastSyncedAt !== last) {
        last = lastSyncedAt;
        resolutions.flush(isSynced).catch(() => {});
      }
    });
  }, [engine]);

  // Sync when the app comes to the foreground.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && engine?.online) engine.sync().catch(syncFailed);
    });
    return () => subscription.remove();
  }, [engine, syncFailed]);

  async function perform(work: () => Promise<void>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setNotice(null);
    try { await work(); }
    catch (error) { setNotice({ tone: error instanceof SignedOutError ? 'warning' : 'error', text: message(error) }); }
    finally { active.current = false; setBusy(false); }
  }

  async function signedIn(next: Session) {
    setSession(next);
    setPendingEmail(null);
    setNotice({ tone: 'success', text: `Signed in${next.email ? ` as ${next.email}` : ''}. Syncing…` });
    if (engine) await connect(engine, next);
  }

  // Magic links arrive as universal links, at launch or while the app runs. They are
  // handled once the ledger is open, and each only once: a link works a single time.
  const launchLinkHandled = useRef(false);
  useEffect(() => {
    if (!engine) return;
    const open = (url: string | null) => {
      if (url && isMagicLink(url)) {
        setTab('settings');
        perform(async () => signedIn(await account.completeMagicLink(url)));
      }
    };
    if (!launchLinkHandled.current) {
      launchLinkHandled.current = true;
      Linking.getInitialURL().then(open).catch(() => {});
    }
    const subscription = Linking.addEventListener('url', ({ url }) => {
      if (url.startsWith('peanutcount://expo-sharing')) share.refreshSharePayloads();
      else open(url);
    });
    return () => subscription.remove();
  }, [share.refreshSharePayloads, engine]);

  // The server-side email features, loaded when a screen that shows them opens.
  const loadRemote = useCallback(async () => {
    if (!account.session) return;
    const [address, settings, inbox, items] = await Promise.allSettled([
      remote.inboundAddress(), remote.settings(), remote.inbox(), remote.activity(),
    ]);
    const note = (result: PromiseSettledResult<unknown>) => (result.status === 'rejected'
      ? unavailable(result.reason) ? NOT_AVAILABLE : message(result.reason) : null);
    setRemoteState({
      inboundAddress: address.status === 'fulfilled' ? address.value : null,
      settings: settings.status === 'fulfilled' ? settings.value : null,
      confirmations: inbox.status === 'fulfilled' ? inbox.value.gmail_confirmations : [],
      note: note(settings),
    });
    const resolving = await resolutions.waiting().catch(() => ({}));
    setEmails(inbox.status === 'fulfilled' ? inbox.value.emails.filter((email) => !(email.fingerprint in resolving)) : []);
    setEmailsNote(inbox.status === 'rejected' && !unavailable(inbox.reason) ? note(inbox) : null);
    setActivity(items.status === 'fulfilled' ? items.value : []);
    setActivityNote(items.status === 'rejected' && !unavailable(items.reason) ? note(items) : null);
  }, []);

  // The server returns each list it stored; show that.
  const updateSettings = (patch: Partial<Settings>) => setRemoteState((previous) => ({
    ...previous, settings: previous.settings ? { ...previous.settings, ...patch } : previous.settings,
  }));

  useEffect(() => {
    if (session && (tab === 'settings' || tab === 'review' || tab === 'activity')) loadRemote().catch(() => {});
  }, [session, tab, loadRemote]);

  // Queues local changes. Errors from the checks are shown, and nothing is queued.
  const submit = (ops: () => Op[], done?: string) => perform(async () => {
    if (!engine) return;
    await engine.submit(ops);
    if (done) setNotice({ tone: 'success', text: done });
  });

  async function saveSheet(form: EntryForm, flag: '*' | '!') {
    if (!engine || !sheet) return;
    setSheetError(null);
    try {
      if (sheet.kind === 'new') {
        await engine.submit(() => [createOp(entryOf(form, flag))]);
        setDefaults((previous) => ({ ...previous, source: form.source, currency: form.currency }));
      } else if (sheet.kind === 'edit') {
        await engine.submit(() => [amendOp(sheet.draft.id, entryOf(form, flag, sheet.draft.entry))]);
      } else if (sheet.kind === 'rejected') {
        const old = readOp(sheet.op.body);
        await engine.submit(() => [createOp(entryOf(form, flag, old.op === 'create' && old.entry.type === 'transaction' ? old.entry : undefined))]);
        await engine.discard([sheet.op.opId]);
      } else {
        const { email } = sheet;
        const [opId] = (await engine.submit(() => [createOp(entryOf(form, flag, transaction({
          date: form.date, narration: email.subject ?? 'Email', meta: { email_fingerprint: email.fingerprint }, postings: [],
        })))])).slice(-1);
        setEmails((list) => list.filter((item) => item.fingerprint !== email.fingerprint));
        await resolutions.add(email.fingerprint, {
          op_id: opId, date: form.date, amount: form.amount, currency: form.currency, merchant: form.payee,
          account: form.source, category: form.category,
        });
        // The server resolves the email only once the entry is there: push now if online.
        if (engine.online) engine.sync().catch(syncFailed);
      }
      setSheet(null);
      setNotice(null);
    } catch (error) {
      setSheetError(message(error));
    }
  }

  function openItem(item: HomeItem) {
    const { transaction: entry } = item;
    const draft = data.drafts.find((candidate) => candidate.id === entry.id);
    if (draft) return editDraft(draft);
    if (entry.type === 'reverse') return;
    Alert.alert(item.title, 'Confirmed entries can’t be edited. Reverse it to cancel it in the ledger, then add a corrected entry.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Reverse', style: 'destructive', onPress: () => submit(() => [createOp({ type: 'reverse', date: today(), target: entry.id })], 'Reversed.') },
    ]);
  }

  function editDraft(draft: Draft) {
    const initial = formOf(draft.entry);
    if (!initial) {
      Alert.alert('This entry has more than two postings', 'Confirm or void it here, or edit it in your Beancount tools.');
      return;
    }
    setSheetError(null);
    setSheet({ kind: 'edit', draft, initial });
  }

  async function readPdf(uri: string) {
    const document = await pdf.read(uri);
    const detected = detectDateOrder(document.text);
    setImportDraft({
      ...document, ...defaults, detected, rows: null, skipped: 0,
      order: detected === 'DMY' || detected === 'MDY' ? detected : defaults.order,
    });
  }

  useEffect(() => {
    if (phase !== 'ready' || importDraft || active.current || share.isResolving) return;
    const resolved = share.resolvedSharedPayloads.find((item) => item.contentType === 'file' && item.contentUri?.startsWith('file:'));
    const raw = share.sharedPayloads.find((item) => item.shareType === 'file' && item.value.startsWith('file:'));
    const uri = resolved?.contentUri ?? raw?.value;
    if (uri) {
      setTab('ledger');
      perform(async () => {
        try { await readPdf(uri); }
        finally {
          share.clearSharedPayloads();
          share.refreshSharePayloads();
        }
      });
    } else if (share.sharedPayloads.length || share.error) {
      setNotice({ tone: 'warning', text: 'Share a PDF statement from Files or another app.' });
      share.clearSharedPayloads();
      share.refreshSharePayloads();
    }
  }, [phase, busy, importDraft, share.sharedPayloads, share.isResolving, share.error, share.resolvedSharedPayloads]);

  const [known, setKnown] = useState<{ sources: string[]; currencies: string[] }>({ sources: [], currencies: [] });
  useEffect(() => {
    if (!importDraft) return;
    statements(IMPORT_SCOPE).then((items) => setKnown({
      sources: [...new Set(items.map((statement) => statement.source))].slice(0, 6),
      currencies: [...new Set(items.map((statement) => statement.currency))].slice(0, 4),
    })).catch(() => {});
  }, [!importDraft]);

  function preview() {
    if (!importDraft) return;
    const source = importDraft.source.trim();
    const currency = importDraft.currency.trim().toUpperCase();
    try {
      const { rows, skipped } = parseStatement(importDraft.text, currency, importDraft.order);
      if (!rows.length) throw new Error('No supported transaction rows found. Check the date format and currency.');
      if (rows.length > 500) throw new Error('Choose a statement with at most 500 transaction rows.');
      setNotice(null);
      setImportDraft({ ...importDraft, source, currency, rows, skipped });
    } catch (error) { setNotice({ tone: 'error', text: message(error) }); }
  }

  async function post(draft: ReviewDraft) {
    if (!engine) return;
    const rows = draft.rows.filter((row) => !row.excluded).map(({ excluded: _, ...row }) => ({ ...row, account: row.account.trim() }));
    if (!rows.length || rows.some((row) => !validAccount(row.account) || row.account === draft.source)) {
      throw new Error('Select at least one transaction and enter a different valid account for every row.');
    }
    await importStatement(engine, { id: draft.id, source: draft.source, currency: draft.currency, rows });
    setDefaults({ source: draft.source, currency: draft.currency, order: draft.order });
    setImportDraft(null);
    setNotice({ tone: 'success', text: `Added ${plural(rows.length, 'transaction')}.${engine.online ? ' Syncing…' : ''}` });
  }

  if (phase === 'loading') return <View style={{ flex: 1, justifyContent: 'center' }}><ActivityIndicator /></View>;

  if (phase === 'locked') return <LockedScreen reason={lockReason} onErase={async () => {
    await eraseLocalLedger();
    await boot();
  }} />;

  const banner = notice ? <Banner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} /> : null;

  if (importDraft?.rows) {
    const review: ReviewDraft = { ...importDraft, rows: importDraft.rows };
    return <ImportReviewScreen
      draft={review} setDraft={setImportDraft} banner={banner} busy={busy}
      onBack={() => { setNotice(null); setImportDraft({ ...review, rows: null }); }}
      onSubmit={() => {
        const confirm = () => perform(() => post(review));
        if (review.skipped) Alert.alert('Import the parsed transactions?', `${plural(review.skipped, 'dated line')} could not be read and will be left out.`, [
          { text: 'Cancel', style: 'cancel' }, { text: 'Import', onPress: confirm },
        ]);
        else confirm();
      }}
    />;
  }

  if (importDraft) return <SetupScreen
    draft={importDraft} setDraft={setImportDraft} known={known} banner={banner}
    onCancel={() => { setNotice(null); setImportDraft(null); }}
    onContinue={preview}
  />;

  const { status } = data;
  const syncing = status.phase === 'syncing';
  const waiting = status.pending ? `${status.pending} waiting to sync` : '';
  const statusLabel = !session ? 'On this iPhone only'
    : status.phase === 'offline' ? `Offline${waiting ? ` · ${waiting}` : ''}`
      : syncing ? 'Syncing…' : waiting || `Synced${session.email ? ` · ${session.email}` : ''}`;
  const statusLine = [
    status.lastSyncedAt ? `Last synced ${new Date(status.lastSyncedAt).toLocaleTimeString()}.` : 'Not synced yet.',
    waiting ? `${waiting}.` : '',
    status.phase === 'offline' ? 'The server can’t be reached; changes stay on this iPhone until it can.' : '',
    status.phase === 'error' && status.message ? status.message : '',
  ].filter(Boolean).join(' ');
  const reviewCount = data.drafts.length + data.conflicts.length + emails.length;
  const syncNow = () => engine?.sync().then(() => setNotice({ tone: 'success', text: 'Up to date.' })).catch(syncFailed);
  const lastCurrency = data.transactions.find((item) => item.lines.length)?.lines[0].currency;

  let screen: ReactNode;
  switch (tab) {
    case 'ledger':
      screen = <HomeScreen items={data.transactions} statusLabel={statusLabel} synced={!!session} reviewCount={reviewCount}
        busy={busy} banner={banner} refreshing={syncing} onSync={syncNow} onReview={() => { setNotice(null); setTab('review'); }} onOpen={openItem}
        onAdd={() => {
          setSheetError(null);
          setSheet({ kind: 'new', initial: blankForm({ ...(defaults.source ? { source: defaults.source } : {}), currency: defaults.currency || lastCurrency || 'SGD' }) });
        }}
        onImport={() => perform(async () => {
          const result = await DocumentPicker.getDocumentAsync({ type: 'application/pdf', copyToCacheDirectory: true });
          if (!result.canceled) await readPdf(result.assets[0].uri);
        })} />;
      break;
    case 'review':
      screen = <ReviewScreen synced={!!session} state={data.state} drafts={data.drafts} conflicts={data.conflicts} emails={emails} emailsNote={emailsNote}
        banner={banner} busy={busy}
        onConfirm={(draft) => submit(() => [amendOp(draft.id, { ...draft.entry, flag: undefined })], 'Confirmed.')}
        onEdit={editDraft}
        onVoid={(draft) => Alert.alert('Void this entry?', 'It leaves your balances and budgets. The record stays in the history.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Void', style: 'destructive', onPress: () => submit(() => [voidOp(draft.id)], 'Voided.') },
        ])}
        onMerge={(keep, absorb) => submit(() => [mergeOp(keep, absorb)], 'Merged.')}
        onKeepBoth={(draft) => submit(() => [dismissDuplicateOp(draft.id)])}
        onUndoMerge={(mergeOp) => submit(() => [unmergeOp(mergeOp)], 'Merge undone. Both entries are back.')}
        onRetry={(op) => perform(async () => { await engine?.retry([op.opId]); })}
        onDiscard={(op) => Alert.alert('Discard this change?', 'It was never saved on the server and will be removed from this iPhone.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Discard', style: 'destructive', onPress: () => perform(async () => { await engine?.discard([op.opId]); }) },
        ])}
        onEditRejected={(op) => {
          const parsed = readOp(op.body);
          const initial = parsed.op === 'create' && parsed.entry.type === 'transaction' ? formOf(parsed.entry) : null;
          if (!initial) return;
          setSheetError(null);
          setSheet({ kind: 'rejected', op, initial });
        }}
        onFillEmail={(email) => {
          setSheetError(null);
          setSheet({ kind: 'email', email, initial: blankForm({ date: email.received_at.slice(0, 10), currency: lastCurrency || 'SGD' }) });
        }}
        onIgnoreEmail={(email) => perform(async () => {
          await remote.dismissEmail(email.fingerprint);
          setEmails((list) => list.filter((item) => item.fingerprint !== email.fingerprint));
        })}
        onReparseEmail={(email) => perform(async () => {
          try {
            const { status } = await remote.reparseEmail(email.fingerprint);
            setNotice(status === 'needs_review'
              ? { tone: 'info', text: 'Read again, but it still needs you to fill it in.' }
              : { tone: 'success', text: 'Read again with your current settings.' });
          } catch (error) {
            if (!(error instanceof HttpError && error.status === 404)) throw error;
            setNotice({ tone: 'warning', text: 'The original email is no longer stored, so it can’t be read again.' });
          }
          await loadRemote();
        })} />;
      break;
    case 'budgets':
      screen = <BudgetsScreen lines={data.budgets} accounts={data.accounts} currency={lastCurrency || 'SGD'} banner={banner} busy={busy}
        onSave={(form: BudgetForm, replaces) => {
          const entry = budgetEntry(periodBounds(form.period, today()).start, form.account, form.period, { number: form.amount, currency: form.currency });
          if (replaces) {
            const date = data.state?.get(replaces)?.entry.date ?? entry.date;
            submit(() => [amendOp(replaces, { ...entry, date })], 'Budget saved.');
          } else submit(() => [createOp(entry)], 'Budget added.');
        }}
        onRemove={(line: BudgetLine) => Alert.alert(`Remove the ${line.account.replace(/^Expenses:/, '')} budget?`, undefined, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Remove', style: 'destructive', onPress: () => submit(() => [voidOp(line.id)], 'Budget removed.') },
        ])} />;
      break;
    case 'activity':
      screen = <ActivityScreen synced={!!session} state={data.state} merges={data.merges} remote={activity} remoteNote={activityNote} banner={banner} busy={busy}
        onUndoMerge={(record: MergeRecord) => submit(() => [unmergeOp(record.opId)], 'Merge undone. Both entries are back.')}
        onUndoRemote={(item) => { if (item.undo) submit(() => [item.undo!], 'Undone.'); }} />;
      break;
    case 'settings':
      screen = <SettingsScreen session={session} statusLine={statusLine} server={server} setServer={setServer}
        pendingEmail={pendingEmail} passkeys={!!passkeys} remote={remoteState} banner={banner} busy={busy} syncing={syncing}
        onPasskeySignIn={() => perform(async () => signedIn(await account.passkeySignIn(server)))}
        onPasskeySignUp={() => perform(async () => signedIn(await account.passkeySignUp(server)))}
        onRequestLink={(email) => perform(async () => {
          await account.requestMagicLink(server, email);
          setPendingEmail(email.trim().toLowerCase());
          setNotice({ tone: 'info', text: `Check ${email.trim()} for a sign-in link. It works for 15 minutes, on this iPhone only.` });
        })}
        onUseLink={(link) => perform(async () => signedIn(await account.completeMagicLink(link)))}
        onSync={syncNow}
        onAddPasskey={() => perform(async () => {
          await account.addPasskey();
          setNotice({ tone: 'success', text: 'Passkey added.' });
        })}
        onSignOut={() => Alert.alert('Sign out?', 'Your ledger stays on this iPhone and on the server. Changes made while signed out sync when you sign in again.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Sign out', style: 'destructive', onPress: () => perform(async () => {
            engine?.setTransport(null);
            await account.signOut();
          }) },
        ])}
        onCopy={(text) => { Clipboard.setStringAsync(text).then(() => setNotice({ tone: 'success', text: 'Copied.' })).catch(() => {}); }}
        onRotate={() => Alert.alert('Use a new address?', 'Mail sent to the old address will no longer reach your ledger. Update your forwarding rules afterwards.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'New address', style: 'destructive', onPress: () => perform(async () => {
            const address = await remote.rotateInboundAddress();
            setRemoteState((previous) => ({ ...previous, inboundAddress: address }));
          }) },
        ])}
        onOpenLink={(url) => { Linking.openURL(url).catch(() => {}); }}
        onAutoMerge={(enabled) => perform(async () => {
          await remote.setAutoMerge(enabled);
          updateSettings({ auto_merge: enabled });
        })}
        onSenders={(senders) => perform(async () => updateSettings({ allowed_senders: await remote.setAllowedSenders(senders) }))}
        onHints={(hints) => perform(async () => updateSettings({ account_hints: await remote.setAccountHints(hints) }))}
        onRules={(rules) => perform(async () => updateSettings({ category_rules: await remote.setCategoryRules(rules) }))}
        onConfirmationDone={(confirmation) => perform(async () => {
          await remote.dismissEmail(confirmation.fingerprint);
          setRemoteState((previous) => ({
            ...previous, confirmations: previous.confirmations.filter((item) => item.fingerprint !== confirmation.fingerprint),
          }));
        })} />;
      break;
  }

  const sheetTitle = sheet?.kind === 'new' ? 'New transaction' : sheet?.kind === 'email' ? 'Fill in email' : 'Edit transaction';
  return <View style={{ flex: 1 }}>
    <View style={{ flex: 1 }}>{screen}</View>
    <TabBar value={tab} onChange={(next) => { setNotice(null); setTab(next); }} bottomInset={insets.bottom} tabs={[
      { value: 'ledger', label: 'Ledger' },
      { value: 'review', label: 'Review', badge: reviewCount },
      { value: 'budgets', label: 'Budgets' },
      { value: 'activity', label: 'Activity' },
      { value: 'settings', label: 'Settings' },
    ]} />
    {sheet && <EntrySheet visible title={sheetTitle} initial={sheet.initial} accounts={data.accounts} error={sheetError}
      confirmLabel={sheet.kind === 'new' || sheet.kind === 'email' ? 'Save' : 'Save and confirm'}
      draftLabel={sheet.kind === 'new' ? 'Save for review' : sheet.kind === 'edit' ? 'Save as draft' : undefined}
      onCancel={() => setSheet(null)} onSave={(form, flag) => { saveSheet(form, flag); }} />}
  </View>;
}

function LockedScreen({ reason, onErase }: { reason: string; onErase: () => Promise<void> }) {
  const { s } = useTheme();
  const [working, setWorking] = useState(false);
  return <ScrollView contentContainerStyle={[s.content, { paddingTop: 48 }]}>
    <Text style={s.largeTitle}>Ledger locked</Text>
    <Text style={s.body}>{reason}</Text>
    <Text style={s.secondary}>
      The encryption key for the on-device ledger is missing from the Keychain, so its data cannot be read.
      This can happen after restoring from an unencrypted backup. Data in a synced account is safe on its server.
    </Text>
    <Button variant="destructive" label="Erase on-device ledger" loading={working} onPress={() => Alert.alert(
      'Erase the on-device ledger?', 'Entries stored only on this iPhone will be permanently deleted.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Erase', style: 'destructive', onPress: async () => {
          setWorking(true);
          try { await onErase(); }
          catch (error) { Alert.alert('Could not erase the ledger', message(error)); }
          finally { setWorking(false); }
        } },
      ])} />
  </ScrollView>;
}
