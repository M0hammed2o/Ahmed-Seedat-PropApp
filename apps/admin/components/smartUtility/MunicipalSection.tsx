'use client';

import { useCallback, useEffect, useState } from 'react';
import { suggestTenantSplit } from '@/lib/municipal/engine';
import { Button } from '@/components/ui/Button';
import { Panel } from '@/components/ui/Panel';
import {
  api,
  Badge,
  errorClass,
  errorMessage,
  fmtDateTime,
  fmtRand,
  inputClass,
  labelClass,
  noteClass,
  Stat,
} from './shared';

// Municipal reconciliation (migration 223) inside Smart Utilities. Every figure comes from
// confirmed statements and the deterministic engine; nothing here is AI-calculated. Confirmed
// credit, unapplied payments, estimates and suspected errors are shown separately and labelled.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const CLASS_LABEL: Record<string, [string, 'good' | 'warn' | 'bad' | 'neutral']> = {
  confirmed_credit: ['Confirmed credit', 'good'],
  unapplied_payment: ['Payment not applied', 'warn'],
  estimated_overcharge: ['Estimated overcharge', 'warn'],
  suspected_error: ['Needs investigation', 'neutral'],
  refund_due: ['Agreed credit outstanding', 'bad'],
  tenant_credit: ['Tenant credit', 'neutral'],
};
const STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  investigating: 'Investigating',
  disputed: 'Disputed',
  dismissed: 'Dismissed',
  resolved: 'Resolved',
  cleared: 'Cleared',
  needs_review: 'Awaiting review',
  confirmed: 'Confirmed',
  superseded: 'Superseded',
  rejected: 'Rejected',
  draft: 'Draft',
  approved: 'Approved',
  submitted: 'Submitted',
  acknowledged: 'Acknowledged',
  cancelled: 'Cancelled',
};
const n = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));

export function MunicipalSection({ propertyId }: { propertyId: string }) {
  const [list, setList] = useState<Any | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    const res = await api(`/api/v1/properties/${propertyId}/municipal-accounts`, 'GET');
    if (!res.ok) return setError(errorMessage(res.data, 'Could not load municipal accounts.'));
    setError(null);
    setList(res.data);
    if (!selected && res.data.accounts?.length) setSelected(res.data.accounts[0].id);
  }, [propertyId, selected]);
  useEffect(() => void load(), [load]);

  return (
    <Panel
      id="municipal-reconciliation"
      title="Municipal accounts & reconciliation"
      description="Checks each confirmed municipal statement against the previous one, your payments and your meter readings. Estimates are never shown as credit."
      actions={
        list?.canManage ? (
          <Button size="sm" variant="secondary" onClick={() => setAdding((v) => !v)}>
            {adding ? 'Close' : 'Add account'}
          </Button>
        ) : null
      }
    >
      {error ? <div className={errorClass}>{error}</div> : null}
      {!list ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
      {adding ? (
        <AddAccount
          propertyId={propertyId}
          onDone={() => {
            setAdding(false);
            void load();
          }}
        />
      ) : null}
      {list && list.accounts.length === 0 && !adding ? (
        <p className="text-sm text-muted-foreground">
          No municipal account yet. Add the water/electricity account to start reconciling
          statements.
        </p>
      ) : null}
      {list?.accounts?.length ? (
        <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="Municipal accounts">
          {list.accounts.map((a: Any) => (
            <button
              key={a.id}
              role="tab"
              aria-selected={selected === a.id}
              onClick={() => setSelected(a.id)}
              className={`rounded-md border px-3 py-1.5 text-left text-xs ${selected === a.id ? 'border-primary bg-primary/10' : 'border-light-border dark:border-dark-border'}`}
            >
              <div className="font-medium">
                {a.municipality_name ?? a.municipality_code} {a.accountNumberMasked}
              </div>
              <div className="text-muted-foreground">
                {a.latestConfirmed
                  ? `Balance ${fmtRand(n(a.latestConfirmed.closingBalance))}`
                  : 'No confirmed statement'}
                {a.openFindings
                  ? ` · ${a.openFindings} finding${a.openFindings === 1 ? '' : 's'}`
                  : ''}
                {a.awaitingReview ? ` · ${a.awaitingReview} to review` : ''}
              </div>
            </button>
          ))}
        </div>
      ) : null}
      {selected ? (
        <AccountDetail key={selected} accountId={selected} onChanged={() => void load()} />
      ) : null}
    </Panel>
  );
}

function AddAccount({ propertyId, onDone }: { propertyId: string; onDone: () => void }) {
  const [f, setF] = useState({
    municipalityCode: '',
    municipalityName: '',
    accountNumber: '',
    accountHolder: '',
    responsibility: 'landlord',
    water: true,
    electricity: true,
  });
  const [msg, setMsg] = useState<string | null>(null);
  async function save() {
    const services = [
      f.water ? 'water' : null,
      f.electricity ? 'electricity' : null,
      'sanitation',
      'refuse',
    ].filter(Boolean);
    const res = await api(`/api/v1/properties/${propertyId}/municipal-accounts`, 'POST', {
      municipalityCode:
        f.municipalityCode || f.municipalityName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      municipalityName: f.municipalityName || null,
      accountNumber: f.accountNumber,
      accountHolder: f.accountHolder || null,
      services,
      responsibility: f.responsibility,
    });
    if (!res.ok) return setMsg(errorMessage(res.data));
    onDone();
  }
  return (
    <div className="mb-4 grid gap-3 rounded-md border border-light-border p-3 sm:grid-cols-2 dark:border-dark-border">
      <label className={labelClass}>
        Municipality
        <input
          className={inputClass}
          value={f.municipalityName}
          onChange={(e) => setF({ ...f, municipalityName: e.target.value })}
          placeholder="e.g. City of Tshwane"
        />
      </label>
      <label className={labelClass}>
        Account number
        <input
          className={inputClass}
          value={f.accountNumber}
          onChange={(e) => setF({ ...f, accountNumber: e.target.value })}
          autoComplete="off"
        />
      </label>
      <label className={labelClass}>
        Account holder (as on the bill)
        <input
          className={inputClass}
          value={f.accountHolder}
          onChange={(e) => setF({ ...f, accountHolder: e.target.value })}
        />
      </label>
      <label className={labelClass}>
        Who pays the municipal charges?
        <select
          className={inputClass}
          value={f.responsibility}
          onChange={(e) => setF({ ...f, responsibility: e.target.value })}
        >
          <option value="landlord">Landlord</option>
          <option value="tenant">Recovered from tenants</option>
          <option value="shared">Shared</option>
        </select>
      </label>
      <div className="flex gap-4 text-xs">
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={f.water}
            onChange={(e) => setF({ ...f, water: e.target.checked })}
          />{' '}
          Water
        </label>
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={f.electricity}
            onChange={(e) => setF({ ...f, electricity: e.target.checked })}
          />{' '}
          Electricity
        </label>
      </div>
      <div className="flex items-center gap-2 sm:col-span-2">
        <Button
          size="sm"
          onClick={() => void save()}
          disabled={!f.accountNumber || !f.municipalityName}
        >
          Save account
        </Button>
        {msg ? (
          <span className="text-xs text-light-danger dark:text-dark-danger">{msg}</span>
        ) : null}
      </div>
    </div>
  );
}

