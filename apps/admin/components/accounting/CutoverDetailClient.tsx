'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Panel } from '@/components/ui/Panel';
import { formatSouthAfricanNumber } from '@propvault/utils';
import {
  CUTOVER_KIND_LABELS,
  CUTOVER_LINE_KINDS,
  CUTOVER_STATUS_LABELS,
  type CutoverLineInput,
  type CutoverLineKind,
} from '@/lib/accountingCutover';

// Accounting cutover detail (TD-100, migration 239). Every number shown comes from the database
// preview (accounting_cutover_preview); this component only edits a draft's lines and moves the
// batch through draft -> approved -> posted (-> reversed). Nothing is sent to tenants.

export interface CutoverLineView extends CutoverLineInput {
  lineNo: number;
  tenantName: string | null;
  posted: boolean;
  creditApplied: number;
}

export interface CutoverPreview {
  status: string;
  cutoverDate: string;
  totals: {
    openingReceivables: number;
    openingCredits: number;
    depositsHeld: number;
    unallocatedReceipts: number;
    historicalReceiptsEvidence: number;
    netToOpeningBalanceEquity: number;
  };
  counts: { included: number; excluded: number; excludedAmount: number };
  ledger: Array<{ code: string; name: string; debit: number; credit: number }>;
  issues: Array<{
    code: string;
    severity: 'blocking' | 'warning' | 'info';
    line: number | null;
    message: string;
  }>;
  blocking: number;
  approval: {
    approvedAt: string | null;
    selfApproved: boolean | null;
    postedAt: string | null;
    reversedAt: string | null;
    linesChangedSinceApproval: boolean;
  };
}

export interface TenancyOption {
  tenantId: string;
  tenantName: string;
  leaseId: string;
  label: string;
}

