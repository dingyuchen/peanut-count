import { useMemo, useState } from 'react';
import { KeyboardAvoidingView, Modal, ScrollView, Text, View } from 'react-native';
import { formProblems, type EntryForm } from '../entryForm';
import { isSourceAccount } from '../present';
import { Banner, Button, Chips, Field, NavBar, Segmented, useTheme } from '../ui';
import { BottomBar } from './Import';

export function EntrySheet({ visible, title, initial, accounts, confirmLabel, draftLabel, error, onCancel, onSave }: {
  visible: boolean;
  title: string;
  initial: EntryForm;
  accounts: readonly string[];
  // The primary button saves a confirmed entry; the optional second one a draft.
  confirmLabel: string;
  draftLabel?: string;
  error: string | null;
  onCancel: () => void;
  onSave: (form: EntryForm, flag: '*' | '!') => void;
}) {
  const { s } = useTheme();
  const [form, setForm] = useState(initial);
  const [touched, setTouched] = useState(false);
  const [opened, setOpened] = useState(initial);
  if (opened !== initial) {
    // A new entry or another draft: start from its values.
    setOpened(initial);
    setForm(initial);
    setTouched(false);
  }
  const update = (patch: Partial<EntryForm>) => setForm((previous) => ({ ...previous, ...patch }));
  const problems = formProblems(form);
  const ready = Object.keys(problems).length === 0;
  const show = (key: keyof EntryForm) => (touched || form[key] !== initial[key]) && problems[key];
  const categories = useMemo(() => accounts.filter((account) => !isSourceAccount(account)).slice(0, 6), [accounts]);
  const sources = useMemo(() => accounts.filter(isSourceAccount).slice(0, 4), [accounts]);
  const save = (flag: '*' | '!') => {
    setTouched(true);
    if (ready) onSave(form, flag);
  };

  return <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onCancel}>
    <View style={[s.screen, { paddingTop: 8 }]}>
      <NavBar left={<Button compact variant="plain" label="Cancel" onPress={onCancel} />} title={title} />
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={[s.content, { paddingTop: 12 }]} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive">
          <Segmented value={form.kind} onChange={(kind) => update({ kind })}
            options={[{ value: 'expense', label: 'Money out' }, { value: 'income', label: 'Money in' }]} />
          <View style={s.card}>
            <View style={[s.row, { alignItems: 'flex-start' }]}>
              <Field style={{ flex: 1 }} label="Amount" placeholder="0.00" value={form.amount} keyboardType="decimal-pad"
                onChangeText={(amount) => update({ amount: amount.replace(',', '.') })} invalid={!!show('amount')}
                hint={show('amount') || undefined} autoFocus={!initial.amount} />
              <Field style={{ width: 96 }} label="Currency" placeholder="SGD" value={form.currency} maxLength={24}
                autoCapitalize="characters" onChangeText={(currency) => update({ currency: currency.toUpperCase() })}
                invalid={!!show('currency')} />
            </View>
            <Field label="Payee" placeholder="Where the money went" value={form.payee} autoCapitalize="words"
              onChangeText={(payee) => update({ payee })} />
          </View>
          <View style={s.card}>
            <Field label="Category" placeholder="Expenses:Groceries" value={form.category}
              onChangeText={(category) => update({ category })} invalid={!!show('category')} hint={show('category') || undefined} />
            <Chips values={categories.filter((value) => value !== form.category)} onSelect={(category) => update({ category })} />
            <View style={s.divider} />
            <Field label={form.kind === 'expense' ? 'Paid from' : 'Paid into'} placeholder="Assets:Cash" value={form.source}
              onChangeText={(source) => update({ source })} invalid={!!show('source')} hint={show('source') || undefined} />
            <Chips values={sources.filter((value) => value !== form.source)} onSelect={(source) => update({ source })} />
            <View style={s.divider} />
            <Field label="Date" placeholder="YYYY-MM-DD" value={form.date} keyboardType="numbers-and-punctuation"
              onChangeText={(date) => update({ date })} invalid={!!show('date')} hint={show('date') || undefined} />
          </View>
          <Text style={s.footnote}>Saved on this iPhone at once. New accounts are opened for you.</Text>
          {error && <Banner tone="error" text={error} />}
        </ScrollView>
        <BottomBar>
          <Button label={confirmLabel} disabled={touched && !ready} onPress={() => save('*')} />
          {draftLabel && <Button variant="secondary" label={draftLabel} disabled={touched && !ready} onPress={() => save('!')} />}
        </BottomBar>
      </KeyboardAvoidingView>
    </View>
  </Modal>;
}
