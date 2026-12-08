'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Panel } from '@/components/ui/Panel';
import { formatSouthAfricanNumber } from '@propvault/utils';

// Occupancy without a lease (migration 233) on the unit page. Shows who occupies the unit when no
// lease governs it, and lets an authorised user confirm a staged occupancy, mark the paperwork as
// received, end it, or record an existing tenant as occupying the unit. Recording an occupancy never
// bills anyone. Billing starts only when a user with operations AND finance rights sets up billing for a
// VERIFIED occupancy (TD-99, migration 238): that records a rental agreement without a signed lease,
// with a billing start date they confirm, and hands over to the lease page. "Record the lease" remains
// the path when a signed lease exists.

export interface UnitOccupancyView {
  id: string;
  tenantId: string;
  tenantName: string;
  status: 'pending_verification' | 'occupied' | 'ended' | 'superseded_by_lease';
  leasePaperwork: 'pending' | 'on_file' | 'not_applicable';
  agreedRent: number | null;
  rentVatPercent: number | null;
  occupiedSince: string | null;
  declaredDepositHeld: number | null;
  notes: string | null;
  source: string;
  sourceReference: string | null;
  units: Array<{ id: string; label: string; released: boolean }>;
}

const PAPERWORK_LABEL = {
  pending: 'Lease documentation pending',
  on_file: 'Lease documentation on file',
  not_applicable: 'No written lease',
} as const;