function AccountDetail({ accountId, onChanged }: { accountId: string; onChanged: () => void }) {
  const [d, setD] = useState<Any | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [tab, setTab] = useState<
    'findings' | 'statements' | 'payments' | 'history' | 'disputes' | 'settings'
  >('findings');
  const [picked, setPicked] = useState<string[]>([]);
  const load = useCallback(async () => {
    const res = await api(`/api/v1/municipal-accounts/${accountId}`, 'GET');
    if (!res.ok) return setMsg(errorMessage(res.data, 'Could not load the account.'));
    setD(res.data);
  }, [accountId]);
  useEffect(() => void load(), [load]);
  const refresh = () => {
    void load();
    onChanged();
  };
  if (!d)
    return msg ? (
      <div className={errorClass}>{msg}</div>
    ) : (
      <p className="text-sm text-muted-foreground">Loading account…</p>
    );

  const open = d.findings.filter((f: Any) =>
    ['open', 'investigating', 'disputed'].includes(f.status),
  );
  const sum = (cls: string) =>
    open
      .filter((f: Any) => f.classification === cls)
      .reduce((t: number, f: Any) => t + (n(f.amount) ?? 0), 0);
  const latest = d.statements.find((s: Any) => s.status === 'confirmed');

  async function reconcile() {
    setMsg('Reconciling…');
    const res = await api(`/api/v1/municipal-accounts/${accountId}/reconcile`, 'POST');
    setMsg(
      res.ok
        ? `Done: ${res.data.findingsNew} new, ${res.data.findingsCleared} cleared, ${res.data.findingsOpen} open.`
        : errorMessage(res.data),
    );
    refresh();
  }
  async function prepareDispute() {
    const res = await api(`/api/v1/municipal-accounts/${accountId}/disputes`, 'POST', {
      findingIds: picked,
    });
    setMsg(
      res.ok
        ? 'Draft dispute prepared. Nothing has been sent — review and approve it under Disputes.'
        : errorMessage(res.data),
    );
    if (res.ok) {
      setPicked([]);
      setTab('disputes');
      refresh();
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-6">
        <Stat
          label="Latest confirmed balance"
          value={latest ? fmtRand(n(latest.closing_balance)) : '—'}
          hint={latest ? `Period ending ${latest.period_end}` : 'Confirm a statement'}
        />
        <Stat
          label="Confirmed credit"
          value={fmtRand(sum('confirmed_credit'))}
          hint="Shown on the municipal statement"
        />
        <Stat
          label="Payments not applied"
          value={fmtRand(sum('unapplied_payment'))}
          hint="Not yet on the account"
        />
        <Stat
          label="Estimated overcharges"
          value={fmtRand(sum('estimated_overcharge'))}
          hint="Our estimate, not credit"
        />
        <Stat
          label="Agreed credit outstanding"
          value={fmtRand(sum('refund_due'))}
          hint="From resolved disputes"
        />
        <Stat
          label="To investigate"
          value={String(open.filter((f: Any) => f.classification === 'suspected_error').length)}
          hint={`${d.statements.filter((s: Any) => s.status === 'needs_review').length} statement(s) to review`}
        />
      </div>
      <OutstandingTasks d={d} open={open} onGo={setTab} />
      <div className="flex flex-wrap items-center gap-2">
        {(['findings', 'statements', 'payments', 'history', 'disputes', 'settings'] as const).map(
          (t) => (
            <Button
              key={t}
              size="sm"
              variant={tab === t ? 'primary' : 'secondary'}
              onClick={() => setTab(t)}
            >
              {
                {
                  findings: `Findings (${open.length})`,
                  statements: 'Statements',
                  payments: 'Payments',
                  history: 'Credit history',
                  disputes: `Disputes (${d.disputes.length})`,
                  settings: 'Settings',
                }[t]
              }
            </Button>
          ),
        )}
        {d.canManage ? (
          <Button size="sm" variant="secondary" onClick={() => void reconcile()}>
            Reconcile now
          </Button>
        ) : null}
      </div>
      {msg ? <div className={noteClass}>{msg}</div> : null}

      {tab === 'findings' ? (
        <div className="space-y-3">
          {d.canManage && picked.length ? (
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => void prepareDispute()}>
                Prepare dispute ({picked.length})
              </Button>
              <span className="text-xs text-muted-foreground">Creates a draft only.</span>
            </div>
          ) : null}
          {d.findings.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No findings. Confirm statements and record payments, then reconcile.
            </p>
          ) : null}
          {d.findings.map((f: Any) => (
            <FindingCard
              key={f.id}
              f={f}
              responsibility={d.account.responsibility}
              agreedDispute={d.disputes.find(
                (x: Any) =>
                  x.status === 'resolved' &&
                  (x.finding_ids ?? []).includes(f.id) &&
                  (n(x.agreed_credit_amount) ?? 0) > 0,
              )}
              allocatedForCap={(() => {
                // Credits already given against the same cap: the finding itself (confirmed credit) or
                // every finding on the agreed dispute (the agreed amount is shared).
                const dispute = d.disputes.find(
                  (x: Any) =>
                    x.status === 'resolved' &&
                    (x.finding_ids ?? []).includes(f.id) &&
                    (n(x.agreed_credit_amount) ?? 0) > 0,
                );
                const ids: string[] =
                  f.classification === 'confirmed_credit' || !dispute
                    ? [f.id]
                    : dispute.finding_ids;
                return ids.reduce((t, id) => t + (n(d.allocations?.[id]) ?? 0), 0);
              })()}
              canManage={d.canManage}
              picked={picked.includes(f.id)}
              onPick={(on) => setPicked((p) => (on ? [...p, f.id] : p.filter((x) => x !== f.id)))}
              onChanged={refresh}
              setMsg={setMsg}
            />
          ))}
        </div>
      ) : null}
      {tab === 'statements' ? (
        <Statements d={d} accountId={accountId} onChanged={refresh} setMsg={setMsg} />
      ) : null}
      {tab === 'payments' ? (
        <Payments d={d} accountId={accountId} onChanged={refresh} setMsg={setMsg} />
      ) : null}
      {tab === 'history' ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="py-1">Period ending</th>
                <th>Closing balance</th>
                <th>Credit b/f</th>
                <th>Credit c/f</th>
              </tr>
            </thead>
            <tbody>
              {d.history.map((h: Any) => (
                <tr
                  key={h.periodEnd}
                  className="border-t border-light-border dark:border-dark-border"
                >
                  <td className="py-1">{h.periodEnd}</td>
                  <td>
                    {fmtRand(n(h.closingBalance))}{' '}
                    {h.inCredit ? <Badge tone="good">in credit</Badge> : null}
                  </td>
                  <td>
                    {h.creditBroughtForward === null ? '—' : fmtRand(n(h.creditBroughtForward))}
                  </td>
                  <td>
                    {h.creditCarriedForward === null ? '—' : fmtRand(n(h.creditCarriedForward))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {d.history.length === 0 ? (
            <p className="text-sm text-muted-foreground">No confirmed statements yet.</p>
          ) : null}
        </div>
      ) : null}
      {tab === 'disputes' ? <Disputes d={d} onChanged={refresh} setMsg={setMsg} /> : null}
      {tab === 'settings' ? (
        <Settings d={d} accountId={accountId} onChanged={refresh} setMsg={setMsg} />
      ) : null}
    </div>
  );
}

function FindingCard({
  f,
  responsibility,
  agreedDispute,
  allocatedForCap,
  canManage,
  picked,
  onPick,
  onChanged,
  setMsg,
}: {
  f: Any;
  responsibility: string;
  agreedDispute: Any | undefined;
  allocatedForCap: number;
  canManage: boolean;
  picked: boolean;
  onPick: (on: boolean) => void;
  onChanged: () => void;
  setMsg: (m: string) => void;
}) {
  const [cls, tone] = CLASS_LABEL[f.classification] ?? [f.classification, 'neutral'];
  const active = ['open', 'investigating', 'disputed'].includes(f.status);
  async function decide(action: string) {
    const note =
      action === 'dismiss' || action === 'resolve'
        ? window.prompt(
            action === 'dismiss'
              ? 'Why is this not an issue?'
              : 'What was the outcome? (quote the municipal reference)',
          )
        : null;
    if ((action === 'dismiss' || action === 'resolve') && !note) return;
    const res = await api(`/api/v1/municipal-findings/${f.id}`, 'POST', { action, note });
    setMsg(res.ok ? 'Saved.' : errorMessage(res.data));
    onChanged();
  }
  // Money that may be passed to tenants (same rule as migration 224): a confirmed credit, or the
  // credit the municipality agreed on a resolved dispute. Never an estimate; never on a landlord-only
  // account. Suggestions are re-split over what is still available, to the cent.
  const capRand =
    f.classification === 'confirmed_credit'
      ? (n(f.amount) ?? 0)
      : agreedDispute
        ? (n(agreedDispute.agreed_credit_amount) ?? 0)
        : 0;
  const availableCents = Math.max(0, Math.round(capRand * 100) - Math.round(allocatedForCap * 100));
  const canCreditTenants =
    responsibility !== 'landlord' &&
    (f.tenant_impact?.leases?.length ?? 0) > 0 &&
    capRand > 0 &&
    availableCents > 0 &&
    !['dismissed', 'cleared'].includes(f.status);
  async function allocate() {
    const leases = f.tenant_impact?.leases ?? [];
    const split = suggestTenantSplit(
      BigInt(availableCents),
      leases.map((l: Any) => ({ leaseId: l.leaseId, chargedCents: BigInt(l.chargedCents) })),
    );
    const plan = split.filter((x) => x.suggestedCents > 0n);
    const note = window.prompt(
      `Pass R${(availableCents / 100).toFixed(2)} to ${plan.length} lease(s) in proportion to their utility charges. Reason (recorded in the audit trail):`,
    );
    if (!note) return;
    const allocations = plan.map((x) => ({
      leaseId: x.leaseId,
      amount: (Number(x.suggestedCents) / 100).toFixed(2),
    }));
    const res = await api(`/api/v1/municipal-findings/${f.id}`, 'POST', {
      action: 'allocate_tenant_credit',
      note,
      allocations,
    });
    setMsg(
      res.ok
        ? `Created ${res.data.result} tenant credit(s). Each is deducted from that lease's next utility charge.`
        : errorMessage(res.data),
    );
    onChanged();
  }
  return (
    <div
      className={`rounded-md border p-3 ${active ? 'border-light-border dark:border-dark-border' : 'border-dashed border-light-border opacity-70 dark:border-dark-border'}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2">
          {canManage &&
          ['open', 'investigating'].includes(f.status) &&
          f.classification !== 'confirmed_credit' ? (
            <input
              type="checkbox"
              aria-label="Include in dispute"
              className="mt-1"
              checked={picked}
              onChange={(e) => onPick(e.target.checked)}
            />
          ) : null}
          <div>
            <div className="text-sm font-medium">{f.title}</div>
            <div className="mt-1 flex flex-wrap gap-1">
              <Badge tone={tone}>{cls}</Badge>
              <Badge tone="neutral">{f.certainty}</Badge>
              <Badge tone="neutral">{STATUS_LABEL[f.status] ?? f.status}</Badge>
              {f.service ? <Badge tone="neutral">{f.service}</Badge> : null}
            </div>
          </div>
        </div>
        <div className="text-right text-sm font-semibold">
          {f.amount === null ? '' : fmtRand(n(f.amount))}
        </div>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{f.explanation}</p>
      <p className="mt-1 text-xs">
        <span className="font-medium">Next step:</span> {f.recommended_action}
      </p>
      <details className="mt-1 text-xs">
        <summary className="cursor-pointer text-muted-foreground">Calculation and evidence</summary>
        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-muted/40 p-2 text-[11px]">
          {JSON.stringify({ calculation: f.calculation, evidence: f.evidence }, null, 2)}
        </pre>
      </details>
      {f.tenant_impact?.leases?.length ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Tenants were charged for this period ({f.tenant_impact.leases.length} lease(s)).{' '}
          {f.tenant_impact.basis}
        </p>
      ) : null}
      {allocatedForCap > 0 || (capRand > 0 && f.tenant_impact?.leases?.length) ? (
        <p className="mt-1 text-xs">
          <span className="font-medium">Tenant credit:</span> {fmtRand(allocatedForCap)} given of{' '}
          {fmtRand(capRand)}{' '}
          {f.classification === 'confirmed_credit'
            ? '(confirmed credit)'
            : '(credit agreed by the municipality)'}
          {availableCents > 0 ? ` · ${fmtRand(availableCents / 100)} still available` : ''}
        </p>
      ) : null}
      {responsibility === 'landlord' && f.classification === 'confirmed_credit' ? (
        <p className="mt-1 text-xs text-muted-foreground">
          This account is paid by the landlord alone, so its credit belongs to the landlord.
        </p>
      ) : null}
      {f.classification !== 'confirmed_credit' && f.status === 'resolved' && !agreedDispute ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Not money yet: only a credit the municipality agrees on a resolved dispute can be passed
          to tenants.
        </p>
      ) : null}
      {canManage ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {f.status === 'open' ? (
            <Button size="sm" variant="secondary" onClick={() => void decide('investigate')}>
              Investigate
            </Button>
          ) : null}
          {['open', 'investigating', 'cleared'].includes(f.status) ? (
            <Button size="sm" variant="secondary" onClick={() => void decide('dismiss')}>
              Dismiss
            </Button>
          ) : null}
          {active ? (
            <Button size="sm" variant="secondary" onClick={() => void decide('resolve')}>
              Record outcome
            </Button>
          ) : null}
          {['dismissed', 'resolved', 'cleared'].includes(f.status) ? (
            <Button size="sm" variant="secondary" onClick={() => void decide('reopen')}>
              Reopen
            </Button>
          ) : null}
          {canCreditTenants ? (
            <Button size="sm" variant="secondary" onClick={() => void allocate()}>
              Credit tenants (needs approval rights)
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Statements({
  d,
  accountId,
  onChanged,
  setMsg,
}: {
  d: Any;
  accountId: string;
  onChanged: () => void;
  setMsg: (m: string) => void;
}) {
  const [csv, setCsv] = useState('');
  const [reviewing, setReviewing] = useState<string | null>(null);
  async function upload(file: File) {
    const form = new FormData();
    form.append('file', file);
    setMsg('Uploading and scanning…');
    const res = await fetch(`/api/v1/municipal-accounts/${accountId}/statements`, {
      method: 'POST',
      body: form,
    });
    const data = await res.json().catch(() => null);
    setMsg(
      res.ok
        ? data?.duplicate
          ? 'This file was already uploaded.'
          : 'Statement saved for review. Check the figures, then confirm it.'
        : errorMessage(data),
    );
    onChanged();
  }
  async function importCsv() {
    const res = await api(`/api/v1/municipal-accounts/${accountId}/statements`, 'POST', {
      format: 'csv',
      csv,
    });
    setMsg(
      res.ok
        ? `Imported ${res.data.created.length} statement(s); ${res.data.duplicates.length} already present.${res.data.errors.length ? ` Problems: ${res.data.errors.join(' ')}` : ''}`
        : errorMessage(res.data),
    );
    if (res.ok) setCsv('');
    onChanged();
  }
  async function act(id: string, action: 'confirm' | 'reject') {
    const note =
      action === 'reject' ? window.prompt('Why is this statement being rejected?') : null;
    if (action === 'reject' && !note) return;
    const res = await api(`/api/v1/municipal-statements/${id}`, 'POST', { action, note });
    setMsg(
      res.ok
        ? action === 'confirm'
          ? 'Confirmed and reconciled.'
          : 'Rejected.'
        : errorMessage(res.data),
    );
    onChanged();
  }
  return (
    <div className="space-y-3">
      {d.canManage ? (
        <div className="grid gap-3 md:grid-cols-2">
          <label className={labelClass}>
            Upload a statement (PDF, JPEG or PNG)
            <input
              type="file"
              accept="application/pdf,image/jpeg,image/png"
              className="mt-1 block text-xs"
              onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])}
            />
          </label>
          <label className={labelClass}>
            Or paste CSV (account_number, statement_date, period_start, period_end, opening_balance,
            closing_balance, line_type, service, description, amount, …)
            <textarea
              className={`${inputClass} h-16 font-mono`}
              value={csv}
              onChange={(e) => setCsv(e.target.value)}
            />
            <Button
              size="sm"
              variant="secondary"
              className="mt-1"
              disabled={csv.length < 10}
              onClick={() => void importCsv()}
            >
              Import CSV
            </Button>
          </label>
        </div>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="py-1">Period</th>
              <th>Status</th>
              <th>Opening</th>
              <th>Closing</th>
              <th>Source</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {d.statements.map((s: Any) => (
              <tr
                key={s.id}
                className="border-t border-light-border align-top dark:border-dark-border"
              >
                <td className="py-1">
                  {s.period_start ?? '?'} → {s.period_end ?? '?'}
                  <div className="text-[11px] text-muted-foreground">
                    dated {s.statement_date ?? '?'}
                  </div>
                </td>
                <td>
                  <Badge
                    tone={
                      s.status === 'confirmed'
                        ? 'good'
                        : s.status === 'needs_review'
                          ? 'warn'
                          : 'neutral'
                    }
                  >
                    {STATUS_LABEL[s.status]}
                  </Badge>
                  {s.review_issues?.length && s.status === 'needs_review' ? (
                    <ul className="mt-1 list-disc pl-4 text-[11px] text-muted-foreground">
                      {s.review_issues.map((i: string) => (
                        <li key={i}>{i}</li>
                      ))}
                    </ul>
                  ) : null}
                </td>
                <td>{fmtRand(n(s.opening_balance))}</td>
                <td>{fmtRand(n(s.closing_balance))}</td>
                <td className="text-xs">
                  {s.source}
                  {s.extraction_confidence !== null
                    ? ` · ${Math.round(Number(s.extraction_confidence) * 100)}%`
                    : ''}
                </td>
                <td className="space-x-1 whitespace-nowrap">
                  {d.canManage && s.status === 'needs_review' ? (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setReviewing(reviewing === s.id ? null : s.id)}
                      >
                        Review
                      </Button>
                      <Button size="sm" onClick={() => void act(s.id, 'confirm')}>
                        Confirm
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void act(s.id, 'reject')}
                      >
                        Reject
                      </Button>
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {d.statements.length === 0 ? (
          <p className="text-sm text-muted-foreground">No statements yet.</p>
        ) : null}
      </div>
      {reviewing ? (
        <ReviewStatement
          id={reviewing}
          onSaved={() => {
            setReviewing(null);
            onChanged();
          }}
          setMsg={setMsg}
        />
      ) : null}
      {d.inbound?.length ? (
        <p className="text-xs text-muted-foreground">
          Last statement e-mail: {fmtDateTime(d.inbound[0].received_at)} ({d.inbound[0].status}).
        </p>
      ) : null}
    </div>
  );
}

function ReviewStatement({
  id,
  onSaved,
  setMsg,
}: {
  id: string;
  onSaved: () => void;
  setMsg: (m: string) => void;
}) {
  const [s, setS] = useState<Any | null>(null);
  const [lines, setLines] = useState<Any[]>([]);
  useEffect(() => {
    void api(`/api/v1/municipal-statements/${id}`, 'GET').then((res) => {
      if (!res.ok) return setMsg(errorMessage(res.data));
      setS(res.data.statement);
      setLines(
        res.data.lines.map((l: Any) => ({
          lineType: l.line_type,
          service: l.service,
          description: l.description,
          amount: String(l.amount),
          quantity: l.quantity === null ? '' : String(l.quantity),
          unit: l.unit ?? '',
          rate: l.rate === null ? '' : String(l.rate),
          // Kept through "Save corrections" (the save replaces every line).
          tariffCode: l.tariff_code ?? '',
          meterNumber: l.meter_number ?? '',
          readingPrevious:
            l.reading_previous === null || l.reading_previous === undefined
              ? ''
              : String(l.reading_previous),
          readingCurrent:
            l.reading_current === null || l.reading_current === undefined
              ? ''
              : String(l.reading_current),
          meterMultiplier:
            l.meter_multiplier === null || l.meter_multiplier === undefined
              ? ''
              : String(l.meter_multiplier),
          readingType: l.reading_type ?? '',
          lineDate: l.line_date ?? '',
          reference: l.reference ?? '',
        })),
      );
    });
  }, [id, setMsg]);
  if (!s) return null;
  const field = (k: string, label: string, type = 'text') => (
    <label className={labelClass} key={k}>
      {label}
      <input
        type={type}
        className={inputClass}
        value={s[k] ?? ''}
        onChange={(e) => setS({ ...s, [k]: e.target.value || null })}
      />
    </label>
  );
  async function save() {
    const res = await api(`/api/v1/municipal-statements/${id}`, 'PATCH', {
      statementDate: s.statement_date,
      periodStart: s.period_start,
      periodEnd: s.period_end,
      dueDate: s.due_date,
      openingBalance: s.opening_balance,
      closingBalance: s.closing_balance,
      creditBroughtForward: s.credit_brought_forward,
      creditCarriedForward: s.credit_carried_forward,
      lines: lines.map((l) => ({
        lineType: l.lineType,
        service: l.service,
        description: l.description,
        amount: l.amount,
        quantity: l.quantity === '' ? null : Number(l.quantity),
        unit: l.unit || null,
        rate: l.rate === '' ? null : Number(l.rate),
        tariffCode: l.tariffCode || null,
        meterNumber: l.meterNumber || null,
        readingPrevious: l.readingPrevious === '' ? null : Number(l.readingPrevious),
        readingCurrent: l.readingCurrent === '' ? null : Number(l.readingCurrent),
        meterMultiplier: l.meterMultiplier === '' ? null : Number(l.meterMultiplier),
        readingType: l.readingType || null,
        lineDate: l.lineDate || null,
        reference: l.reference || null,
      })),
    });
    setMsg(
      res.ok
        ? 'Saved. Confirm the statement when it matches the document.'
        : errorMessage(res.data),
    );
    if (res.ok) onSaved();
  }
  return (
    <div className="space-y-3 rounded-md border border-light-border p-3 dark:border-dark-border">
      {s.document_id ? (
        <a
          className="text-xs underline"
          href={`/api/v1/documents/${s.document_id}`}
          target="_blank"
          rel="noreferrer"
        >
          Open the original document
        </a>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {field('statement_date', 'Statement date', 'date')}
        {field('period_start', 'Period start', 'date')}
        {field('period_end', 'Period end', 'date')}
        {field('due_date', 'Due date', 'date')}
        {field('opening_balance', 'Opening balance (credit = negative)')}
        {field('closing_balance', 'Closing balance (credit = negative)')}
        {field('credit_brought_forward', 'Credit brought forward')}
        {field('credit_carried_forward', 'Credit carried forward')}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th>Type</th>
              <th>Service</th>
              <th>Description</th>
              <th>Amount (payments negative)</th>
              <th>Qty</th>
              <th>Unit</th>
              <th>Rate</th>
              <th>Tariff code</th>
              <th>Meter</th>
              <th>Prev. reading</th>
              <th>Curr. reading</th>
              <th>Multiplier</th>
              <th>Actual/estimated</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={i}>
                {(
                  [
                    'lineType',
                    'service',
                    'description',
                    'amount',
                    'quantity',
                    'unit',
                    'rate',
                    'tariffCode',
                    'meterNumber',
                    'readingPrevious',
                    'readingCurrent',
                    'meterMultiplier',
                    'readingType',
                  ] as const
                ).map((k) => (
                  <td key={k}>
                    <input
                      aria-label={k}
                      className={`${inputClass} min-w-16`}
                      value={l[k]}
                      onChange={(e) =>
                        setLines(lines.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)))
                      }
                    />
                  </td>
                ))}
                <td>
                  <button
                    className="text-light-danger"
                    onClick={() => setLines(lines.filter((_, j) => j !== i))}
                    aria-label="Remove line"
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <Button
          size="sm"
          variant="secondary"
          className="mt-1"
          onClick={() =>
            setLines([
              ...lines,
              {
                lineType: 'charge',
                service: 'water',
                description: '',
                amount: '0.00',
                quantity: '',
                unit: '',
                rate: '',
                readingType: '',
                lineDate: '',
                reference: '',
              },
            ])
          }
        >
          Add line
        </Button>
      </div>
      <Button size="sm" onClick={() => void save()}>
        Save corrections
      </Button>
    </div>
  );
}

function Payments({
  d,
  accountId,
  onChanged,
  setMsg,
}: {
  d: Any;
  accountId: string;
  onChanged: () => void;
  setMsg: (m: string) => void;
}) {
  const [f, setF] = useState({ paidOn: '', amount: '', reference: '' });
  async function add() {
    const res = await api(`/api/v1/municipal-accounts/${accountId}/payments`, 'POST', {
      paidOn: f.paidOn,
      amount: f.amount,
      reference: f.reference || null,
    });
    setMsg(
      res.ok
        ? 'Payment recorded. Reconcile to check it against the statements.'
        : errorMessage(res.data),
    );
    if (res.ok) {
      setF({ paidOn: '', amount: '', reference: '' });
      onChanged();
    }
  }
  async function remove(id: string) {
    if (!window.confirm('Remove this payment record?')) return;
    const res = await fetch(`/api/v1/municipal-accounts/${accountId}/payments?paymentId=${id}`, {
      method: 'DELETE',
    });
    setMsg(res.ok ? 'Removed.' : errorMessage(await res.json().catch(() => null)));
    onChanged();
  }
  return (
    <div className="space-y-3">
      {d.canManage ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className={labelClass}>
            Paid on
            <input
              type="date"
              className={inputClass}
              value={f.paidOn}
              onChange={(e) => setF({ ...f, paidOn: e.target.value })}
            />
          </label>
          <label className={labelClass}>
            Amount (R)
            <input
              className={inputClass}
              inputMode="decimal"
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
          </label>
          <label className={labelClass}>
            Reference
            <input
              className={inputClass}
              value={f.reference}
              onChange={(e) => setF({ ...f, reference: e.target.value })}
            />
          </label>
          <Button size="sm" onClick={() => void add()} disabled={!f.paidOn || !f.amount}>
            Record payment
          </Button>
        </div>
      ) : null}
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-muted-foreground">
            <th className="py-1">Paid on</th>
            <th>Amount</th>
            <th>Reference</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {d.payments.map((p: Any) => (
            <tr key={p.id} className="border-t border-light-border dark:border-dark-border">
              <td className="py-1">{p.paid_on}</td>
              <td>{fmtRand(n(p.amount))}</td>
              <td>{p.reference ?? '—'}</td>
              <td>
                {d.canManage ? (
                  <Button size="sm" variant="secondary" onClick={() => void remove(p.id)}>
                    Remove
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.payments.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Record the payments you made to the municipality so missing allocations can be found.
        </p>
      ) : null}
    </div>
  );
}

function Disputes({
  d,
  onChanged,
  setMsg,
}: {
  d: Any;
  onChanged: () => void;
  setMsg: (m: string) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      {d.disputes.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No disputes. Tick findings and press “Prepare dispute”.
        </p>
      ) : null}
      {d.disputes.map((x: Any) => (
        <div
          key={x.id}
          className="rounded-md border border-light-border p-3 dark:border-dark-border"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium">{x.subject}</div>
            <div className="flex items-center gap-2">
              <Badge
                tone={
                  x.status === 'resolved' ? 'good' : x.status === 'rejected' ? 'bad' : 'neutral'
                }
              >
                {STATUS_LABEL[x.status]}
              </Badge>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setOpenId(openId === x.id ? null : x.id)}
              >
                {openId === x.id ? 'Close' : 'Open'}
              </Button>
            </div>
          </div>
          <div className="text-xs text-muted-foreground">
            {x.amount_disputed ? `Amount in question ${fmtRand(n(x.amount_disputed))} · ` : ''}
            {x.municipal_reference ? `Municipal reference ${x.municipal_reference} · ` : ''}
            {x.submitted_at
              ? `Submitted ${fmtDateTime(x.submitted_at)} (${x.submission_channel})`
              : 'Not submitted'}
          </div>
          {openId === x.id ? (
            <DisputeDetail
              id={x.id}
              canManage={d.canManage}
              onChanged={onChanged}
              setMsg={setMsg}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

function DisputeDetail({
  id,
  canManage,
  onChanged,
  setMsg,
}: {
  id: string;
  canManage: boolean;
  onChanged: () => void;
  setMsg: (m: string) => void;
}) {
  const [x, setX] = useState<Any | null>(null);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const load = useCallback(async () => {
    const res = await api(`/api/v1/municipal-disputes/${id}`, 'GET');
    if (!res.ok) return setMsg(errorMessage(res.data));
    setX(res.data);
    setSubject(res.data.dispute.subject);
    setBody(res.data.dispute.body);
  }, [id, setMsg]);
  useEffect(() => void load(), [load]);
  if (!x) return null;
  const st = x.dispute.status as string;
  async function move(to: string, extra: Record<string, unknown> = {}) {
    const res = await api(`/api/v1/municipal-disputes/${id}`, 'POST', { to, ...extra });
    setMsg(res.ok ? `Dispute ${STATUS_LABEL[to]?.toLowerCase() ?? to}.` : errorMessage(res.data));
    void load();
    onChanged();
  }
  async function saveDraft() {
    const res = await api(`/api/v1/municipal-disputes/${id}`, 'PATCH', { subject, body });
    setMsg(res.ok ? 'Draft saved.' : errorMessage(res.data));
    void load();
  }
  const ask = (q: string) => window.prompt(q) ?? '';
  return (
    <div className="mt-2 space-y-2">
      {st === 'draft' && canManage ? (
        <>
          <input
            className={inputClass}
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            aria-label="Subject"
          />
          <textarea
            className={`${inputClass} h-64 font-mono text-xs`}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            aria-label="Dispute text"
          />
        </>
      ) : (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 text-xs">
          {x.dispute.body}
        </pre>
      )}
      <p className="text-xs text-muted-foreground">
        Authorised municipal recipients:{' '}
        {x.recipients.length
          ? x.recipients.map((r: Any) => r.email).join(', ')
          : 'none — add them under Municipal submissions → Recipients, or submit manually and record it here.'}
      </p>
      {canManage ? (
        <div className="flex flex-wrap gap-2">
          {st === 'draft' ? (
            <>
              <Button size="sm" variant="secondary" onClick={() => void saveDraft()}>
                Save draft
              </Button>
              <Button size="sm" onClick={() => void move('approved')}>
                Approve (manager/owner)
              </Button>
              <Button size="sm" variant="secondary" onClick={() => void move('cancelled')}>
                Cancel
              </Button>
            </>
          ) : null}
          {st === 'approved' ? (
            <>
              <Button
                size="sm"
                disabled={!x.recipients.length}
                onClick={() =>
                  window.confirm(
                    'Send the approved dispute by e-mail to the authorised municipal recipients?',
                  ) && void move('submitted', { channel: 'email' })
                }
              >
                Submit by e-mail
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  window.confirm(
                    'Record that you submitted this yourself (counter, portal or own e-mail)?',
                  ) && void move('submitted', { channel: 'manual' })
                }
              >
                I submitted it myself
              </Button>
              <Button size="sm" variant="secondary" onClick={() => void move('draft')}>
                Withdraw approval
              </Button>
            </>
          ) : null}
          {st === 'submitted' ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                const reference = ask('Municipal reference number from their acknowledgement:');
                if (reference) void move('acknowledged', { reference });
              }}
            >
              Record acknowledgement
            </Button>
          ) : null}
          {['submitted', 'acknowledged'].includes(st) ? (
            <>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  const note = ask('What did the municipality decide?');
                  const reference = x.dispute.municipal_reference ?? ask('Municipal reference:');
                  const agreed = ask('Agreed credit amount in rand (blank if none):');
                  if (note && reference)
                    void move('resolved', {
                      note,
                      reference,
                      ...(agreed ? { agreedCreditAmount: agreed } : {}),
                    });
                }}
              >
                Record resolution
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  const note = ask('Why was it rejected?');
                  const reference = x.dispute.municipal_reference ?? ask('Municipal reference:');
                  if (note && reference) void move('rejected', { note, reference });
                }}
              >
                Record rejection
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      <ul className="text-[11px] text-muted-foreground">
        {x.events.map((e: Any, i: number) => (
          <li key={i}>
            {fmtDateTime(e.created_at)}: {STATUS_LABEL[e.to_status] ?? e.to_status}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Settings({
  d,
  accountId,
  onChanged,
  setMsg,
}: {
  d: Any;
  accountId: string;
  onChanged: () => void;
  setMsg: (m: string) => void;
}) {
  const a = d.account;
  const [f, setF] = useState({
    balanceTolerance: String(a.balance_tolerance),
    consumptionTolerancePct: String(a.consumption_tolerance_pct),
    highUsageRatio: String(a.high_usage_ratio),
    paymentLagDays: String(a.payment_lag_days),
    responsibility: a.responsibility,
    senderDomains: (a.statement_sender_domains ?? []).join(', '),
  });
  async function save() {
    const res = await api(`/api/v1/municipal-accounts/${accountId}`, 'PATCH', {
      balanceTolerance: Number(f.balanceTolerance),
      consumptionTolerancePct: Number(f.consumptionTolerancePct),
      highUsageRatio: Number(f.highUsageRatio),
      paymentLagDays: Number(f.paymentLagDays),
      responsibility: f.responsibility,
      statementSenderDomains: f.senderDomains
        .split(/[\s,;]+/)
        .map((x: string) => x.trim().toLowerCase().replace(/^@/, ''))
        .filter(Boolean),
    });
    setMsg(res.ok ? 'Saved. Reconcile to apply the new tolerances.' : errorMessage(res.data));
    if (res.ok) onChanged();
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <div className="text-xs sm:col-span-2 lg:col-span-3">
        Account {a.accountNumberMasked} · {a.municipality_name ?? a.municipality_code}
        {a.account_holder ? ` · ${a.account_holder}` : ''}
      </div>
      <label className={labelClass}>
        Ignore balance differences up to (R)
        <input
          className={inputClass}
          value={f.balanceTolerance}
          disabled={!d.canManage}
          onChange={(e) => setF({ ...f, balanceTolerance: e.target.value })}
        />
      </label>
      <label className={labelClass}>
        Meter vs bill tolerance (%)
        <input
          className={inputClass}
          value={f.consumptionTolerancePct}
          disabled={!d.canManage}
          onChange={(e) => setF({ ...f, consumptionTolerancePct: e.target.value })}
        />
      </label>
      <label className={labelClass}>
        Unusual usage above × the recent median
        <input
          className={inputClass}
          value={f.highUsageRatio}
          disabled={!d.canManage}
          onChange={(e) => setF({ ...f, highUsageRatio: e.target.value })}
        />
      </label>
      <label className={labelClass}>
        Days for a payment to reach the statement
        <input
          className={inputClass}
          value={f.paymentLagDays}
          disabled={!d.canManage}
          onChange={(e) => setF({ ...f, paymentLagDays: e.target.value })}
        />
      </label>
      <label className={labelClass}>
        Who pays the municipal charges?
        <select
          className={inputClass}
          value={f.responsibility}
          disabled={!d.canManage}
          onChange={(e) => setF({ ...f, responsibility: e.target.value })}
        >
          <option value="landlord">Landlord</option>
          <option value="tenant">Recovered from tenants</option>
          <option value="shared">Shared</option>
        </select>
      </label>
      <label className={`${labelClass} sm:col-span-2`}>
        Verified sender domains for statement e-mails (comma separated, e.g. durban.gov.za)
        <input
          className={inputClass}
          value={f.senderDomains}
          disabled={!d.canManage}
          placeholder="Empty: any sender is accepted for review, and flagged"
          onChange={(e) => setF({ ...f, senderDomains: e.target.value })}
        />
      </label>
      {d.canManage ? (
        <div className="sm:col-span-2 lg:col-span-3">
          <Button size="sm" onClick={() => void save()}>
            Save settings
          </Button>
        </div>
      ) : null}
      <IntegrationStatus i={d.integration} />
    </div>
  );
}

const PROVIDER_LABEL: Record<string, [string, 'good' | 'warn' | 'bad' | 'neutral']> = {
  real: ['Configured', 'good'],
  mock: ['Development stand-in only', 'warn'],
  unavailable: ['Not configured', 'bad'],
  configured: ['Configured', 'good'],
  not_configured: ['Not configured', 'bad'],
  none: ['None', 'neutral'],
};

/** What is really automated for this account -- nothing here is assumed. */
function IntegrationStatus({ i }: { i: Any }) {
  if (!i) return null;
  const row = (label: string, status: string, note: string) => {
    const [text, tone] = PROVIDER_LABEL[status] ?? [status, 'neutral'];
    return (
      <div className="flex flex-wrap items-start justify-between gap-2 border-t border-light-border py-2 text-xs dark:border-dark-border">
        <div className="min-w-0 flex-1">
          <div className="font-medium">{label}</div>
          <div className="text-muted-foreground">{note}</div>
        </div>
        <Badge tone={tone}>{text}</Badge>
      </div>
    );
  };
  return (
    <div className="sm:col-span-2 lg:col-span-3">
      <div className="mb-1 text-sm font-medium">Integrations and automation</div>
      {row(
        'Statement uploads (malware scanning)',
        i.malwareScanner,
        i.uploadsAccepted
          ? 'Uploaded statements are scanned before they are stored.'
          : 'Uploads are refused until a malware scanner is configured. Enter statements manually or by CSV.',
      )}
      {row(
        'Automatic reading (OCR)',
        i.ocr,
        i.ocr === 'real'
          ? 'Figures are read from uploaded statements and must still be confirmed by a person.'
          : 'Figures are not read automatically; type them in from the document during review.',
      )}
      {row(
        'Statements by e-mail',
        i.inboundEmail,
        i.inboundAddress
          ? `Forward statements to ${i.inboundAddress}. ${i.verifiedSenderDomains.length ? `Only from: ${i.verifiedSenderDomains.join(', ')}.` : 'Any sender is accepted for review and flagged.'}`
          : 'No inbound mail provider is set up for this deployment.',
      )}
      {row(
        'Municipal online account / API',
        i.municipalApi,
        'No municipality API is integrated. Statements come from uploads, e-mail, CSV or manual entry.',
      )}
      {row(
        'Published tariff checks',
        i.tariffSchedules.verified > 0 ? 'configured' : 'not_configured',
        i.tariffSchedules.verified > 0
          ? `${i.tariffSchedules.verified} verified tariff schedule(s) for this municipality. Lines with a matching tariff code are recalculated from the published tariff.`
          : `No verified tariff schedule for this municipality${i.tariffSchedules.unverified ? ` (${i.tariffSchedules.unverified} loaded, awaiting verification)` : ''}. Rate findings are arithmetic and usage checks only, not confirmed tariff errors.`,
      )}
    </div>
  );
}

/** What needs a person now, in the order it blocks reconciliation. */
function OutstandingTasks({
  d,
  open,
  onGo,
}: {
  d: Any;
  open: Any[];
  onGo: (t: 'findings' | 'statements' | 'payments' | 'history' | 'disputes' | 'settings') => void;
}) {
  const review = d.statements.filter((s: Any) => s.status === 'needs_review').length;
  const undecided = open.filter((f: Any) => f.status === 'open').length;
  const drafts = d.disputes.filter((x: Any) => x.status === 'draft').length;
  const approved = d.disputes.filter((x: Any) => x.status === 'approved').length;
  const waiting = d.disputes.filter((x: Any) =>
    ['submitted', 'acknowledged'].includes(x.status),
  ).length;
  const failedMail = (d.inbound ?? []).filter((m: Any) => m.status === 'failed').length;
  const tasks: [string, 'findings' | 'statements' | 'disputes' | 'settings'][] = [];
  if (review) tasks.push([`${review} statement(s) to check and confirm`, 'statements']);
  if (failedMail) tasks.push([`${failedMail} statement e-mail(s) failed to process`, 'statements']);
  if (undecided) tasks.push([`${undecided} finding(s) to review`, 'findings']);
  if (drafts)
    tasks.push([`${drafts} dispute draft(s) awaiting manager/owner approval`, 'disputes']);
  if (approved) tasks.push([`${approved} approved dispute(s) not yet submitted`, 'disputes']);
  if (waiting)
    tasks.push([
      `${waiting} dispute(s) awaiting the municipality — record their reply when it arrives`,
      'disputes',
    ]);
  if (d.integration && !d.integration.uploadsAccepted)
    tasks.push(['Uploads are off until malware scanning is configured', 'settings']);
  if (tasks.length === 0) return null;
  return (
    <div className="rounded-md border border-light-border p-2 text-xs dark:border-dark-border">
      <div className="mb-1 font-medium">Outstanding</div>
      <ul className="space-y-1">
        {tasks.map(([t, tab]) => (
          <li key={t} className="flex flex-wrap items-center justify-between gap-2">
            <span>{t}</span>
            <button type="button" className="underline" onClick={() => onGo(tab)}>
              Open
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
