'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import {
  ErrorBox,
  Field,
  inputClass,
  parseAmount,
  sendJson,
  todayIso,
} from '@/components/cemetery/formBits';
import { PAYMENT_METHODS, PAYMENT_METHOD_LABEL, formatZar } from '@/lib/cemetery/terms';

// Client forms for the cemetery ledger (migration 193). The database enforces every rule.

type FieldErrors = Record<string, string[]>;
type Holder = { id: string; full_name: string };
type BookOption = {
  id: string;
  name: string;
  items: { code: string; name: string; basis: string }[];
  packages: { code: string; name: string }[];
};

// Bank-statement payments are recorded from the reconciliation screen (they must cite an imported bank line).
const EVIDENCE: [string, string][] = [
  ['proof_of_payment', 'Proof of payment (uploaded document)'],
  ['cash_receipt', 'Cash receipt / cash book'],
  ['card_slip', 'Card machine slip'],
  ['provider_reference', 'Payment provider reference'],
];

function newKey() {
  return `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Issue an invoice from the active price book. */
export function InvoiceFromQuoteForm({
  holders,
  books,
}: {
  holders: Holder[];
  books: BookOption[];
}) {
  const router = useRouter();
  const [purchaserId, setPurchaserId] = useState('');
  const [bookId, setBookId] = useState(books[0]?.id ?? '');
  const [qty, setQty] = useState<Record<string, string>>({});
  const [pkgs, setPkgs] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const [key, setKey] = useState(newKey);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const book = useMemo(() => books.find((b) => b.id === bookId), [books, bookId]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const r = await sendJson<{ invoice: { id: string } }>('/api/v1/cemetery/invoices', 'POST', {
      mode: 'quote',
      purchaserId,
      priceBookId: bookId,
      selection: {
        items: Object.entries(qty)
          .filter(([, v]) => parseAmount(v) > 0)
          .map(([code, v]) => ({ code, quantity: parseAmount(v) })),
        packages: pkgs.map((code) => ({ code, optional: [] })),
      },
      notes: notes || null,
      idempotencyKey: key,
    });
    setBusy(false);
    if (!r.ok || !r.data) return setError(r.message);
    setKey(newKey());
    router.push(`/cemetery/finance/invoices/${r.data.invoice.id}`);
  }

  if (books.length === 0)
    return <p className="text-sm text-muted-foreground">Activate a price book first.</p>;
  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Bill to">
          <select
            required
            value={purchaserId}
            onChange={(e) => setPurchaserId(e.target.value)}
            className={inputClass}
          >
            <option value="">Choose…</option>
            {holders.map((h) => (
              <option key={h.id} value={h.id}>
                {h.full_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Price book">
          <select value={bookId} onChange={(e) => setBookId(e.target.value)} className={inputClass}>
            {books.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {book?.packages.length ? (
        <div className="flex flex-wrap gap-3 text-xs">
          {book.packages.map((p) => (
            <label key={p.code} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={pkgs.includes(p.code)}
                onChange={(e) =>
                  setPkgs((s) =>
                    e.target.checked ? [...s, p.code] : s.filter((c) => c !== p.code),
                  )
                }
              />
              Package {p.code} · {p.name}
            </label>
          ))}
        </div>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-3">
        {book?.items.map((i) => (
          <Field key={i.code} label={`${i.code} · ${i.name}`}>
            <input
              inputMode="decimal"
              placeholder="qty"
              value={qty[i.code] ?? ''}
              onChange={(e) => setQty((q) => ({ ...q, [i.code]: e.target.value }))}
              className={inputClass}
            />
          </Field>
        ))}
      </div>
      <Field label="Notes on the invoice (optional)">
        <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputClass} />
      </Field>
      <Button type="submit" size="sm" disabled={busy || !purchaserId}>
        {busy ? 'Issuing…' : 'Issue invoice'}
      </Button>
    </form>
  );
}

/** Manual charge (exceptions only; reason required). */
export function ManualInvoiceForm({ holders }: { holders: Holder[] }) {
  const router = useRouter();
  const [purchaserId, setPurchaserId] = useState('');
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [tax, setTax] = useState('standard');
  const [reason, setReason] = useState('');
  const [key, setKey] = useState(newKey);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    setBusy(true);
    const r = await sendJson<{ invoice: { id: string } }>('/api/v1/cemetery/invoices', 'POST', {
      mode: 'manual',
      purchaserId,
      lines: [{ description, amount: parseAmount(amount), quantity: 1, taxTreatment: tax }],
      reason,
      idempotencyKey: key,
    });
    setBusy(false);
    if (!r.ok || !r.data) {
      setError(r.message);
      setFieldErrors(r.fieldErrors);
      return;
    }
    setKey(newKey());
    router.push(`/cemetery/finance/invoices/${r.data.invoice.id}`);
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Bill to">
          <select
            required
            value={purchaserId}
            onChange={(e) => setPurchaserId(e.target.value)}
            className={inputClass}
          >
            <option value="">Choose…</option>
            {holders.map((h) => (
              <option key={h.id} value={h.id}>
                {h.full_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Charge description">
          <input
            required
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Amount (ZAR)">
          <input
            required
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="VAT treatment">
          <select value={tax} onChange={(e) => setTax(e.target.value)} className={inputClass}>
            <option value="standard">Standard</option>
            <option value="zero_rated">Zero-rated</option>
            <option value="exempt">Exempt</option>
          </select>
        </Field>
        <Field
          label="Reason (kept in the audit trail)"
          error={fieldErrors.reason}
          className="sm:col-span-2"
        >
          <input
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={inputClass}
          />
        </Field>
      </div>
      <Button type="submit" size="sm" disabled={busy || !purchaserId}>
        {busy ? 'Issuing…' : 'Issue manual charge'}
      </Button>
    </form>
  );
}

/** Record money already received, with evidence. */
export function LedgerPaymentForm({
  holders,
  defaultHolder,
  proofs = [],
}: {
  holders: Holder[];
  defaultHolder?: string;
  /** Uploaded, current proof-of-payment documents: { id, purchaserId, label }. */
  proofs?: { id: string; purchaserId: string | null; label: string }[];
}) {
  const router = useRouter();
  const [purchaserId, setPurchaserId] = useState(defaultHolder ?? '');
  const [amount, setAmount] = useState('');
  const [receivedOn, setReceivedOn] = useState(todayIso());
  const [method, setMethod] = useState('eft');
  const [evidenceType, setEvidenceType] = useState('proof_of_payment');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [reference, setReference] = useState('');
  const [key, setKey] = useState(newKey);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    setDone(null);
    setBusy(true);
    const r = await sendJson<{ payment: { receipt_number: string; unallocated: number } }>(
      '/api/v1/cemetery/payments',
      'POST',
      {
        purchaserId,
        amount: parseAmount(amount),
        receivedOn,
        method,
        evidenceType,
        evidenceRef,
        reference: reference || null,
        idempotencyKey: key,
      },
    );
    setBusy(false);
    if (!r.ok || !r.data) {
      setError(r.message);
      setFieldErrors(r.fieldErrors);
      return;
    }
    setKey(newKey());
    setDone(
      `Receipt ${r.data.payment.receipt_number} recorded${
        Number(r.data.payment.unallocated) > 0
          ? `; ${formatZar(Number(r.data.payment.unallocated), { cents: true })} kept as credit`
          : ''
      }.`,
    );
    setAmount('');
    setEvidenceRef('');
    setReference('');
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      {done ? <p className="text-xs text-success">{done}</p> : null}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Received from">
          <select
            required
            value={purchaserId}
            onChange={(e) => setPurchaserId(e.target.value)}
            className={inputClass}
          >
            <option value="">Choose…</option>
            {holders.map((h) => (
              <option key={h.id} value={h.id}>
                {h.full_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Amount (ZAR)" error={fieldErrors.amount}>
          <input
            required
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Date received" error={fieldErrors.receivedOn}>
          <input
            type="date"
            required
            max={todayIso()}
            value={receivedOn}
            onChange={(e) => setReceivedOn(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Method">
          <select value={method} onChange={(e) => setMethod(e.target.value)} className={inputClass}>
            {PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {PAYMENT_METHOD_LABEL[m]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Evidence">
          <select
            value={evidenceType}
            onChange={(e) => setEvidenceType(e.target.value)}
            className={inputClass}
          >
            {EVIDENCE.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        {evidenceType === 'proof_of_payment' ? (
          <Field
            label="Proof of payment"
            error={fieldErrors.evidenceRef}
            hint="Upload it on the sale page first (Documents → Proof of payment)"
          >
            <select
              required
              value={evidenceRef}
              onChange={(e) => setEvidenceRef(e.target.value)}
              className={inputClass}
            >
              <option value="">Choose the document…</option>
              {proofs
                .filter(
                  (d) => !purchaserId || d.purchaserId === purchaserId || d.purchaserId === null,
                )
                .map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.label}
                  </option>
                ))}
            </select>
          </Field>
        ) : (
          <Field
            label="Evidence details"
            error={fieldErrors.evidenceRef}
            hint="Receipt / slip / provider reference number (each can be used once)"
          >
            <input
              required
              value={evidenceRef}
              onChange={(e) => setEvidenceRef(e.target.value)}
              className={inputClass}
            />
          </Field>
        )}
        <Field label="Payer's reference (optional)">
          <input
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            className={inputClass}
          />
        </Field>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Allocated to the oldest open invoices first; anything extra stays as credit on the account.
      </p>
      <Button type="submit" size="sm" disabled={busy || !purchaserId}>
        {busy ? 'Recording…' : 'Record payment'}
      </Button>
    </form>
  );
}

/** Void / credit / instalment plan for one invoice. */
export function InvoiceActions({
  invoiceId,
  outstanding,
  canVoid,
}: {
  invoiceId: string;
  outstanding: number;
  canVoid: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<'none' | 'void' | 'credit' | 'plan'>('none');
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [deposit, setDeposit] = useState('0');
  const [instalments, setInstalments] = useState('6');
  const [frequency, setFrequency] = useState('monthly');
  const [firstDue, setFirstDue] = useState(todayIso());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const body =
      mode === 'void'
        ? { action: 'void', reason }
        : mode === 'credit'
          ? { action: 'credit', amount: parseAmount(amount), reason, idempotencyKey: newKey() }
          : {
              action: 'plan',
              deposit: parseAmount(deposit) || 0,
              instalments: Number(instalments),
              frequency,
              firstDue,
            };
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/invoices/${invoiceId}/actions`, 'POST', body);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setMode('none');
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {canVoid ? (
          <Button size="sm" variant="secondary" onClick={() => setMode('void')}>
            Void
          </Button>
        ) : null}
        {outstanding > 0 ? (
          <>
            <Button size="sm" variant="secondary" onClick={() => setMode('credit')}>
              Credit note
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setMode('plan')}>
              Instalment plan
            </Button>
          </>
        ) : null}
      </div>
      {mode !== 'none' ? (
        <form onSubmit={submit} className="space-y-3 rounded-lg border border-border p-3">
          <ErrorBox message={error} />
          {mode === 'credit' ? (
            <Field label={`Credit amount (up to ${formatZar(outstanding, { cents: true })})`}>
              <input
                required
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className={inputClass}
              />
            </Field>
          ) : null}
          {mode === 'plan' ? (
            <div className="grid gap-3 sm:grid-cols-4">
              <Field label="Deposit (ZAR)">
                <input
                  inputMode="decimal"
                  value={deposit}
                  onChange={(e) => setDeposit(e.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field label="Instalments">
                <input
                  inputMode="numeric"
                  value={instalments}
                  onChange={(e) => setInstalments(e.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field label="Frequency">
                <select
                  value={frequency}
                  onChange={(e) => setFrequency(e.target.value)}
                  className={inputClass}
                >
                  <option value="monthly">Monthly</option>
                  <option value="weekly">Weekly</option>
                </select>
              </Field>
              <Field label="First instalment due">
                <input
                  type="date"
                  value={firstDue}
                  onChange={(e) => setFirstDue(e.target.value)}
                  className={inputClass}
                />
              </Field>
            </div>
          ) : (
            <Field label="Reason (kept in the audit trail)">
              <input
                required
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className={inputClass}
              />
            </Field>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? 'Saving…' : 'Confirm'}
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => setMode('none')}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

/** Suspend / resume / end a maintenance plan, and run billing for a month. */
export function PlanStatusButtons({ planId, status }: { planId: string; status: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const set = async (next: string) => {
    if (next === 'ended' && !window.confirm('End this plan? It cannot be restarted.')) return;
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/maintenance-plans/${planId}`, 'PATCH', {
      status: next,
    });
    setBusy(false);
    if (!r.ok) window.alert(r.message ?? 'Could not change the plan.');
    router.refresh();
  };
  if (status === 'ended') return <span className="text-xs text-muted-foreground">Ended</span>;
  if (status === 'pending')
    return <span className="text-xs text-muted-foreground">Awaiting confirmation</span>;
  return (
    <span className="inline-flex gap-2 text-xs">
      <button
        type="button"
        disabled={busy}
        className="underline-offset-2 hover:underline"
        onClick={() => set(status === 'active' ? 'suspended' : 'active')}
      >
        {status === 'active' ? 'Suspend' : 'Resume'}
      </button>
      <button
        type="button"
        disabled={busy}
        className="text-destructive underline-offset-2 hover:underline"
        onClick={() => set('ended')}
      >
        End
      </button>
    </span>
  );
}

export function BillingRunButton() {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const period = `${todayIso().slice(0, 7)}-01`;
  return (
    <span className="inline-flex items-center gap-3">
      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const r = await sendJson<{ invoicesCreated: number }>(
            '/api/v1/cemetery/maintenance-plans/run',
            'POST',
            { period },
          );
          setBusy(false);
          setMessage(
            r.ok && r.data
              ? `${r.data.invoicesCreated} invoice(s) created for ${period.slice(0, 7)}.`
              : r.message,
          );
          router.refresh();
        }}
      >
        Run this month&apos;s maintenance billing
      </Button>
      {message ? <span className="text-xs text-muted-foreground">{message}</span> : null}
    </span>
  );
}