const rand = (n: number) =>
  `R ${formatSouthAfricanNumber(Number(n), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const inputClass =
  'mt-1 block w-full rounded-md border border-light-border bg-transparent px-3 py-2 text-sm text-light-textPrimary dark:border-dark-border dark:text-dark-textPrimary';

const toInput = (l: CutoverLineView): CutoverLineInput => ({
  kind: l.kind,
  category: l.category,
  tenantId: l.tenantId ?? null,
  leaseId: l.leaseId ?? null,
  propertyId: l.propertyId ?? null,
  amount: Number(l.amount),
  description: l.description,
  sourceReference: l.sourceReference ?? null,
  evidenceDate: l.evidenceDate ?? null,
  status: l.status,
  exclusionReason: l.exclusionReason ?? null,
});

export function CutoverDetailClient({
  orgId,
  cutoverId,
  label,
  hasImport,
  lines,
  preview,
  tenancies,
}: {
  orgId: string;
  cutoverId: string;
  label: string;
  hasImport: boolean;
  lines: CutoverLineView[];
  preview: CutoverPreview;
  tenancies: TenancyOption[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [kind, setKind] = useState<CutoverLineKind>('tenant_debit');
  const [category, setCategory] = useState<'rent' | 'utilities' | 'other'>('rent');
  const [tenancy, setTenancy] = useState('');
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [sourceRef, setSourceRef] = useState('');
  const [evidenceDate, setEvidenceDate] = useState('');
  const draft = preview.status === 'draft';
  const base = `/api/v1/organizations/${orgId}/accounting-cutovers/${cutoverId}`;
  const needsTenancy =
    kind === 'tenant_debit' || kind === 'tenant_credit' || kind === 'deposit_held';

  const tiles = useMemo(
    () =>
      [
        ['Opening receivables', preview.totals.openingReceivables],
        ['Opening credits', preview.totals.openingCredits],
        ['Deposits held', preview.totals.depositsHeld],
        ['Unallocated receipts', preview.totals.unallocatedReceipts],
        ['Historical receipts (evidence only)', preview.totals.historicalReceiptsEvidence],
        ['Net to opening balance equity', preview.totals.netToOpeningBalanceEquity],
      ] as const,
    [preview],
  );

  async function call(url: string, method: string, body?: unknown) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error?.message ?? 'Something went wrong.');
      router.refresh();
      return json;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
      return null;
    } finally {
      setBusy(false);
    }
  }

  const saveLines = (next: CutoverLineInput[]) => call(base, 'PUT', { lines: next });

  async function addLine(e: FormEvent) {
    e.preventDefault();
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setError('Enter a positive amount.');
      return;
    }
    const t = tenancies.find((o) => `${o.tenantId}:${o.leaseId}` === tenancy);
    if (needsTenancy && !t) {
      setError('Choose the tenant and their lease or rental agreement.');
      return;
    }
    const line: CutoverLineInput = {
      kind,
      category: kind === 'tenant_debit' || kind === 'tenant_credit' ? category : undefined,
      tenantId: t?.tenantId ?? null,
      leaseId: needsTenancy ? (t?.leaseId ?? null) : null,
      amount: Math.round(value * 100) / 100,
      description: description.trim() || CUTOVER_KIND_LABELS[kind],
      sourceReference: sourceRef.trim() || null,
      evidenceDate: kind === 'historical_receipt' && evidenceDate ? evidenceDate : null,
      status: 'included',
    };
    const ok = await saveLines([...lines.map(toInput), line]);
    if (ok) {
      setAmount('');
      setDescription('');
      setSourceRef('');
      setEvidenceDate('');
    }
  }

  function toggle(l: CutoverLineView) {
    if (l.status === 'excluded') {
      void saveLines(
        lines.map((x) =>
          x.lineNo === l.lineNo
            ? { ...toInput(x), status: 'included', exclusionReason: null }
            : toInput(x),
        ),
      );
      return;
    }
    const reason = window.prompt('Why is this line excluded?');
    if (!reason?.trim()) return;
    void saveLines(
      lines.map((x) =>
        x.lineNo === l.lineNo
          ? { ...toInput(x), status: 'excluded', exclusionReason: reason.trim() }
          : toInput(x),
      ),
    );
  }

  function remove(l: CutoverLineView) {
    if (!window.confirm(`Remove line ${l.lineNo}?`)) return;
    void saveLines(lines.filter((x) => x.lineNo !== l.lineNo).map(toInput));
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-light-textSecondary dark:text-dark-textSecondary">
        {label} · balances at the end of <strong>{preview.cutoverDate}</strong> ·{' '}
        <span data-testid="cutover-status">
          {CUTOVER_STATUS_LABELS[preview.status] ?? preview.status}
        </span>
        {preview.approval.approvedAt
          ? ` · approved ${preview.approval.approvedAt.slice(0, 10)}${preview.approval.selfApproved ? ' (by the principal who prepared it)' : ''}`
          : ''}
        {preview.approval.postedAt ? ` · posted ${preview.approval.postedAt.slice(0, 10)}` : ''}
        {preview.approval.reversedAt
          ? ` · reversed ${preview.approval.reversedAt.slice(0, 10)}`
          : ''}
      </p>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {tiles.map(([name, value]) => (
          <div key={name} className="panel px-4 py-3">
            <p className="text-[11px] text-light-textMuted dark:text-dark-textMuted">{name}</p>
            <p className="tabular-nums mt-1 text-lg font-semibold">{rand(value)}</p>
          </div>
        ))}
      </div>

      {error ? (
        <p role="alert" className="text-sm text-light-danger dark:text-dark-danger">
          {error}
        </p>
      ) : null}
      {notice ? <p className="text-sm">{notice}</p> : null}

      <div className="flex flex-wrap gap-2">
        {draft && hasImport ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={async () => {
              const r = await call(`${base}/prefill`, 'POST');
              if (r)
                setNotice(
                  `Added ${r.added} line(s) from the import, all excluded until checked.${r.skipped?.length ? ` ${r.skipped.length} row(s) were skipped.` : ''}`,
                );
            }}
          >
            Add lines from the import
          </Button>
        ) : null}
        {draft ? (
          <Button
            size="sm"
            variant="primary"
            disabled={busy || preview.blocking > 0}
            onClick={() => {
              const note = window.prompt('Approval note (optional)') ?? undefined;
              void call(`${base}/approve`, 'POST', note ? { note } : {});
            }}
          >
            Approve
          </Button>
        ) : null}
        {preview.status === 'approved' ? (
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    'Post these opening balances to the ledger? This creates opening invoices and journals.',
                  )
                )
                  void call(`${base}/post`, 'POST');
              }}
            >
              Post to the ledger
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void call(`${base}/reopen`, 'POST')}>
              Reopen for changes
            </Button>
          </>
        ) : null}
        {draft || preview.status === 'approved' ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              if (window.confirm('Cancel this cutover? Nothing has been posted.'))
                void call(`${base}/cancel`, 'POST');
            }}
          >
            Cancel cutover
          </Button>
        ) : null}
        {preview.status === 'posted' ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              const reason = window.prompt('Why is this cutover being reversed?');
              if (reason?.trim()) void call(`${base}/reverse`, 'POST', { reason: reason.trim() });
            }}
          >
            Reverse cutover
          </Button>
        ) : null}
      </div>

      {preview.issues.length ? (
        <Panel title="Findings" bodyClassName="p-4">
          <ul className="space-y-1 text-sm" aria-label="Findings">
            {preview.issues.map((i, n) => (
              <li key={`${i.code}-${n}`}>
                <span
                  className={
                    i.severity === 'blocking'
                      ? 'font-semibold text-light-danger dark:text-dark-danger'
                      : i.severity === 'warning'
                        ? 'font-semibold'
                        : 'text-light-textMuted dark:text-dark-textMuted'
                  }
                >
                  {i.severity === 'blocking'
                    ? 'Blocking'
                    : i.severity === 'warning'
                      ? 'Check'
                      : 'Note'}
                </span>
                {i.line ? ` · line ${i.line}` : ''} — {i.message}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel title="Proposed ledger impact" bodyClassName="p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-light-textMuted dark:text-dark-textMuted">
                <th className="px-4 py-2">Account</th>
                <th className="px-4 py-2 text-right">Debit</th>
                <th className="px-4 py-2 text-right">Credit</th>
              </tr>
            </thead>
            <tbody>
              {preview.ledger.map((r) => (
                <tr key={r.code} className="border-t border-light-border dark:border-dark-border">
                  <td className="px-4 py-2">
                    {r.code} {r.name}
                  </td>
                  <td className="tabular-nums px-4 py-2 text-right">
                    {Number(r.debit) ? rand(r.debit) : '—'}
                  </td>
                  <td className="tabular-nums px-4 py-2 text-right">
                    {Number(r.credit) ? rand(r.credit) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel
        title={`Lines (${preview.counts.included} included, ${preview.counts.excluded} excluded${preview.counts.excluded ? ` = ${rand(preview.counts.excludedAmount)}` : ''})`}
        bodyClassName="p-0"
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-light-textMuted dark:text-dark-textMuted">
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Kind</th>
                <th className="px-3 py-2">Tenant</th>
                <th className="px-3 py-2 text-right">Amount</th>
                <th className="px-3 py-2">Description</th>
                <th className="px-3 py-2">Status</th>
                {draft ? <th className="px-3 py-2" /> : null}
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr
                  key={l.lineNo}
                  className="border-t border-light-border align-top dark:border-dark-border"
                >
                  <td className="px-3 py-2">{l.lineNo}</td>
                  <td className="px-3 py-2">
                    {CUTOVER_KIND_LABELS[l.kind]}
                    {l.category && (l.kind === 'tenant_debit' || l.kind === 'tenant_credit')
                      ? ` · ${l.category}`
                      : ''}
                  </td>
                  <td className="px-3 py-2">{l.tenantName ?? '—'}</td>
                  <td className="tabular-nums px-3 py-2 text-right">{rand(Number(l.amount))}</td>
                  <td className="px-3 py-2">
                    {l.description}
                    {l.sourceReference ? (
                      <span className="block text-xs text-light-textMuted dark:text-dark-textMuted">
                        {l.sourceReference}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2">
                    {l.status === 'excluded' ? `Excluded — ${l.exclusionReason}` : 'Included'}
                    {l.kind === 'tenant_credit' && l.posted && l.creditApplied > 0
                      ? ` · ${rand(l.creditApplied)} applied`
                      : ''}
                  </td>
                  {draft ? (
                    <td className="whitespace-nowrap px-3 py-2">
                      <Button size="sm" disabled={busy} onClick={() => toggle(l)}>
                        {l.status === 'excluded' ? 'Include' : 'Exclude'}
                      </Button>{' '}
                      <Button size="sm" disabled={busy} onClick={() => remove(l)}>
                        Remove
                      </Button>
                    </td>
                  ) : null}
                </tr>
              ))}
              {lines.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-3 py-4 text-light-textMuted dark:text-dark-textMuted"
                  >
                    No lines yet.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </Panel>

      {draft ? (
        <Panel title="Add a line" bodyClassName="p-4">
          <form
            onSubmit={addLine}
            aria-label="Add a line"
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
          >
            <label className="block text-xs font-medium">
              Kind
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as CutoverLineKind)}
                className={inputClass}
              >
                {CUTOVER_LINE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {CUTOVER_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </label>
            {kind === 'tenant_debit' || kind === 'tenant_credit' ? (
              <label className="block text-xs font-medium">
                Relates to
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as 'rent' | 'utilities' | 'other')}
                  className={inputClass}
                >
                  <option value="rent">Rent</option>
                  <option value="utilities">Utilities</option>
                  <option value="other">Other</option>
                </select>
              </label>
            ) : null}
            {kind !== 'unallocated_receipt' ? (
              <label className="block text-xs font-medium">
                Tenant and lease or agreement
                <select
                  value={tenancy}
                  onChange={(e) => setTenancy(e.target.value)}
                  className={inputClass}
                >
                  <option value="">Choose…</option>
                  {tenancies.map((o) => (
                    <option key={`${o.tenantId}:${o.leaseId}`} value={`${o.tenantId}:${o.leaseId}`}>
                      {o.tenantName} — {o.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="block text-xs font-medium">
              Amount (R)
              <input
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className={inputClass}
              />
            </label>
            <label className="block text-xs font-medium">
              Description
              <input
                value={description}
                maxLength={300}
                onChange={(e) => setDescription(e.target.value)}
                className={inputClass}
              />
            </label>
            <label className="block text-xs font-medium">
              Source reference
              <input
                value={sourceRef}
                maxLength={200}
                placeholder="For example: schedule row 12"
                onChange={(e) => setSourceRef(e.target.value)}
                className={inputClass}
              />
            </label>
            {kind === 'historical_receipt' ? (
              <label className="block text-xs font-medium">
                Date received (if known)
                <input
                  type="date"
                  value={evidenceDate}
                  onChange={(e) => setEvidenceDate(e.target.value)}
                  className={inputClass}
                />
              </label>
            ) : null}
            <div className="flex items-end">
              <Button type="submit" size="sm" variant="primary" disabled={busy}>
                Add line
              </Button>
            </div>
          </form>
        </Panel>
      ) : null}
    </div>
  );
}