const rand = (n: number | null) =>
  n === null
    ? '—'
    : `R ${formatSouthAfricanNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const vatLabel = (v: number | null) =>
  v === null ? 'VAT not specified' : v === 0 ? 'No VAT' : `${v}% VAT`;

async function post(url: string, body?: unknown, method = 'POST') {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new Error(json.error?.message ?? 'Something went wrong.');
  }
}

export function UnitOccupancyPanel({
  propertyId,
  unitId,
  occupancy,
  hasActiveLease,
  canEdit,
  tenants,
  freeUnits,
  canSetUpBilling = false,
}: {
  propertyId: string;
  unitId: string;
  occupancy: UnitOccupancyView | null;
  hasActiveLease: boolean;
  canEdit: boolean;
  tenants: Array<{ id: string; fullName: string }>;
  freeUnits: Array<{ id: string; label: string }>;
  /** Operations AND finance rights on this property (create_rental_agreement_from_occupancy re-checks). */
  canSetUpBilling?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [tenantId, setTenantId] = useState('');
  const [rent, setRent] = useState('');
  const [vat, setVat] = useState<'' | '0' | '15'>('');
  const [since, setSince] = useState('');
  const [extra, setExtra] = useState<string[]>([]);
  const [showBilling, setShowBilling] = useState(false);
  // Keyboard users: opening the billing form moves focus into it; Escape or Cancel closes it and
  // returns focus to the button that opened it (the button is replaced by the form while it is open).
  const billingStartRef = useRef<HTMLInputElement>(null);
  const returnFocusToBillingButton = useRef(false);
  useEffect(() => {
    if (showBilling) {
      billingStartRef.current?.focus();
    } else if (returnFocusToBillingButton.current) {
      returnFocusToBillingButton.current = false;
      document.getElementById(BILLING_BUTTON_ID)?.focus();
    }
  }, [showBilling]);
  const cancelBilling = () => {
    returnFocusToBillingButton.current = true;
    setShowBilling(false);
  };
  const [billingStart, setBillingStart] = useState('');
  const [rentOn, setRentOn] = useState(false);
  const [rentFrom, setRentFrom] = useState('');
  const [billingVat, setBillingVat] = useState<'' | '0' | '15'>('');

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  async function submitRecord(e: FormEvent) {
    e.preventDefault();
    if (!tenantId) {
      setError('Choose the tenant who occupies this unit.');
      return;
    }
    await run(async () => {
      await post('/api/v1/occupancies', {
        unitIds: [unitId, ...extra],
        tenantId,
        agreedRent: rent === '' ? null : Number(rent),
        rentVatPercent: vat === '' ? null : Number(vat),
        occupiedSince: since || null,
        leasePaperwork: 'pending',
      });
      setShowForm(false);
    });
  }

  if (hasActiveLease && !occupancy) return null;

  if (!occupancy) {
    if (!canEdit) return null;
    return (
      <Panel title="Occupancy" bodyClassName="p-4 space-y-3">
        <p className="text-sm text-light-textSecondary dark:text-dark-textSecondary">
          No tenant is recorded in this unit. If someone is already in occupation, record them now
          and add the lease paperwork later — nothing is invoiced or sent until a lease is recorded.
        </p>
        {error ? <p className="text-xs text-light-danger dark:text-dark-danger">{error}</p> : null}
        {!showForm ? (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              onClick={() => setShowForm(true)}
              disabled={tenants.length === 0}
            >
              Record existing tenant
            </Button>
            <Link href={`/tenants/new`}>
              <Button size="sm">Add a new tenant</Button>
            </Link>
          </div>
        ) : (
          <form onSubmit={submitRecord} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-xs sm:col-span-2">
              <span className="text-light-textMuted dark:text-dark-textMuted">Tenant</span>
              <select
                value={tenantId}
                onChange={(e) => setTenantId(e.target.value)}
                className={inputClass}
                required
              >
                <option value="">Choose a tenant…</option>
                {tenants.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.fullName}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs">
              <span className="text-light-textMuted dark:text-dark-textMuted">
                Agreed monthly rent, excl. VAT (R)
              </span>
              <input
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                value={rent}
                onChange={(e) => setRent(e.target.value)}
                className={inputClass}
              />
            </label>
            <label className="block text-xs">
              <span className="text-light-textMuted dark:text-dark-textMuted">VAT on rent</span>
              <select
                value={vat}
                onChange={(e) => setVat(e.target.value as '' | '0' | '15')}
                className={inputClass}
              >
                <option value="">Not specified</option>
                <option value="15">15% VAT</option>
                <option value="0">No VAT (0%)</option>
              </select>
            </label>
            <label className="block text-xs">
              <span className="text-light-textMuted dark:text-dark-textMuted">
                In occupation since (optional)
              </span>
              <input
                type="date"
                value={since}
                onChange={(e) => setSince(e.target.value)}
                className={inputClass}
              />
            </label>
            {freeUnits.length > 0 ? (
              <fieldset className="text-xs sm:col-span-2">
                <legend className="text-light-textMuted dark:text-dark-textMuted">
                  Also occupies (one rent)
                </legend>
                <div className="mt-1 flex flex-wrap gap-2">
                  {freeUnits.map((u) => (
                    <label
                      key={u.id}
                      className="flex items-center gap-1.5 rounded-md border border-light-border px-2 py-1 dark:border-dark-border"
                    >
                      <input
                        type="checkbox"
                        checked={extra.includes(u.id)}
                        onChange={(e) =>
                          setExtra((x) =>
                            e.target.checked ? [...x, u.id] : x.filter((i) => i !== u.id),
                          )
                        }
                      />
                      {u.label}
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}
            <div className="flex gap-2 sm:col-span-2">
              <Button type="submit" size="sm" variant="primary" disabled={busy}>
                {busy ? 'Saving…' : 'Record occupancy'}
              </Button>
              <Button type="button" size="sm" onClick={() => setShowForm(false)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </Panel>
    );
  }

  async function submitBilling(e: FormEvent) {
    e.preventDefault();
    if (!occupancy) return;
    if (!billingStart) {
      setError('Enter the date billing starts from. It must be a real, agreed date.');
      return;
    }
    if (rentOn && !rentFrom) {
      setError('Choose the month recurring rent invoicing starts.');
      return;
    }
    const vatValue = billingVat === '' ? occupancy.rentVatPercent : Number(billingVat);
    if (rentOn && vatValue === null) {
      setError('Say whether VAT applies to the rent before switching on recurring rent invoicing.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/occupancies/${occupancy.id}/rental-agreement`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          billingStartsOn: billingStart,
          recurringRentFrom: rentOn ? `${rentFrom}-01` : null,
          rentVatPercent: billingVat === '' ? null : Number(billingVat),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error?.message ?? 'Could not set up billing.');
      router.push(`/leases/${json.agreement.primaryLeaseId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not set up billing.');
      setBusy(false);
    }
  }

  const pending = occupancy.status === 'pending_verification';
  const otherUnits = occupancy.units.filter((u) => !u.released && u.id !== unitId);
  return (
    <Panel
      title={pending ? 'Occupancy — awaiting verification' : 'Current occupant'}
      bodyClassName="p-4 space-y-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link
            href={`/tenants/${occupancy.tenantId}`}
            className="text-sm font-medium text-light-accent hover:underline dark:text-dark-accent"
          >
            {occupancy.tenantName}
          </Link>
          <p className="mt-0.5 text-xs text-light-textMuted dark:text-dark-textMuted">
            {pending ? 'Not yet confirmed as current' : PAPERWORK_LABEL[occupancy.leasePaperwork]}
            {otherUnits.length > 0
              ? ` · also ${otherUnits.map((u) => u.label).join(', ')} (one rent)`
              : ''}
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs">
          <dt className="text-light-textMuted dark:text-dark-textMuted">Agreed rent</dt>
          <dd className="text-right tabular-nums">
            {rand(occupancy.agreedRent)} · {vatLabel(occupancy.rentVatPercent)}
          </dd>
          <dt className="text-light-textMuted dark:text-dark-textMuted">Deposit held (declared)</dt>
          <dd className="text-right tabular-nums">{rand(occupancy.declaredDepositHeld)}</dd>
          <dt className="text-light-textMuted dark:text-dark-textMuted">In occupation since</dt>
          <dd className="text-right">{occupancy.occupiedSince ?? 'Not recorded'}</dd>
        </dl>
      </div>
      {occupancy.notes ? (
        <p className="text-xs text-light-textSecondary dark:text-dark-textSecondary">
          {occupancy.notes}
        </p>
      ) : null}
      {error ? <p className="text-xs text-light-danger dark:text-dark-danger">{error}</p> : null}
      {canEdit ? (
        <div className="flex flex-wrap gap-2">
          {pending ? (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => run(() => post(`/api/v1/occupancies/${occupancy.id}/confirm`))}
            >
              Confirm current occupancy
            </Button>
          ) : null}
          {!pending && occupancy.leasePaperwork === 'pending' ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                run(() =>
                  post(
                    `/api/v1/occupancies/${occupancy.id}`,
                    { leasePaperwork: 'on_file' },
                    'PATCH',
                  ),
                )
              }
            >
              Mark lease paperwork received
            </Button>
          ) : null}
          {!pending && canSetUpBilling && !showBilling ? (
            <Button
              id={BILLING_BUTTON_ID}
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => setShowBilling(true)}
            >
              Set up billing (no signed lease)
            </Button>
          ) : null}
          <Link
            href={`/properties/${propertyId}/units/${unitId}/leases/new/existing?tenantId=${occupancy.tenantId}`}
          >
            <Button size="sm">Record the lease</Button>
          </Link>
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  'End this occupancy? The unit will show as vacant unless a lease governs it.',
                )
              ) {
                void run(() =>
                  post(`/api/v1/occupancies/${occupancy.id}/end`, {
                    reason: 'Ended from the unit page',
                  }),
                );
              }
            }}
          >
            End occupancy
          </Button>
        </div>
      ) : null}
      {canEdit && canSetUpBilling && showBilling && !pending ? (
        <form
          onSubmit={submitBilling}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              cancelBilling();
            }
          }}
          aria-label="Set up billing"
          className="space-y-3 rounded-md border border-light-border p-3 dark:border-dark-border"
        >
          <p className="text-xs text-light-textSecondary dark:text-dark-textSecondary">
            Records a rental agreement without a signed lease so you can invoice electricity, water
            and other recoverable charges. It creates no invoice and sends nothing to the tenant.
            Rent is invoiced automatically only if you switch it on below.
            {otherUnits.length > 0
              ? ` Every unit of this occupancy is included; the rent stays on one unit.`
              : ''}
          </p>
          <label className="block text-xs font-medium">
            Billing starts on
            <input
              ref={billingStartRef}
              type="date"
              required
              value={billingStart}
              onChange={(e) => setBillingStart(e.target.value)}
              className={inputClass}
            />
          </label>
          <label className="flex items-center gap-2 text-xs font-medium">
            <input type="checkbox" checked={rentOn} onChange={(e) => setRentOn(e.target.checked)} />
            Also invoice rent every month
          </label>
          {rentOn ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-xs font-medium">
                Recurring rent from (month)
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
                  value={billingVat}
                  onChange={(e) => setBillingVat(e.target.value as '' | '0' | '15')}
                  className={inputClass}
                >
                  <option value="">
                    {occupancy.rentVatPercent === null
                      ? 'Choose…'
                      : `As recorded (${vatLabel(occupancy.rentVatPercent)})`}
                  </option>
                  <option value="0">No VAT</option>
                  <option value="15">15% VAT</option>
                </select>
              </label>
            </div>
          ) : null}
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={busy}>
              Set up billing
            </Button>
            <Button type="button" size="sm" onClick={cancelBilling}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
    </Panel>
  );
}

const BILLING_BUTTON_ID = 'set-up-billing-without-lease';

const inputClass =
  'mt-1 block w-full rounded-md border border-light-border bg-transparent px-3 py-2 text-sm text-light-textPrimary dark:border-dark-border dark:text-dark-textPrimary';
