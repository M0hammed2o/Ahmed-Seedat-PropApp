'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, parseAmount, sendJson } from '@/components/cemetery/formBits';
import { formatDate, formatZar } from '@/lib/cemetery/terms';
import {
  CONTACT_CHANNELS,
  CONTACT_OUTCOMES,
  OUTCOME_LABEL,
  type ArrearsRow,
} from '@/lib/cemetery/collections';

/** Prioritised follow-up list with an inline contact log (migration 202). */
export function CallList({ rows, canLog }: { rows: ArrearsRow[]; canLog: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  if (rows.length === 0)
    return <p className="px-5 py-6 text-sm text-muted-foreground">Nobody is in arrears.</p>;
  return (
    <ul className="divide-y divide-border">
      {rows.map((r) => (
        <li key={r.purchaser_id} className="px-5 py-3 text-xs" data-testid="arrears-row">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <Link
                href={`/cemetery/purchasers/${r.purchaser_id}`}
                className="text-sm font-semibold underline"
              >
                {r.full_name}
              </Link>
              <p className="text-muted-foreground">
                {r.phone_e164 ? (
                  <a className="underline" href={`tel:${r.phone_e164}`}>
                    {r.phone_e164}
                  </a>
                ) : (
                  'No phone on record'
                )}{' '}
                · {r.overdue_invoices} overdue invoice{r.overdue_invoices === 1 ? '' : 's'} · oldest
                due {formatDate(r.oldest_due)} ({r.days_overdue} days)
              </p>
              <p className="text-muted-foreground">
                {r.last_contact_at
                  ? `Last contact ${formatDate(r.last_contact_at)}: ${OUTCOME_LABEL[r.last_outcome as keyof typeof OUTCOME_LABEL] ?? r.last_outcome}`
                  : 'Not contacted yet'}
                {r.promise_date
                  ? ` · promise ${formatDate(r.promise_date)} (${r.promise_status})`
                  : ''}
                {r.has_arrangement ? ' · instalment arrangement' : ''}
              </p>
            </div>
            <div className="text-right">
              <p className="text-sm font-semibold">{formatZar(r.overdue_total, { cents: true })}</p>
              <p className="text-muted-foreground">
                maintenance {formatZar(r.maintenance_overdue, { cents: true })}
              </p>
              <p className="text-muted-foreground">
                {r.priority > 0 ? `priority ${Math.round(r.priority)}` : 'parked'}
              </p>
              {canLog ? (
                <button
                  type="button"
                  className="mt-1 text-xs font-medium text-primary underline"
                  onClick={() => setOpen(open === r.purchaser_id ? null : r.purchaser_id)}
                >
                  Log contact
                </button>
              ) : null}
            </div>
          </div>
          {open === r.purchaser_id ? (
            <ContactForm purchaserId={r.purchaser_id} onDone={() => setOpen(null)} />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function ContactForm({ purchaserId, onDone }: { purchaserId: string; onDone: () => void }) {
  const router = useRouter();
  const [channel, setChannel] = useState<(typeof CONTACT_CHANNELS)[number]>('phone');
  const [outcome, setOutcome] = useState<(typeof CONTACT_OUTCOMES)[number]>('reached');
  const [promiseDate, setPromiseDate] = useState('');
  const [promiseAmount, setPromiseAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const promise = outcome === 'promise_to_pay';

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await sendJson('/api/v1/cemetery/collections/contacts', 'POST', {
      purchaserId,
      channel,
      outcome,
      promiseDate: promise ? promiseDate : null,
      promiseAmount: promise && promiseAmount ? parseAmount(promiseAmount) : null,
      notes: notes || null,
    });
    setBusy(false);
    if (!res.ok) return setError(res.message);
    onDone();
    router.refresh();
  }

  return (
    <form
      onSubmit={submit}
      className="mt-3 grid gap-3 rounded-lg border border-border bg-surface p-3 sm:grid-cols-5"
    >
      <ErrorBox message={error} />
      <Field label="How">
        <select
          value={channel}
          onChange={(e) => setChannel(e.target.value as typeof channel)}
          className={inputClass}
        >
          {CONTACT_CHANNELS.map((c) => (
            <option key={c} value={c}>
              {c.replace('_', ' ')}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Outcome">
        <select
          value={outcome}
          onChange={(e) => setOutcome(e.target.value as typeof outcome)}
          className={inputClass}
        >
          {CONTACT_OUTCOMES.map((o) => (
            <option key={o} value={o}>
              {OUTCOME_LABEL[o]}
            </option>
          ))}
        </select>
      </Field>
      {promise ? (
        <>
          <Field label="Will pay by">
            <input
              type="date"
              required
              value={promiseDate}
              onChange={(e) => setPromiseDate(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="Amount (R, optional)">
            <input
              value={promiseAmount}
              onChange={(e) => setPromiseAmount(e.target.value)}
              className={inputClass}
              inputMode="decimal"
            />
          </Field>
        </>
      ) : null}
      <Field label="Notes" className={promise ? '' : 'sm:col-span-3'}>
        <input
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          className={inputClass}
          maxLength={1000}
        />
      </Field>
      <div className="sm:col-span-5">
        <Button type="submit" size="sm" variant="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save contact'}
        </Button>
      </div>
    </form>
  );
}
