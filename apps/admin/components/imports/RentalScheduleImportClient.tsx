'use client';

import Link from 'next/link';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { formatSouthAfricanNumber } from '@propvault/utils';
import { Button } from '@/components/ui/Button';
import { Panel } from '@/components/ui/Panel';

// Upload -> reconciled preview (staged, dry run) -> plan -> commit (one transaction) -> optional revert.
// The commit creates properties/units/tenants and occupancies AWAITING VERIFICATION only; it never
// creates leases, invoices, payments, ledger entries or messages (migration 234).

type Amounts = Record<string, string | null>;
interface SectionSummary {
  key: string;
  entity: string | null;
  property: string | null;
  address: string | null;
  rows: number[];
  notes: Array<{ row: number; text: string }>;
}
interface ImportSummary {
  title: string | null;
  counts: Record<string, number>;
  recalculatedTotals: Amounts;
  displayedSummaryTotal: Amounts;
  sections: SectionSummary[];
}
interface Issue {
  code: string;
  severity: 'error' | 'warning' | 'info';
  row: number | null;
  field: string | null;
  message: string;
}
interface ImportRow {
  source_row: number;
  section_key: string;
  record_class: string;
  raw_name: string | null;
  unit_codes: string[];
  vat_percent: string | null;
  amounts: Record<string, { displayed: string | null; calculated?: string }>;
  outcome: string | null;
  outcome_note: string | null;
}
export interface ImportHistoryItem {
  id: string;
  file_name: string;
  sheet_name: string;
  schedule_title: string | null;
  period_month: string;
  status: 'staged' | 'committed' | 'reverted';
  created_at: string;
  committed_at: string | null;
  reverted_at: string | null;
  commit_result: Record<string, unknown> | null;
}
type SectionPlan =
  | {
      key: string;
      action: 'create';
      nickname: string;
      address_line1: string;
      city: string;
      property_type: string;
    }
  | { key: string; action: 'link'; property_id: string }
  | { key: string; action: 'skip' };

const FIELD_LABELS: Array<[string, string]> = [
  ['openingBalance', 'Opening balances'],
  ['basicRent', 'Basic rent'],
  ['totalRental', 'Rental incl. VAT'],
  ['water', 'Water'],
  ['electricity', 'Electricity'],
  ['otherExpenses', 'Other expenses'],
  ['vatOnExpenses', 'VAT on expenses'],
  ['deposit', 'Deposits'],
  ['total', 'Total charges'],
  ['receipt', 'Receipts'],
  ['outstandingBalance', 'Outstanding balance'],
];

