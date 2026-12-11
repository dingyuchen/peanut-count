import { useState, type ReactElement, type ReactNode } from 'react';
import { Keyboard, KeyboardAvoidingView, Pressable, ScrollView, Switch, Text, View } from 'react-native';
import type { Session } from '../auth';
import { isAccount } from '../ledger/checks';
import type { AccountHint, CategoryRule, GmailConfirmation, Settings } from '../remote';
import { Banner, Button, Field, Pill, useTheme } from '../ui';

function Section({ title, children }: { title: string; children: ReactNode }) {
  const { s } = useTheme();
  return <>
    <Text style={s.sectionLabel}>{title}</Text>
    <View style={s.card}>{children}</View>
  </>;
}

// A removable list row.
function Item({ text, detail, onRemove, disabled }: { text: string; detail?: string; onRemove: () => void; disabled: boolean }) {
  const { c, s } = useTheme();
  return <View style={[s.row, { justifyContent: 'space-between' }]}>
    <View style={{ flex: 1, gap: 2 }}>
      <Text style={s.body} numberOfLines={1}>{text}</Text>
      {detail && <Text style={s.footnote} numberOfLines={1}>{detail}</Text>}
    </View>
    <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${text}`} hitSlop={10} disabled={disabled} onPress={onRemove}>
      <Text style={[s.body, { color: c.danger }]}>Remove</Text>
    </Pressable>
  </View>;
}

function SignIn({ server, setServer, pendingEmail, passkeys, busy, onPasskeySignIn, onPasskeySignUp, onRequestLink, onUseLink }: {
  server: string;
  setServer: (value: string) => void;
  pendingEmail: string | null;
  passkeys: boolean;
  busy: boolean;
  onPasskeySignIn: () => void;
  onPasskeySignUp: () => void;
  onRequestLink: (email: string) => void;
  onUseLink: (link: string) => void;
}) {
  const { s } = useTheme();
  const [email, setEmail] = useState('');
  const [link, setLink] = useState('');
  const [advanced, setAdvanced] = useState(false);
  return <>
    <Section title="Sync">
      <Pill tone="muted" label="Off" />
      <Text style={s.secondary}>
        Without an account, Peanut Count never connects to a server. Your ledger works fully offline and stays on this iPhone.
      </Text>
      <Text style={s.secondary}>Sign in to sync across devices and to turn forwarded bank emails into entries.</Text>
    </Section>
    <View style={s.card}>
      {passkeys && <>
        <Button label="Sign in with a passkey" disabled={busy} onPress={onPasskeySignIn} />
        <Button variant="secondary" label="Create account with a passkey" disabled={busy} onPress={onPasskeySignUp} />
        <View style={s.divider} />
      </>}
      <Field label="Email" placeholder="you@example.com" value={email} onChangeText={setEmail}
        keyboardType="email-address" textContentType="emailAddress" autoComplete="email" />
      <Button variant={passkeys ? 'secondary' : 'primary'} label="Email me a sign-in link" disabled={busy || !/.+@.+\..+/.test(email)}
        onPress={() => onRequestLink(email)} />
      {pendingEmail && <>
        <Text style={s.footnote}>
          We sent a link to {pendingEmail}. Open it on this iPhone. If it opens in Safari instead, copy the link and paste it here.
        </Text>
        <Field label="Sign-in link" placeholder="https://…/v1/auth/magic/verify#token=…" value={link} onChangeText={setLink} keyboardType="url" />
        <Button variant="secondary" label="Sign in with this link" disabled={busy || !link.includes('#token=')} onPress={() => onUseLink(link)} />
      </>}
      <Button compact variant="plain" label={advanced ? 'Hide server' : 'Server'} onPress={() => setAdvanced(!advanced)} />
      {advanced && <Field label="Sync server" placeholder="https://ledger.example.com" value={server} onChangeText={setServer}
        keyboardType="url" textContentType="URL" hint="Passkeys work only with the server this app was built for." />}
    </View>
  </>;
}

export interface RemoteSection {
  inboundAddress: string | null;
  settings: Settings | null;
  confirmations: GmailConfirmation[];
  // Shown instead of the email settings when the server does not have them (yet).
  note: string | null;
  // The inbox has more pages, which may hold more confirmations.
  more: boolean;
}

export function SettingsScreen(props: {
  session: Session | null;
  statusLine: string;
  server: string;
  setServer: (value: string) => void;
  pendingEmail: string | null;
  passkeys: boolean;
  remote: RemoteSection;
  banner: ReactElement | null;
  busy: boolean;
  syncing: boolean;
  onPasskeySignIn: () => void;
  onPasskeySignUp: () => void;
  onRequestLink: (email: string) => void;
  onUseLink: (link: string) => void;
  onSync?: () => void;
  onAddPasskey: () => void;
  onSignOut: () => void;
  onCopy: (text: string) => void;
  onRotate: () => void;
  onOpenLink: (url: string) => void;
  onAutoMerge: (enabled: boolean) => void;
  onSenders: (senders: string[]) => void;
  onHints: (hints: AccountHint[]) => void;
  onRules: (rules: CategoryRule[]) => void;
  onConfirmationDone: (confirmation: GmailConfirmation) => void;
  onMoreConfirmations: () => void;
  // Ledgers from before the op log.
  earlier: ReactElement | null;
}) {
  const { c, s } = useTheme();
  const { session, remote, busy } = props;
  const [sender, setSender] = useState('');
  const [hint, setHint] = useState<AccountHint>({ bank: '', card_last4: '', account: '' });
  const [rule, setRule] = useState({ match: '', account: '' });
  const settings = remote.settings;

  return <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
    <ScrollView contentContainerStyle={[s.content, { paddingTop: 8 }]} keyboardShouldPersistTaps="handled">
      <Text style={s.largeTitle} accessibilityRole="header">Settings</Text>
      <Section title="Storage">
        <Text style={s.headline}>Encrypted on this iPhone</Text>
        <Text style={s.secondary}>
          Your ledger is kept in an AES-256 encrypted database. Its key is generated on this iPhone and stored in the iOS Keychain.
        </Text>
      </Section>

      {props.banner}

      {session ? <>
        <Section title="Signed in">
          <View style={{ gap: 2 }}>
            <Text style={s.headline}>{session.email ?? 'Passkey account'}</Text>
            <Text style={s.secondary}>{session.server.replace(/^https?:\/\//, '')}</Text>
          </View>
          <Text style={s.footnote}>{props.statusLine}</Text>
        </Section>
        <Button variant="secondary" label="Sync now" loading={props.syncing} disabled={busy || props.syncing || !props.onSync} onPress={props.onSync} />
        {props.passkeys && <Button variant="plain" label="Add a passkey" disabled={busy} onPress={props.onAddPasskey} />}

        <Section title="Forward bank emails">
          {remote.inboundAddress ? <>
            <Text style={s.secondary}>Forward card and bank alerts to this address, or set up a forwarding rule in your mail app.</Text>
            <Text selectable style={[s.body, { fontWeight: '600' }]} accessibilityLabel={`Inbound address ${remote.inboundAddress}`}>{remote.inboundAddress}</Text>
            <View style={[s.row, { gap: 8 }]}>
              <Button compact variant="secondary" label="Copy address" onPress={() => props.onCopy(remote.inboundAddress!)} />
              <Button compact variant="plain" label="New address" disabled={busy} onPress={props.onRotate} />
            </View>
          </> : <Text style={s.secondary}>Loading the inbound address…</Text>}
          {remote.confirmations.map((confirmation) => <View key={confirmation.fingerprint} style={{ gap: 8 }}>
            <View style={s.divider} />
            <Text style={s.headline}>Gmail forwarding confirmation</Text>
            {confirmation.code && <Text selectable style={[s.statValue, { fontSize: 20 }]}>{confirmation.code}</Text>}
            <View style={[s.row, { gap: 8 }]}>
              {confirmation.code && <Button compact variant="secondary" label="Copy code" onPress={() => props.onCopy(confirmation.code!)} />}
              {confirmation.link && <Button compact variant="secondary" label="Open confirmation link" onPress={() => props.onOpenLink(confirmation.link!)} />}
            </View>
            <Text style={s.footnote}>Enter the code in Gmail’s forwarding settings, or open the link to allow forwarding.</Text>
            <Button compact variant="plain" label="Done" disabled={busy} onPress={() => props.onConfirmationDone(confirmation)} />
          </View>)}
          {remote.more && <Button compact variant="plain" label="Check for more forwarding confirmations" disabled={busy} onPress={props.onMoreConfirmations} />}
        </Section>

        {remote.note && <Banner text={remote.note} />}
        {settings && <>
          <Section title="Matching">
            <View style={[s.row, { justifyContent: 'space-between' }]}>
              <Text style={[s.body, { flex: 1 }]}>Merge matching emails automatically</Text>
              <Switch value={settings.auto_merge} trackColor={{ true: c.accent }} accessibilityLabel="Merge matching emails automatically"
                disabled={busy} onValueChange={props.onAutoMerge} />
            </View>
            <Text style={s.footnote}>Only when exactly one entry matches the amount, date and merchant. Each merge appears in Activity with Undo.</Text>
          </Section>

          <Section title="Bank senders">
            <Text style={s.footnote}>Mail forwarded automatically is accepted from these domains when it passes DKIM.</Text>
            {settings.allowed_senders.map((domain) => <Item key={domain} text={domain} disabled={busy}
              onRemove={() => props.onSenders(settings.allowed_senders.filter((value) => value !== domain))} />)}
            <Field placeholder="alerts.bank.example" value={sender} onChangeText={setSender} keyboardType="url" />
            <Button compact variant="secondary" label="Add sender" disabled={busy || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(sender.trim())}
              onPress={() => { Keyboard.dismiss(); props.onSenders([...settings.allowed_senders, sender.trim().toLowerCase()]); setSender(''); }} />
          </Section>

          <Section title="Cards and accounts">
            <Text style={s.footnote}>Which account an email’s card belongs to.</Text>
            {settings.account_hints.map((item) => <Item key={`${item.bank}:${item.card_last4}`} text={`${item.bank} ···${item.card_last4}`}
              detail={item.account} disabled={busy}
              onRemove={() => props.onHints(settings.account_hints.filter((value) => value !== item))} />)}
            <View style={[s.row, { alignItems: 'flex-start' }]}>
              <Field style={{ flex: 1 }} placeholder="Bank" value={hint.bank} onChangeText={(bank) => setHint({ ...hint, bank })} />
              <Field style={{ width: 96 }} placeholder="Last 4" value={hint.card_last4} keyboardType="number-pad" maxLength={4}
                onChangeText={(card_last4) => setHint({ ...hint, card_last4 })} />
            </View>
            <Field placeholder="Liabilities:Card" value={hint.account} onChangeText={(account) => setHint({ ...hint, account })} />
            <Button compact variant="secondary" label="Add card" disabled={busy || !hint.bank.trim() || !/^\d{4}$/.test(hint.card_last4) || !isAccount(hint.account.trim())}
              onPress={() => {
                Keyboard.dismiss();
                props.onHints([...settings.account_hints, { bank: hint.bank.trim(), card_last4: hint.card_last4, account: hint.account.trim() }]);
                setHint({ bank: '', card_last4: '', account: '' });
              }} />
          </Section>

          <Section title="Category rules">
            <Text style={s.footnote}>Merchants containing this text get this category. Earlier rules win.</Text>
            {settings.category_rules.map((item) => <Item key={item.id} text={item.match} detail={item.account} disabled={busy}
              onRemove={() => props.onRules(settings.category_rules.filter((value) => value.id !== item.id))} />)}
            <Field placeholder="Merchant text, e.g. GRAB" value={rule.match} onChangeText={(match) => setRule({ ...rule, match })} autoCapitalize="characters" />
            <Field placeholder="Expenses:Transport" value={rule.account} onChangeText={(account) => setRule({ ...rule, account })} />
            <Button compact variant="secondary" label="Add rule" disabled={busy || !rule.match.trim() || !isAccount(rule.account.trim())}
              onPress={() => {
                Keyboard.dismiss();
                const priority = settings.category_rules.reduce((max, item) => Math.max(max, item.priority), 0) + 1;
                props.onRules([...settings.category_rules, { id: `${Date.now()}`, priority, match: rule.match.trim(), account: rule.account.trim() }]);
                setRule({ match: '', account: '' });
              }} />
          </Section>
        </>}
        <Button variant="destructive" label="Sign out" disabled={busy} onPress={props.onSignOut} />
      </> : <SignIn server={props.server} setServer={props.setServer} pendingEmail={props.pendingEmail} passkeys={props.passkeys} busy={busy}
        onPasskeySignIn={props.onPasskeySignIn} onPasskeySignUp={props.onPasskeySignUp} onRequestLink={props.onRequestLink} onUseLink={props.onUseLink} />}
      {props.earlier}
      <Text style={[s.footnote, { color: c.faint, textAlign: 'center' }]}>PDF statements are read on-device and are never uploaded.</Text>
    </ScrollView>
  </KeyboardAvoidingView>;
}
