'use client';

import { useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { PlanStatusButtons } from '@/components/cemetery/finance/FinanceForms';
import { ErrorBox, Field, inputClass, parseAmount, sendJson } from '@/components/cemetery/formBits';
import {
  CATEGORY_LABEL,
  type EnrolSummary,
  type RegisterCategory,
  type RegisterRow,
} from '@/lib/cemetery/collections';

type Dialog =
  | { kind: 'payer'; planId: string }
  | { kind: 'designate'; siteId: string; reference: string; ending: boolean }
  | null;

/** The park-wide maintenance register (migrations 202-203). Every action is a validated database function. */
export function MaintenanceAdmin({
  cemeteryId,
  rows,
  holders,
  canManage,
  defaultStart,
  standard,
}: {
  cemeteryId: string;
  rows: RegisterRow[];
  holders: { id: string; name: string }[];
  canManage: boolean;
  defaultStart: string;
  standard: number | null;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState(standard ? String(standard) : '');
  const [start, setStart] = useState(defaultStart);
  const [preview, setPreview] = useState<EnrolSummary | null>(null);
  const [standardInput, setStandardInput] = useState(standard ? String(standard) : '');
  const [filter, setFilter] = useState<RegisterCategory | 'all'>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [note, setNote] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [choice, setChoice] = useState('');
  const [reason, setReason] = useState('');

  const shown = useMemo(
    () => (filter === 'all' ? rows : rows.filter((r) => r.category === filter)),
    [rows, filter],
  );
  const pending = rows.filter((r) => r.plan_status === 'pending' && r.plan_id);

  async function call<T>(url: string, body: unknown, done: (data: T) => void) {
    setBusy(true);
    setError(null);
    setMessage(null);
    const res = await sendJson<T>(url, 'POST', body);
    setBusy(false);
    if (!res.ok) return setError(res.message);
    done(res.data as T);
    router.refresh();
  }

  function enrol(dryRun: boolean) {
    void call<{ summary: EnrolSummary & { skipped_designated?: number } }>(
      '/api/v1/cemetery/maintenance-plans/enrol',
      { cemeteryId, amount: parseAmount(amount), startDate: start, dryRun },
      (d) => {
        if (dryRun) setPreview(d.summary);
        else {
          setPreview(null);
          setMessage(
            `${d.summary.to_enrol} plots enrolled as pending. Confirm who pays before they are billed.`,
          );
        }
      },
    );
  }

  function confirm(e: FormEvent) {
    e.preventDefault();
    void call<{ result: { confirmed: number; skipped: number } }>(
      '/api/v1/cemetery/maintenance-plans/confirm',
      { planIds: [...selected], note },
      (d) => {
        setMessage(
          `${d.result.confirmed} confirmed${d.result.skipped ? `, ${d.result.skipped} skipped (plot changed since enrolment)` : ''}.`,
        );
        setSelected(new Set());
        setNote('');
      },
    );
  }

  function submitDialog(e: FormEvent) {
    e.preventDefault();
    if (!dialog) return;
    if (dialog.kind === 'payer') {
      void call(
        `/api/v1/cemetery/maintenance-plans/${dialog.planId}/payer`,
        { purchaserId: choice, note: reason },
        () => {
          setDialog(null);
          setMessage('Payer confirmed.');
        },
      );
    } else {
      const ending = dialog.ending;
      void call(
        `/api/v1/cemetery/sites/${dialog.siteId}/designation`,
        { kind: ending ? null : choice, reason },
        () => {
          setDialog(null);
          setMessage(ending ? 'Designation ended.' : 'Plot designated.');
        },
      );
    }
  }

  const filters: (RegisterCategory | 'all')[] = [
    'all',
    'customer_billable',
    'awaiting_confirmation',
    'unassigned',
    'suspended',
    'exempt',
    'internal',
  ];
  const skippedDesignated =
    (preview as (EnrolSummary & { skipped_designated?: number }) | null)?.skipped_designated ?? 0;

  return (
    <div className="space-y-4">
      <ErrorBox message={error} />
      {message ? (
        <p role="status" className="rounded-md border border-border bg-surface px-3 py-2 text-xs">
          {message}
        </p>
      ) : null}

      {canManage ? (
        <div className="grid gap-3 lg:grid-cols-2">
          <div className="rounded-lg border border-border bg-surface p-4">
            <p className="mb-3 text-sm font-semibold text-foreground">Enrol sold plots</p>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Monthly amount (R)">
                <input
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className={inputClass}
                  inputMode="decimal"
                />
              </Field>
              <Field label="First month billed">
                <input
                  type="date"
                  value={start}
                  onChange={(e) => setStart(e.target.value)}
                  className={inputClass}
                />
              </Field>
              <div className="flex items-end gap-2">
                <Button size="sm" disabled={busy} onClick={() => enrol(true)}>
                  Preview
                </Button>
              </div>
            </div>
            {preview ? (
              <div className="mt-3 space-y-2">
                <p className="text-xs text-muted-foreground" data-testid="enrol-preview">
                  {preview.to_enrol} sold plots would be enrolled from {start.slice(0, 7)}-01 (R
                  {preview.monthly_value_when_confirmed.toLocaleString('en-ZA')} a month once
                  confirmed). Skipped: {preview.skipped_not_sold} unsold,{' '}
                  {preview.skipped_already_enrolled} already enrolled,{' '}
                  {preview.skipped_holder_archived} with an archived holder, {skippedDesignated}{' '}
                  designated internal or exempt.
                </p>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => enrol(false)}>
                  Create {preview.to_enrol} pending plans
                </Button>
              </div>
            ) : null}
          </div>
          <form
            className="rounded-lg border border-border bg-surface p-4"
            onSubmit={(e) => {
              e.preventDefault();
              void call(
                '/api/v1/cemetery/maintenance-settings',
                {
                  cemeteryId,
                  amount: standardInput.trim() ? parseAmount(standardInput) : null,
                },
                () => setMessage('Standard amount saved.'),
              );
            }}
          >
            <p className="mb-1 text-sm font-semibold text-foreground">Standard monthly amount</p>
            <p className="mb-3 text-xs text-muted-foreground">
              Used to value every category in the report. It does not bill anyone.
            </p>
            <div className="flex items-end gap-2">
              <Field label="Standard amount (R)" className="flex-1">
                <input
                  value={standardInput}
                  onChange={(e) => setStandardInput(e.target.value)}
                  className={inputClass}
                  inputMode="decimal"
                />
              </Field>
              <Button type="submit" size="sm" disabled={busy}>
                Save
              </Button>
            </div>
          </form>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter plots">
        {filters.map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setFilter(f)}
            className={`rounded-pill border px-3 py-1 text-xs font-medium ${filter === f ? 'border-foreground bg-foreground text-card' : 'border-border bg-card text-foreground'}`}
          >
            {f === 'all'
              ? `All (${rows.length})`
              : `${CATEGORY_LABEL[f]} (${rows.filter((r) => r.category === f).length})`}
          </button>
        ))}
      </div>

      {canManage && pending.length > 0 ? (
        <form onSubmit={confirm} className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <Field label="Confirmation note (kept in the audit trail)" className="flex-1">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={inputClass}
              maxLength={500}
              placeholder="e.g. Checked against the 2025 burial register"
            />
          </Field>
          <Button
            size="sm"
            onClick={() => setSelected(new Set(pending.map((r) => r.plan_id!)))}
            type="button"
          >
            Select all pending ({pending.length})
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={busy || selected.size === 0 || !note.trim()}
          >
            Confirm payer for {selected.size}
          </Button>
        </form>
      ) : null}

      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="text-muted-foreground">
            <tr>
              <th className="py-2 pr-2 font-medium" />
              <th className="py-2 pr-3 font-medium">Plot</th>
              <th className="py-2 pr-3 font-medium">Sale / burial</th>
              <th className="py-2 pr-3 font-medium">Rights holder</th>
              <th className="py-2 pr-3 font-medium">Pays maintenance</th>
              <th className="py-2 pr-3 font-medium">Category</th>
              <th className="py-2 font-medium" />
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.site_id} className="border-t border-border align-top">
                <td className="py-2 pr-2">
                  {canManage && r.plan_status === 'pending' && r.plan_id ? (
                    <input
                      type="checkbox"
                      aria-label={`Select ${r.reference}`}
                      checked={selected.has(r.plan_id)}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.target.checked) next.add(r.plan_id!);
                        else next.delete(r.plan_id!);
                        setSelected(next);
                      }}
                    />
                  ) : null}
                </td>
                <td className="py-2 pr-3">
                  <Link className="font-medium underline" href={`/cemetery/sites/${r.site_id}`}>
                    {r.reference}
                  </Link>
                </td>
                <td className="py-2 pr-3 text-muted-foreground">
                  {r.sale_status} · {r.burial_status}
                </td>
                <td className="py-2 pr-3">{r.holder_name ?? '—'}</td>
                <td className="py-2 pr-3">
                  {r.payer_name ?? '—'}
                  {r.responsible_basis === 'nominated_payer' ? (
                    <span className="ml-1 text-muted-foreground">(nominated)</span>
                  ) : null}
                </td>
                <td className="py-2 pr-3">
                  {CATEGORY_LABEL[r.category]}
                  {r.category === 'awaiting_confirmation' && r.plan_status === 'active' ? (
                    <span className="block text-muted-foreground">
                      owner or payer record changed: confirm the payer again
                    </span>
                  ) : null}
                  {r.designation_reason ? (
                    <span className="block text-muted-foreground">{r.designation_reason}</span>
                  ) : null}
                </td>
                <td className="space-x-2 py-2 whitespace-nowrap">
                  {canManage && r.plan_id ? (
                    <button
                      type="button"
                      className="text-xs font-medium text-primary underline"
                      onClick={() => {
                        setDialog({ kind: 'payer', planId: r.plan_id! });
                        setChoice(r.holder_id ?? '');
                        setReason('');
                      }}
                    >
                      Change payer
                    </button>
                  ) : null}
                  {canManage && r.plan_id && r.plan_status !== 'pending' ? (
                    <PlanStatusButtons planId={r.plan_id} status={r.plan_status ?? ''} />
                  ) : null}
                  {canManage && (!r.plan_id || r.plan_status === 'suspended') ? (
                    <button
                      type="button"
                      className="text-xs font-medium text-primary underline"
                      onClick={() => {
                        setDialog({
                          kind: 'designate',
                          siteId: r.site_id,
                          reference: r.reference,
                          ending: Boolean(r.designation),
                        });
                        setChoice('exempt');
                        setReason('');
                      }}
                    >
                      {r.designation ? 'End designation' : 'Designate'}
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {dialog ? (
        <form
          onSubmit={submitDialog}
          className="grid gap-3 rounded-lg border border-border bg-surface p-4 sm:grid-cols-3"
        >
          {dialog.kind === 'payer' ? (
            <Field label="Who pays from now on">
              <select
                required
                value={choice}
                onChange={(e) => setChoice(e.target.value)}
                className={inputClass}
              >
                <option value="">Choose…</option>
                {holders.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : dialog.ending ? (
            <p className="text-xs text-muted-foreground">
              End the designation of {dialog.reference}. It returns to its normal category.
            </p>
          ) : (
            <Field label={`Designate ${dialog.reference} as`}>
              <select
                value={choice}
                onChange={(e) => setChoice(e.target.value)}
                className={inputClass}
              >
                <option value="exempt">Exempt (approved, never billed)</option>
                <option value="internal">Park-maintained (internal)</option>
              </select>
            </Field>
          )}
          <Field label="Reason (kept in the audit trail)">
            <input
              required
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className={inputClass}
              maxLength={500}
            />
          </Field>
          <div className="flex items-end gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={busy}>
              Save
            </Button>
            <Button type="button" size="sm" onClick={() => setDialog(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