const fmt = (v: string | null | undefined) =>
  v === null || v === undefined
    ? '—'
    : formatSouthAfricanNumber(Number(v), { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function defaultPlan(s: SectionSummary): SectionPlan {
  if (!s.property) return { key: s.key, action: 'skip' };
  const [first, ...rest] = s.property.split(/\s+-\s+|:\s+/);
  return {
    key: s.key,
    action: 'create',
    nickname: (first ?? s.property).trim().slice(0, 80),
    address_line1: (s.address ?? (rest.join(', ') || s.property)).trim().slice(0, 200),
    city: '',
    property_type: 'commercial',
  };
}

export function RentalScheduleImportClient({
  orgId,
  properties,
  history,
}: {
  orgId: string;
  properties: Array<{ id: string; nickname: string }>;
  history: ImportHistoryItem[];
}) {
  const router = useRouter();
  const base = `/api/v1/organizations/${orgId}/rental-schedule-imports`;
  const [file, setFile] = useState<File | null>(null);
  const [period, setPeriod] = useState('');
  const [sheet, setSheet] = useState('');
  const [sheetChoices, setSheetChoices] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importId, setImportId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [plan, setPlan] = useState<SectionPlan[]>([]);
  const [includeRows, setIncludeRows] = useState<number[]>([]);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [showAllIssues, setShowAllIssues] = useState(false);

  async function loadImport(id: string) {
    const res = await fetch(`${base}/${id}`);
    const json = await res.json();
    if (!res.ok) throw new Error(json.error?.message ?? 'Could not load the import.');
    setImportId(id);
    setStatus(json.import.status);
    setSummary(json.import.summary as ImportSummary);
    setIssues(json.import.issues as Issue[]);
    setRows(json.rows as ImportRow[]);
    setPlan(((json.import.summary as ImportSummary).sections ?? []).map(defaultPlan));
    setResult(json.import.commit_result ?? null);
  }

  async function upload(e: FormEvent) {
    e.preventDefault();
    if (!file) {
      setError('Choose the Excel workbook first.');
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const form = new FormData();
      form.set('file', file);
      if (period) form.set('periodMonth', period);
      if (sheet) form.set('sheet', sheet);
      const res = await fetch(base, { method: 'POST', body: form });
      const json = await res.json();
      if (!res.ok) {
        if (json.error?.code === 'sheet_required')
          setSheetChoices((json.error.details?.sheets ?? []).map((s: { name: string }) => s.name));
        throw new Error(json.error?.message ?? 'Could not read this workbook.');
      }
      await loadImport(json.importId);
      if (json.duplicate)
        setError('This exact file was already imported; showing the existing import.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!importId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${base}/${importId}/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: { sections: plan, include_ambiguous_rows: includeRows } }),
      });
      const json = await res.json();
      if (!res.ok)
        throw new Error(
          json.error?.message ?? 'The import could not be committed; nothing was changed.',
        );
      await loadImport(importId);
      setResult(json.result);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Commit failed.');
    } finally {
      setBusy(false);
    }
  }

  async function revert(id: string) {
    if (
      !window.confirm(
        'Revert this import? Unconfirmed occupancies and unused records it created are removed; anything confirmed since is kept.',
      )
    )
      return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${base}/${id}/revert`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error?.message ?? 'Could not revert this import.');
      router.refresh();
      if (id === importId) await loadImport(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Revert failed.');
    } finally {
      setBusy(false);
    }
  }

  const counts = useMemo(() => {
    const c = { error: 0, warning: 0, info: 0 };
    for (const i of issues) c[i.severity] += 1;
    return c;
  }, [issues]);
  const planIncomplete = plan.some(
    (p) =>
      (p.action === 'create' &&
        (!p.nickname.trim() || !p.address_line1.trim() || !p.city.trim())) ||
      (p.action === 'link' && !p.property_id),
  );
  const ambiguous = rows.filter((r) => r.record_class === 'ambiguous_label');
  const updatePlan = (key: string, next: SectionPlan) =>
    setPlan((ps) => ps.map((p) => (p.key === key ? next : p)));

  return (
    <div className="space-y-6">
      <Panel title="1. Upload" bodyClassName="p-4">
        <form onSubmit={upload} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block text-xs sm:col-span-3">
            <span className="text-light-textMuted dark:text-dark-textMuted">
              Excel workbook (.xlsx, up to 5 MB)
            </span>
            <input
              type="file"
              accept=".xlsx"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="mt-1 block w-full text-sm"
            />
          </label>
          <label className="block text-xs">
            <span className="text-light-textMuted dark:text-dark-textMuted">
              Month the figures relate to
            </span>
            <input
              type="month"
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
              className={inputClass}
            />
          </label>
          {sheetChoices.length > 0 ? (
            <label className="block text-xs">
              <span className="text-light-textMuted dark:text-dark-textMuted">Worksheet</span>
              <select
                value={sheet}
                onChange={(e) => setSheet(e.target.value)}
                className={inputClass}
              >
                <option value="">Choose…</option>
                {sheetChoices.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="flex items-end">
            <Button type="submit" variant="primary" size="sm" disabled={busy}>
              {busy ? 'Working…' : 'Check workbook'}
            </Button>
          </div>
        </form>
        <p className="mt-2 text-[11px] text-light-textMuted dark:text-dark-textMuted">
          Checking is a dry run: the file is read and reconciled, and nothing is added to your
          portfolio until you commit. The file itself is not stored.
        </p>
        {error ? (
          <p className="mt-2 text-xs text-light-danger dark:text-dark-danger">{error}</p>
        ) : null}
      </Panel>

      {summary ? (
        <>
          <Panel
            title={`2. Reconciliation — ${summary.title ?? 'rental schedule'}`}
            description="Displayed totals come from the workbook's own summary; recalculated totals are worked out again from every detail row."
            bodyClassName="p-4 space-y-4"
          >
            <div className="flex flex-wrap gap-2 text-xs">
              <Chip>{summary.counts.records ?? 0} record rows</Chip>
              <Chip>{summary.counts.tenants ?? 0} tenants</Chip>
              <Chip>{summary.counts.vacant ?? 0} vacant</Chip>
              <Chip>{summary.counts.placeholders ?? 0} blank placeholders</Chip>
              <Chip>{summary.counts.ambiguousLabels ?? 0} to confirm</Chip>
              <Chip tone="danger">{counts.error} errors</Chip>
              <Chip tone="warn">{counts.warning} warnings</Chip>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-light-textMuted dark:text-dark-textMuted">
                  <tr>
                    <th className="py-1 text-left font-medium">Figure</th>
                    <th className="py-1 text-right font-medium">Shown in workbook</th>
                    <th className="py-1 text-right font-medium">Recalculated</th>
                  </tr>
                </thead>
                <tbody>
                  {FIELD_LABELS.map(([key, label]) => {
                    const shown = summary.displayedSummaryTotal[key] ?? null;
                    const calc = summary.recalculatedTotals[key] ?? null;
                    const differs =
                      shown !== null &&
                      calc !== null &&
                      Math.abs(Number(shown) - Number(calc)) >= 0.005;
                    const missing = shown === null && calc !== null && Number(calc) !== 0;
                    return (
                      <tr
                        key={key}
                        className="border-t border-light-border dark:border-dark-border"
                      >
                        <td className="py-1">{label}</td>
                        <td
                          className={`py-1 text-right tabular-nums ${differs || missing ? 'text-light-statusOverdue dark:text-dark-statusOverdue' : ''}`}
                        >
                          {fmt(shown)}
                        </td>
                        <td className="py-1 text-right tabular-nums">{fmt(calc)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-light-textMuted dark:text-dark-textMuted">
                Issues found
              </h3>
              <ul className="mt-2 space-y-1 text-xs">
                {(showAllIssues
                  ? issues
                  : issues.filter((i) => i.severity !== 'info').slice(0, 40)
                ).map((i, idx) => (
                  <li key={idx} className="flex gap-2">
                    <span
                      className={
                        i.severity === 'error'
                          ? 'text-light-statusOverdue dark:text-dark-statusOverdue'
                          : i.severity === 'warning'
                            ? 'text-light-statusNeedsReview dark:text-dark-statusNeedsReview'
                            : 'text-light-textMuted dark:text-dark-textMuted'
                      }
                    >
                      {i.row ? `Row ${i.row}` : 'Sheet'}
                    </span>
                    <span>{i.message}</span>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="mt-2 text-xs text-light-accent hover:underline dark:text-dark-accent"
                onClick={() => setShowAllIssues((v) => !v)}
              >
                {showAllIssues ? 'Show fewer' : `Show all ${issues.length} findings`}
              </button>
            </div>
          </Panel>

          <Panel
            title="3. Plan"
            description="Choose what each section of the schedule becomes. Sections without a property heading are skipped unless you link or name a property — Proplyst never invents property names or addresses."
            bodyClassName="p-4 space-y-4"
          >
            {plan.map((p) => {
              const s = summary.sections.find((x) => x.key === p.key)!;
              return (
                <div
                  key={p.key}
                  className="rounded-lg border border-light-border p-3 dark:border-dark-border"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm">
                      <span className="font-medium">{s.property ?? 'No property heading'}</span>
                      <span className="ml-2 text-xs text-light-textMuted dark:text-dark-textMuted">
                        {s.entity ? `under ${s.entity} · ` : ''}
                        {s.rows.length} rows (rows {s.rows[0]}–{s.rows[s.rows.length - 1]})
                      </span>
                      {s.notes.map((n) => (
                        <p
                          key={n.row}
                          className="text-xs text-light-statusNeedsReview dark:text-dark-statusNeedsReview"
                        >
                          Note in workbook (row {n.row}): {n.text}
                        </p>
                      ))}
                    </div>
                    <select
                      aria-label={`What to do with ${s.property ?? `section ${p.key}`}`}
                      value={p.action}
                      disabled={status !== 'staged'}
                      onChange={(e) => {
                        const action = e.target.value;
                        if (action === 'skip') updatePlan(p.key, { key: p.key, action: 'skip' });
                        else if (action === 'link')
                          updatePlan(p.key, { key: p.key, action: 'link', property_id: '' });
                        else
                          updatePlan(p.key, {
                            ...(defaultPlan({ ...s, property: s.property ?? '' }) as SectionPlan),
                            action: 'create',
                          } as SectionPlan);
                      }}
                      className="rounded-md border border-light-border bg-transparent px-2 py-1 text-xs dark:border-dark-border"
                    >
                      <option value="create">Create a new property</option>
                      <option value="link">Link to an existing property</option>
                      <option value="skip">Skip this section</option>
                    </select>
                  </div>
                  {p.action === 'create' ? (
                    <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4">
                      <Input
                        label="Property name"
                        value={p.nickname}
                        onChange={(v) => updatePlan(p.key, { ...p, nickname: v })}
                      />
                      <Input
                        label="Address"
                        value={p.address_line1}
                        onChange={(v) => updatePlan(p.key, { ...p, address_line1: v })}
                      />
                      <Input
                        label="Town / city"
                        value={p.city}
                        onChange={(v) => updatePlan(p.key, { ...p, city: v })}
                      />
                      <label className="block text-xs">
                        <span className="text-light-textMuted dark:text-dark-textMuted">Type</span>
                        <select
                          value={p.property_type}
                          onChange={(e) =>
                            updatePlan(p.key, { ...p, property_type: e.target.value })
                          }
                          className={inputClass}
                        >
                          {[
                            'commercial',
                            'retail',
                            'office',
                            'industrial',
                            'mixed_use',
                            'house',
                            'apartment_building',
                          ].map((t) => (
                            <option key={t} value={t}>
                              {t.replace('_', ' ')}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  ) : null}
                  {p.action === 'link' ? (
                    <select
                      aria-label={`Existing property for ${s.property ?? `section ${p.key}`}`}
                      value={p.property_id}
                      onChange={(e) => updatePlan(p.key, { ...p, property_id: e.target.value })}
                      className={`${inputClass} mt-3`}
                    >
                      <option value="">Choose a property…</option>
                      {properties.map((pr) => (
                        <option key={pr.id} value={pr.id}>
                          {pr.nickname}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>
              );
            })}
            {ambiguous.length > 0 ? (
              <fieldset className="text-xs">
                <legend className="font-medium">
                  Labels that may not be tenants — import only if they are
                </legend>
                <div className="mt-1 flex flex-wrap gap-2">
                  {ambiguous.map((r) => (
                    <label
                      key={r.source_row}
                      className="flex items-center gap-1.5 rounded-md border border-light-border px-2 py-1 dark:border-dark-border"
                    >
                      <input
                        type="checkbox"
                        disabled={status !== 'staged'}
                        checked={includeRows.includes(r.source_row)}
                        onChange={(e) =>
                          setIncludeRows((x) =>
                            e.target.checked
                              ? [...x, r.source_row]
                              : x.filter((n) => n !== r.source_row),
                          )
                        }
                      />
                      Row {r.source_row}: {r.raw_name}
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}
            {status === 'staged' ? (
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || planIncomplete}
                  onClick={commit}
                >
                  {busy ? 'Importing…' : 'Commit import'}
                </Button>
                <span className="text-[11px] text-light-textMuted dark:text-dark-textMuted">
                  Creates properties, units, tenants and occupancies awaiting your verification. No
                  lease, invoice, payment, ledger entry or message is created.
                </span>
              </div>
            ) : (
              <p className="text-xs text-light-textMuted dark:text-dark-textMuted">
                This import is {status}.
              </p>
            )}
            {result ? (
              <div className="rounded-md border border-light-border p-3 text-xs dark:border-dark-border">
                <p className="font-medium">Result</p>
                <p className="mt-1">
                  {String(result.properties_created ?? 0)} properties created,{' '}
                  {String(result.units_created ?? 0)} units created,{' '}
                  {String(result.tenants_created ?? 0)} tenants created (
                  {String(result.tenants_matched ?? 0)} matched),{' '}
                  {String(result.occupancies_created ?? 0)} occupancies awaiting verification,{' '}
                  {String(result.rows_conflict ?? 0)} conflicts, {String(result.rows_skipped ?? 0)}{' '}
                  rows skipped.
                </p>
                <Link
                  href="/properties"
                  className="mt-1 inline-block text-light-accent hover:underline dark:text-dark-accent"
                >
                  Review occupancies awaiting verification →
                </Link>
              </div>
            ) : null}
          </Panel>

          <Panel title="Records" bodyClassName="p-0">
            {/* Focusable so keyboard users can scroll the record table (WCAG 2.1.1). */}
            <div
              className="max-h-[480px] overflow-auto"
              tabIndex={0}
              role="region"
              aria-label="Imported records"
            >
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-light-surface text-light-textMuted dark:bg-dark-surface dark:text-dark-textMuted">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Row</th>
                    <th className="px-3 py-2 text-left font-medium">Description</th>
                    <th className="px-3 py-2 text-left font-medium">Units</th>
                    <th className="px-3 py-2 text-left font-medium">Kind</th>
                    <th className="px-3 py-2 text-right font-medium">Basic rent</th>
                    <th className="px-3 py-2 text-left font-medium">VAT</th>
                    <th className="px-3 py-2 text-left font-medium">Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr
                      key={r.source_row}
                      className="border-t border-light-border dark:border-dark-border"
                    >
                      <td className="px-3 py-1.5 tabular-nums">{r.source_row}</td>
                      <td className="px-3 py-1.5">
                        {r.raw_name ?? <em className="text-light-textMuted">blank</em>}
                      </td>
                      <td className="px-3 py-1.5">{r.unit_codes.join(' + ') || '—'}</td>
                      <td className="px-3 py-1.5">{r.record_class.replace('_', ' ')}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {fmt(r.amounts.basicRent?.displayed)}
                      </td>
                      <td className="px-3 py-1.5">
                        {r.vat_percent === null ? 'unspecified' : `${Number(r.vat_percent)}%`}
                      </td>
                      <td className="px-3 py-1.5">
                        {r.outcome
                          ? `${r.outcome}${r.outcome_note ? ` — ${r.outcome_note}` : ''}`
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </>
      ) : null}

      <Panel title="Import history" bodyClassName="p-4">
        {history.length === 0 ? (
          <p className="text-sm text-light-textMuted dark:text-dark-textMuted">
            No rental schedules imported yet.
          </p>
        ) : (
          <ul className="divide-y divide-light-border text-xs dark:divide-dark-border">
            {history.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  <span className="font-medium">{h.file_name}</span> ·{' '}
                  {h.schedule_title ?? h.sheet_name} · figures for {h.period_month.slice(0, 7)} ·{' '}
                  <span className="uppercase tracking-wide">{h.status}</span>
                </span>
                <span className="flex gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => loadImport(h.id).catch((e) => setError(String(e.message ?? e)))}
                  >
                    Open
                  </Button>
                  {h.status === 'committed' ? (
                    <Button size="sm" disabled={busy} onClick={() => revert(h.id)}>
                      Revert
                    </Button>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

function Chip({ children, tone }: { children: ReactNode; tone?: 'danger' | 'warn' }) {
  const toneClass =
    tone === 'danger'
      ? 'border-light-statusOverdue/40 text-light-statusOverdue dark:text-dark-statusOverdue'
      : tone === 'warn'
        ? 'border-light-statusNeedsReview/40 text-light-statusNeedsReview dark:text-dark-statusNeedsReview'
        : 'border-light-border dark:border-dark-border';
  return <span className={`rounded-full border px-2 py-0.5 ${toneClass}`}>{children}</span>;
}

function Input({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <label className="block text-xs">
      <span className="text-light-textMuted dark:text-dark-textMuted">{label}</span>
      <input value={value} onChange={(e) => onChange(e.target.value)} className={inputClass} />
    </label>
  );
}

const inputClass =
  'mt-1 block w-full rounded-md border border-light-border bg-transparent px-3 py-2 text-sm text-light-textPrimary dark:border-dark-border dark:text-dark-textPrimary';
