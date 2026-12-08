'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Panel } from '@/components/ui/Panel';
import { formatSouthAfricanNumber } from '@propvault/utils';

// TD-99 (migration 238): a rental agreement recorded for billing WITHOUT a signed lease. Shows the
// distinctions the client asked for -- billing authorisation, billing start, recurring rent invoicing
// and the signed-lease paperwork -- and lets an authorised user switch recurring rent on/off and
// record the paperwork once it arrives. Utility and other recoverable invoices use the ordinary
// invoice screens; nothing here creates an invoice or contacts the tenant.

export interface RentalAgreementView {
  leaseId: string;
  billingStartsOn: string;
  billingAuthorisedAt: string | null;
  paperworkStatus: 'pending' | 'on_file' | null;
  recurringRentInvoicing: boolean;
  rentTrackingStartDate: string | null;
  rentAmount: number;
  rentAmountExclVat: number | null;
  rentVatPercent: number | null;
  /** Other unit rows of the same agreement (rent sits on the primary row). */
  siblings: Array<{ leaseId: string; unitLabel: string; carriesRent: boolean }>;
}

const rand = (n: number | null) =>
  n === null
    ? '—'
    : `R ${formatSouthAfricanNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const inputClass =
  'mt-1 block w-full rounded-md border border-light-border bg-transparent px-3 py-2 text-sm text-light-textPrimary dark:border-dark-border dark:text-dark-textPrimary';

export function RentalAgreementPanel({
  agreement,
  canManageBilling,
  canEdit,
}: {
  agreement: RentalAgreementView;
  /** Operations AND finance rights on the property. */
  canManageBilling: boolean;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rentForm, setRentForm] = useState(false);
  const [rentFrom, setRentFrom] = useState('');
  const [vat, setVat] = useState<'' | '0' | '15'>('');
  const [paperForm, setPaperForm] = useState(false);
  const [note, setNote] = useState('');

  const carriesRent = (agreement.rentAmountExclVat ?? 0) > 0;
  const primary = agreement.siblings.find((s) => s.carriesRent);

  async function call(url: string, method: string, body: unknown) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error?.message ?? 'Something went wrong.');
      setRentForm(false);
      setPaperForm(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  function submitRent(e: FormEvent) {
    e.preventDefault();
    if (!rentFrom) {
      setError('Choose the month recurring rent invoicing starts.');
      return;
    }
    void call(`/api/v1/leases/${agreement.leaseId}/rent-invoicing`, 'PATCH', {
      from: `${rentFrom}-01`,
      rentVatPercent: vat === '' ? null : Number(vat),
    });
  }

  function submitPaperwork(e: FormEvent) {
    e.preventDefault();
    if (!note.trim()) {
      setError('Say where the signed copy is kept (or upload it under Documents first).');
      return;
    }
    void call(`/api/v1/leases/${agreement.leaseId}/paperwork`, 'POST', { note: note.trim() });
  }

  return (
    <Panel title="Rental agreement (no signed lease)" bodyClassName="p-4 space-y-3">
      <p className="text-xs text-light-textSecondary dark:text-dark-textSecondary">
        Recorded so this tenant can be billed before a signed lease exists. Invoices for
        electricity, water and other recoverable charges use the normal invoice screens.
      </p>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-light-textMuted dark:text-dark-textMuted">Billing starts</dt>
          <dd>{agreement.billingStartsOn}</dd>
        </div>
        <div>
          <dt className="text-light-textMuted dark:text-dark-textMuted">Billing authorised</dt>
          <dd>
            {agreement.billingAuthorisedAt ? agreement.billingAuthorisedAt.slice(0, 10) : '—'}
          </dd>
        </div>
        <div>
          <dt className="text-light-textMuted dark:text-dark-textMuted">Signed lease</dt>
          <dd>{agreement.paperworkStatus === 'on_file' ? 'On file' : 'Not yet received'}</dd>
        </div>
        <div>
          <dt className="text-light-textMuted dark:text-dark-textMuted">Agreed rent</dt>
          <dd className="tabular-nums">
            {carriesRent
              ? `${rand(agreement.rentAmountExclVat)} excl. VAT · ${
                  agreement.rentVatPercent === null
                    ? 'VAT not specified'
                    : `${agreement.rentVatPercent}% VAT → ${rand(agreement.rentAmount)}`
                }`
              : primary
                ? `Included in the rent on ${primary.unitLabel}`
                : 'No rent on this unit'}
          </dd>
        </div>
        <div>
          <dt className="text-light-textMuted dark:text-dark-textMuted">
            Recurring rent invoicing
          </dt>
          <dd>
            {agreement.recurringRentInvoicing && carriesRent
              ? `On from ${agreement.rentTrackingStartDate ?? agreement.billingStartsOn}`
              : 'Off — rent is not invoiced automatically'}
          </dd>
        </div>
        {agreement.siblings.length > 0 ? (
          <div>
            <dt className="text-light-textMuted dark:text-dark-textMuted">Also covers</dt>
            <dd>
              {agreement.siblings.map((s, i) => (
                <span key={s.leaseId}>
                  {i > 0 ? ', ' : ''}
                  <Link
                    href={`/leases/${s.leaseId}`}
                    className="text-light-accent hover:underline dark:text-dark-accent"
                  >
                    {s.unitLabel}
                  </Link>
                </span>
              ))}
            </dd>
          </div>
        ) : null}
      </dl>
      {error ? <p className="text-xs text-light-danger dark:text-dark-danger">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        {canManageBilling && carriesRent && !rentForm ? (
          agreement.recurringRentInvoicing ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Stop invoicing rent automatically for this agreement?')) {
                  void call(`/api/v1/leases/${agreement.leaseId}/rent-invoicing`, 'PATCH', {
                    from: null,
                  });
                }
              }}
            >
              Switch off recurring rent
            </Button>
          ) : (
            <Button size="sm" disabled={busy} onClick={() => setRentForm(true)}>
              Switch on recurring rent
            </Button>
          )
        ) : null}
        {canEdit && agreement.paperworkStatus !== 'on_file' && !paperForm ? (
          <Button size="sm" disabled={busy} onClick={() => setPaperForm(true)}>
            Record signed lease received
          </Button>
        ) : null}
      </div>
      {rentForm ? (
        <form
          onSubmit={submitRent}
          aria-label="Recurring rent"
          className="grid gap-3 sm:grid-cols-3"
        >
          <label className="block text-xs font-medium">
            From (month)
            <input
              type="month"
              value={rentFrom}
              onChange={(e) => setRentFrom(e.target.value)}
              className={inputClass}
            />
          </label>
          <label className="block text-xs font-medium">
            VAT on rent
            <select
              value={vat}
              onChange={(e) => setVat(e.target.value as '' | '0' | '15')}
              className={inputClass}
            >
              <option value="">
                {agreement.rentVatPercent === null
                  ? 'Choose…'
                  : `As recorded (${agreement.rentVatPercent}%)`}
              </option>
              <option value="0">No VAT</option>
              <option value="15">15% VAT</option>
            </select>
          </label>
          <div className="flex items-end gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={busy}>
              Switch on
            </Button>
            <Button type="button" size="sm" onClick={() => setRentForm(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      {paperForm ? (
        <form onSubmit={submitPaperwork} aria-label="Signed lease" className="space-y-2">
          <label className="block text-xs font-medium">
            Where is the signed copy kept?
            <input
              value={note}
              maxLength={500}
              onChange={(e) => setNote(e.target.value)}
              placeholder="For example: signed copy in the office file"
              className={inputClass}
            />
          </label>
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={busy}>
              Save
            </Button>
            <Button type="button" size="sm" onClick={() => setPaperForm(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
    </Panel>
  );
}
