'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';

// Bank reconciliation forms (migration 196). Nothing is recorded as paid until staff confirm a match.

export function BankAccountForm() {
  const router = useRouter();
  const [label, setLabel] = useState('');
  const [bank, setBank] = useState('fnb');
  const [last4, setLast4] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        const r = await sendJson('/api/v1/cemetery/bank-accounts', 'POST', {
          label,
          bank,
          accountLast4: last4 || null,
        });
        if (!r.ok) return setError(r.message);
        setLabel('');
        setLast4('');
        router.refresh();
      }}
      className="flex flex-wrap items-end gap-2"
    >
      <ErrorBox message={error} />
      <Field label="Account label">
        <input
          required
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Field label="Bank">
        <select value={bank} onChange={(e) => setBank(e.target.value)} className={inputClass}>
          <option value="fnb">FNB</option>
          <option value="absa">Absa</option>
          <option value="standard_bank">Standard Bank</option>
          <option value="nedbank">Nedbank</option>
          <option value="capitec">Capitec</option>
          <option value="other">Other</option>
        </select>
      </Field>
      <Field label="Last 4 digits (optional)">
        <input
          inputMode="numeric"
          maxLength={4}
          value={last4}
          onChange={(e) => setLast4(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Button type="submit" size="sm">
        Add account
      </Button>
    </form>
  );
}

export function StatementUploadForm({ accounts }: { accounts: { id: string; label: string }[] }) {
  const router = useRouter();
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file) return;
    setError(null);
    setMessage(null);
    setBusy(true);
    const form = new FormData();
    form.set('file', file);
    form.set('bankAccountId', accountId);
    try {
      const res = await fetch('/api/v1/cemetery/bank-imports', { method: 'POST', body: form });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) setError(json.error?.message ?? 'Import failed.');
      else {
        const i = json.import as { rows_new: number; rows_skipped: number };
        setMessage(
          `${i.rows_new} new line(s) imported, ${i.rows_skipped} already known.${
            json.parseErrors?.length ? ` ${json.parseErrors.length} line(s) could not be read.` : ''
          }`,
        );
        router.refresh();
      }
    } catch {
      setError('Import failed. Check your connection and try again.');
    }
    setBusy(false);
  }
  if (!accounts.length)
    return <p className="text-sm text-muted-foreground">Add a bank account first.</p>;
  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      {message ? <p className="text-xs text-success">{message}</p> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Account">
          <select
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            className={inputClass}
          >
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Statement export (CSV or OFX)">
          <input
            type="file"
            required
            accept=".csv,.ofx,.qfx,text/csv"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className={inputClass}
          />
        </Field>
      </div>
      <Button type="submit" size="sm" disabled={busy}>
        {busy ? 'Importing…' : 'Import statement'}
      </Button>
    </form>
  );
}

export function BankLineActions({
  txId,
  amount,
  suggestedPurchaserId,
  holders,
}: {
  txId: string;
  amount: number;
  suggestedPurchaserId: string | null;
  holders: { id: string; full_name: string }[];
}) {
  const router = useRouter();
  const [purchaserId, setPurchaserId] = useState(suggestedPurchaserId ?? '');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function act(body: Record<string, unknown>) {
    setError(null);
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/bank-transactions/${txId}`, 'POST', body);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    router.refresh();
  }
  return (
    <div className="flex flex-wrap items-end gap-2">
      <ErrorBox message={error} />
      {amount > 0 ? (
        <>
          <select
            value={purchaserId}
            onChange={(e) => setPurchaserId(e.target.value)}
            className="rounded border border-border bg-transparent px-2 py-1 text-xs"
          >
            <option value="">Who paid?</option>
            {holders.map((h) => (
              <option key={h.id} value={h.id}>
                {h.full_name}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            disabled={busy || !purchaserId}
            onClick={() => act({ action: 'confirm', purchaserId })}
          >
            Record payment
          </Button>
        </>
      ) : null}
      <input
        placeholder="Reason to ignore"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        className="rounded border border-border bg-transparent px-2 py-1 text-xs"
      />
      <Button
        size="sm"
        variant="secondary"
        disabled={busy || reason.trim().length < 3}
        onClick={() => act({ action: 'ignore', reason })}
      >
        Ignore
      </Button>
    </div>
  );
}
