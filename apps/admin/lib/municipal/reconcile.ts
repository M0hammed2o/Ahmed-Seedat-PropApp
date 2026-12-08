import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  consumptionForPeriod,
  sastDateString,
  sastInstant,
  type MeterReadingPoint,
} from '../smartUtility/consumption';
import { notifyPropertyStaff } from '../notify';
import {
  centsToDecimal,
  ENGINE_VERSION,
  randToCentsExact,
  reconcileMunicipalAccount,
  suggestTenantSplit,
  type DisputeOutcome,
  type Finding,
  type LineInput,
  type MeterEvidence,
  type PaymentInput,
  type StatementInput,
  type TariffSchedule,
} from './engine';

// Loads CONFIRMED evidence for one municipal account, runs the deterministic engine and stores the
// findings idempotently (migration 223). Service-role client: callers authorise first.
//
// Re-run semantics (unique (account_id, dedupe_key)):
//   new finding                      -> inserted 'open'
//   still detected, open/investigating -> figures refreshed
//   still detected, decided (dismissed/resolved/disputed) -> only last_detected_at moves; the
//                                       person's decision is never overwritten
//   detected again after 'cleared'   -> reopened (event 'redetected')
//   open/investigating, no longer detected (e.g. the missing payment now appears) -> 'cleared'
// Identical input produces identical findings and no new rows.

const ACTIVE = new Set(['open', 'investigating']);

const toDate = (d: string, endOfDay = false) => {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  return sastInstant(y, m, day, endOfDay ? 24 : 0);
};

const PAGE = 1000;

/** Fetch every row of a query, page by page (a silently truncated list would invent findings). */
async function allRows<T>(
  query: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  what: string,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query(from, from + PAGE - 1);
    if (error) throw new Error(`${what} lookup failed: ${error.message}`);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) return out;
  }
}

/** Raised when another reconciliation of the same account is already running. */
export class ReconcileBusyError extends Error {
  constructor() {
    super('A reconciliation of this account is already running.');
  }
}

function jsonSafe(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}

interface AccountRow {
  id: string;
  org_id: string;
  property_id: string;
  municipality_code: string;
  responsibility: 'landlord' | 'tenant' | 'shared';
  balance_tolerance: string | number;
  consumption_tolerance_pct: string | number;
  high_usage_ratio: string | number;
  payment_lag_days: number;
}

export async function loadMeterEvidence(
  svc: SupabaseClient,
  propertyId: string,
  statements: StatementInput[],
): Promise<MeterEvidence[]> {
  const withPeriod = statements.filter((s) => s.periodStart);
  if (withPeriod.length === 0) return [];
  const { data: meters, error } = await svc
    .from('utility_meters')
    .select(
      'id, utility_type, meter_number, register_digits, active, decommissioned_at, replaced_meter_id, ownership, meter_role',
    )
    .eq('property_id', propertyId)
    .eq('ownership', 'municipal')
    .in('meter_role', ['main', 'check']);
  if (error) throw new Error(`municipal meters lookup failed: ${error.message}`);
  const out: MeterEvidence[] = [];
  const earliest = withPeriod.map((s) => s.periodStart!).sort()[0]!;
  const latest = withPeriod
    .map((s) => s.periodEnd)
    .sort()
    .reverse()[0]!;
  const from = new Date(toDate(earliest).getTime() - 7 * 86_400_000).toISOString();
  const to = new Date(toDate(latest).getTime() + 7 * 86_400_000).toISOString();
  for (const service of ['water', 'electricity'] as const) {
    // Only main/check meters owned by the municipality measure what the municipality bills. Borehole,
    // solar and private submeters are other supplies or allocations, not municipal consumption.
    const ofService = (meters ?? []).filter((m) => m.utility_type === service);
    const mains = ofService.filter((m) => m.meter_role === 'main');
    const ms = mains.length ? mains : ofService.filter((m) => m.meter_role === 'check');
    if (ms.length === 0) continue;
    const readings = new Map<
      string,
      {
        read_at: string;
        raw_value: number;
        value: number;
        multiplier: number;
        source: string;
        verification_status: string;
      }[]
    >();
    for (const m of ms) {
      const { data, error: rErr } = await svc
        .from('meter_telemetry_readings')
        .select('read_at, raw_value, value, multiplier, status, source, verification_status')
        .eq('meter_id', m.id)
        .gte('read_at', from)
        .lte('read_at', to)
        .in('verification_status', ['verified', 'not_required'])
        .order('read_at');
      if (rErr) throw new Error(`meter readings lookup failed: ${rErr.message}`);
      readings.set(
        m.id,
        (data ?? []).filter((r) => r.status !== 'rejected' && r.status !== 'suspect'),
      );
    }
    const sorted = [...statements].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
    const dayAfter = (d: string) => {
      const t = new Date(`${d}T00:00:00Z`);
      t.setUTCDate(t.getUTCDate() + 1);
      return t.toISOString().slice(0, 10);
    };
    for (const s of withPeriod) {
      const i = sorted.indexOf(s);
      const next = sorted[i + 1];
      const prev = sorted[i - 1];
      const inclusiveEnd =
        (next?.periodStart != null && next.periodStart === dayAfter(s.periodEnd)) ||
        (!next && prev != null && s.periodStart === dayAfter(prev.periodEnd));
      const start = toDate(s.periodStart!);
      const end = toDate(s.periodEnd, inclusiveEnd);
      let total = 0;
      let quality: MeterEvidence['quality'] = 'complete';
      let discontinuity = false;
      const used: MeterEvidence['readings'] = [];
      for (const m of ms) {
        if (m.decommissioned_at && new Date(m.decommissioned_at) < start) continue;
        if (m.decommissioned_at && new Date(m.decommissioned_at) < end) discontinuity = true; // replaced mid-period
        if (m.replaced_meter_id && ms.some((o) => o.id === m.replaced_meter_id))
          discontinuity = true;
        const pts: MeterReadingPoint[] = (readings.get(m.id) ?? []).map((r) => ({
          readAt: r.read_at,
          rawValue: Number(r.raw_value),
          value: Number(r.value),
          multiplier: Number(r.multiplier),
        }));
        const pc = consumptionForPeriod(pts, start, end, {
          registerDigits: m.register_digits,
          maxGapHours: 120, // municipal reading dates rarely fall exactly on the period boundary
        });
        if (pc.resetInPeriod) discontinuity = true;
        if (pc.consumption === null || pc.quality === 'insufficient') {
          quality = 'insufficient';
          continue;
        }
        if (pc.quality === 'partial') quality = quality === 'insufficient' ? quality : 'partial';
        total += service === 'water' ? pc.consumption / 1000 : pc.consumption; // L -> kL
        for (const r of readings.get(m.id) ?? []) {
          const at = new Date(r.read_at);
          if (
            at >= new Date(start.getTime() - 5 * 86_400_000) &&
            at <= new Date(end.getTime() + 5 * 86_400_000)
          )
            used.push({
              at: r.read_at,
              value: service === 'water' ? Number(r.value) / 1000 : Number(r.value),
              source: r.source,
              verified:
                r.verification_status === 'verified' || r.verification_status === 'not_required',
            });
        }
      }
      out.push({
        statementId: s.id,
        service,
        metered: quality === 'insufficient' ? null : Math.round(total * 1000) / 1000,
        quality,
        discontinuity,
        readings: used.slice(0, 20),
        meterLabel: ms.map((m) => m.meter_number ?? 'municipal meter').join(' + '),
      });
    }
  }
  return out;
}

export async function loadEngineInputs(svc: SupabaseClient, account: AccountRow) {
  // Every version (confirmed or superseded) so each confirmed statement can be traced to its first
  // version: finding keys use that identity, so decisions survive a corrected statement.
  type StatementRow = {
    id: string;
    status: string;
    supersedes_id: string | null;
    statement_date: string;
    period_start: string | null;
    period_end: string;
    opening_balance: string | number;
    closing_balance: string | number;
    credit_brought_forward: string | number | null;
    credit_carried_forward: string | number | null;
  };
  const all = await allRows<StatementRow>(
    (from, to) =>
      svc
        .from('municipal_statements')
        .select(
          'id, status, supersedes_id, statement_date, period_start, period_end, opening_balance, closing_balance, credit_brought_forward, credit_carried_forward',
        )
        .eq('account_id', account.id)
        .in('status', ['confirmed', 'superseded'])
        .order('period_end')
        .order('id')
        .range(from, to),
    'statements',
  );
  const byId = new Map(all.map((s) => [s.id, s]));
  const rootOf = (s: StatementRow) => {
    let cur = s;
    const seen = new Set<string>();
    while (cur.supersedes_id && byId.has(cur.supersedes_id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.supersedes_id)!;
    }
    return cur.id;
  };
  const stmts = all.filter((s) => s.status === 'confirmed');
  const ids = stmts.map((s) => s.id);
  type LineRow = {
    id: string;
    statement_id: string;
    line_no: number;
    line_type: LineInput['lineType'];
    service: LineInput['service'];
    description: string;
    amount: string | number;
    tariff_code: string | null;
    quantity: string | number | null;
    unit: LineInput['unit'];
    rate: string | number | null;
    meter_number: string | null;
    meter_multiplier: string | number | null;
    reading_previous: string | number | null;
    reading_current: string | number | null;
    reading_type: LineInput['readingType'];
    line_date: string | null;
    reference: string | null;
  };
  const lines: LineRow[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    lines.push(
      ...(await allRows<LineRow>(
        (from, to) =>
          svc
            .from('municipal_statement_lines')
            .select(
              'id, statement_id, line_no, line_type, service, description, amount, tariff_code, quantity, unit, rate, meter_number, meter_multiplier, reading_previous, reading_current, reading_type, line_date, reference',
            )
            .in('statement_id', chunk)
            .order('statement_id')
            .order('line_no')
            .range(from, to),
        'statement lines',
      )),
    );
  }
  const cents = (v: unknown) => randToCentsExact(String(v));
  const statements: StatementInput[] = stmts.map((s) => ({
    id: s.id,
    identityId: rootOf(s),
    statementDate: s.statement_date,
    periodStart: s.period_start,
    periodEnd: s.period_end,
    openingCents: cents(s.opening_balance),
    closingCents: cents(s.closing_balance),
    creditBroughtForwardCents:
      s.credit_brought_forward === null ? null : cents(s.credit_brought_forward),
    creditCarriedForwardCents:
      s.credit_carried_forward === null ? null : cents(s.credit_carried_forward),
    lines: (lines ?? [])
      .filter((l) => l.statement_id === s.id)
      .sort((a, b) => a.line_no - b.line_no)
      .map((l): LineInput => ({
        id: l.id,
        key: `${rootOf(s)}#${l.line_no}`,
        multiplier: l.meter_multiplier === null ? null : String(l.meter_multiplier),
        lineType: l.line_type,
        service: l.service,
        description: l.description,
        amountCents: cents(l.amount),
        tariffCode: l.tariff_code,
        quantity: l.quantity === null ? null : String(l.quantity),
        unit: l.unit,
        rate: l.rate === null ? null : String(l.rate),
        meterNumber: l.meter_number,
        readingPrevious: l.reading_previous === null ? null : String(l.reading_previous),
        readingCurrent: l.reading_current === null ? null : String(l.reading_current),
        readingType: l.reading_type,
        lineDate: l.line_date,
        reference: l.reference,
      })),
  }));
  const pays = await allRows<{
    id: string;
    paid_on: string;
    amount: string | number;
    reference: string | null;
  }>(
    (from, to) =>
      svc
        .from('municipal_account_payments')
        .select('id, paid_on, amount, reference')
        .eq('account_id', account.id)
        .order('paid_on')
        .order('id')
        .range(from, to),
    'payments',
  );
  const payments: PaymentInput[] = pays.map((p) => ({
    id: p.id,
    paidOn: p.paid_on,
    amountCents: cents(p.amount),
    reference: p.reference,
  }));
  const { data: disp, error: dErr } = await svc
    .from('municipal_disputes')
    .select('id, resolved_at, agreed_credit_amount')
    .eq('account_id', account.id)
    .eq('status', 'resolved')
    .not('agreed_credit_amount', 'is', null);
  if (dErr) throw new Error(`disputes lookup failed: ${dErr.message}`);
  const disputes: DisputeOutcome[] = (disp ?? []).map((d) => ({
    id: d.id,
    // The SAST calendar date (an outcome recorded at 01:00 SAST is still that day, not the UTC day before).
    resolvedOn: sastDateString(new Date(String(d.resolved_at))),
    agreedCreditCents: cents(d.agreed_credit_amount),
  }));
  const meters = await loadMeterEvidence(svc, account.property_id, statements);
  // Verified schedules for THIS municipality only (migration 224). Never another municipality's.
  const { data: sched, error: tErr } = await svc
    .from('municipal_tariff_schedules')
    .select(
      'id, service, tariff_code, effective_from, effective_to, vat_inclusive, blocks, threshold_basis, source_title, source_url',
    )
    .eq('municipality_code', account.municipality_code)
    .not('verified_at', 'is', null);
  if (tErr) throw new Error(`tariff schedules lookup failed: ${tErr.message}`);
  const tariffs: TariffSchedule[] = (sched ?? []).map((t) => ({
    id: t.id,
    service: t.service,
    tariffCode: t.tariff_code,
    effectiveFrom: t.effective_from,
    effectiveTo: t.effective_to,
    vatInclusive: t.vat_inclusive,
    blocks: t.blocks,
    thresholdBasis: t.threshold_basis,
    source: `${t.source_title}${t.source_url ? ` (${t.source_url})` : ''}`,
  }));
  return { statements, payments, disputes, meters, tariffs };
}

/** Leases charged for this service over the statement period: suggestion for a person to approve. */
async function tenantImpact(
  svc: SupabaseClient,
  account: AccountRow,
  finding: Finding,
  statements: StatementInput[],
) {
  if (
    account.responsibility === 'landlord' ||
    finding.amountCents === null ||
    finding.amountCents <= 0n
  )
    return null;
  if (
    finding.service !== 'water' &&
    finding.service !== 'electricity' &&
    finding.type !== 'confirmed_credit'
  )
    return null;
  const s = statements.find((x) => x.id === finding.statementId);
  if (!s?.periodStart) return null;
  let q = svc
    .from('utility_charges')
    .select('lease_id, total_amount, utility_type')
    .eq('property_id', account.property_id)
    .in('status', ['approved', 'invoiced'])
    .not('lease_id', 'is', null)
    .lt('period_start', s.periodEnd)
    .gt('period_end', s.periodStart);
  if (finding.service === 'water' || finding.service === 'electricity')
    q = q.eq('utility_type', finding.service);
  const { data, error } = await q;
  if (error || !data || data.length === 0) return null;
  const byLease = new Map<string, bigint>();
  for (const c of data)
    byLease.set(
      c.lease_id as string,
      (byLease.get(c.lease_id as string) ?? 0n) + randToCentsExact(String(c.total_amount)),
    );
  const charged = [...byLease].map(([leaseId, chargedCents]) => ({ leaseId, chargedCents }));
  const split = suggestTenantSplit(finding.amountCents, charged);
  return {
    basis:
      'Proportional to utility charges billed to each lease for the same period. A suggestion only: an authorised person decides.',
    leases: charged.map((c, i) => ({
      leaseId: c.leaseId,
      chargedCents: c.chargedCents.toString(),
      suggestedCents: split[i]!.suggestedCents.toString(),
    })),
  };
}

export interface RunSummary {
  /** null when skipped because nothing changed since the last run. */
  runId: string | null;
  statementsConsidered: number;
  findingsOpen: number;
  findingsNew: number;
  findingsCleared: number;
  unchangedInput: boolean;
  skipped?: boolean;
}

/** A finding worth telling managers about straight away. */
export function isSignificantFinding(
  f: Pick<Finding, 'classification' | 'amountCents' | 'certainty'>,
) {
  if (f.classification === 'confirmed_credit' || f.classification === 'refund_due') return true;
  if (f.classification === 'unapplied_payment' && f.certainty === 'likely') return true;
  return f.amountCents !== null && f.amountCents >= 50_000n && f.certainty !== 'possible';
}

/** A run stuck in 'running' longer than this is treated as dead (the process crashed). */
const STALE_RUN_MINUTES = 15;

/** Backoff after consecutive failures: 1 h, 2 h, 4 h ... capped at 24 h (migration 226). */
export function reconcileBackoffHours(failures: number): number {
  return Math.min(2 ** Math.max(0, failures - 1), 24);
}

type RunOpts = { actorUserId: string | null; asOf?: string; skipIfUnchanged?: boolean };

/**
 * Reconcile one account, recording the attempt for the scheduler (migration 226): success stamps
 * `reconcile_last_success_at` with the time the attempt STARTED (so a change made during the run
 * keeps the account due); a failure increments the failure count and backs off. A run refused
 * because another is in progress is not a failure.
 */
export async function runMunicipalReconciliation(
  svc: SupabaseClient,
  accountId: string,
  opts: RunOpts,
): Promise<RunSummary> {
  const attemptAt = new Date().toISOString();
  await svc
    .from('municipal_accounts')
    .update({ reconcile_last_attempt_at: attemptAt })
    .eq('id', accountId);
  try {
    const summary = await reconcileAccount(svc, accountId, opts);
    await svc
      .from('municipal_accounts')
      .update({
        reconcile_last_success_at: attemptAt,
        reconcile_failures: 0,
        reconcile_next_attempt_at: null,
        reconcile_last_error: null,
      })
      .eq('id', accountId);
    return summary;
  } catch (err) {
    if (!(err instanceof ReconcileBusyError)) {
      const { data } = await svc
        .from('municipal_accounts')
        .select('reconcile_failures')
        .eq('id', accountId)
        .maybeSingle();
      const failures = ((data?.reconcile_failures as number | undefined) ?? 0) + 1;
      await svc
        .from('municipal_accounts')
        .update({
          reconcile_failures: failures,
          reconcile_next_attempt_at: new Date(
            Date.now() + reconcileBackoffHours(failures) * 3_600_000,
          ).toISOString(),
          reconcile_last_error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        })
        .eq('id', accountId);
    }
    throw err;
  }
}

async function reconcileAccount(
  svc: SupabaseClient,
  accountId: string,
  opts: RunOpts,
): Promise<RunSummary> {
  const { data: account, error } = await svc
    .from('municipal_accounts')
    .select(
      'id, org_id, property_id, municipality_code, responsibility, balance_tolerance, consumption_tolerance_pct, high_usage_ratio, payment_lag_days',
    )
    .eq('id', accountId)
    .single();
  if (error || !account)
    throw new Error(`municipal account not found: ${error?.message ?? accountId}`);
  const acc = account as AccountRow;
  const asOf = opts.asOf ?? sastDateString(new Date());
  const inputs = await loadEngineInputs(svc, acc);
  const config = {
    asOf,
    balanceToleranceCents: randToCentsExact(String(acc.balance_tolerance)),
    consumptionTolerancePct: Number(acc.consumption_tolerance_pct),
    highUsageRatio: Number(acc.high_usage_ratio),
    paymentLagDays: acc.payment_lag_days,
    tariffs: inputs.tariffs,
  };
  const findings = reconcileMunicipalAccount({
    statements: inputs.statements,
    payments: inputs.payments,
    meters: inputs.meters,
    disputes: inputs.disputes,
    config,
  });
  const inputHash = createHash('sha256')
    .update(JSON.stringify(jsonSafe({ v: ENGINE_VERSION, inputs, config })))
    .digest('hex');

  const { data: lastRun } = await svc
    .from('municipal_reconciliation_runs')
    .select('input_sha256')
    .eq('account_id', acc.id)
    .eq('status', 'completed')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (opts.skipIfUnchanged && lastRun?.input_sha256 === inputHash)
    return {
      runId: null,
      statementsConsidered: inputs.statements.length,
      findingsOpen: 0,
      findingsNew: 0,
      findingsCleared: 0,
      unchangedInput: true,
      skipped: true,
    };

  // One run per account at a time (partial unique index on status = 'running', migration 224). A run
  // left 'running' by a crashed process is released after STALE_RUN_MINUTES.
  await svc
    .from('municipal_reconciliation_runs')
    .update({ status: 'failed', error: 'abandoned (no completion recorded)' })
    .eq('account_id', acc.id)
    .eq('status', 'running')
    .lt('created_at', new Date(Date.now() - STALE_RUN_MINUTES * 60_000).toISOString());
  const { data: run, error: runErr } = await svc
    .from('municipal_reconciliation_runs')
    .insert({
      org_id: acc.org_id,
      property_id: acc.property_id,
      account_id: acc.id,
      engine_version: ENGINE_VERSION,
      input_sha256: inputHash,
      statements_considered: inputs.statements.length,
      triggered_by: opts.actorUserId,
      status: 'running',
    })
    .select('id')
    .single();
  if (runErr?.code === '23505') throw new ReconcileBusyError();
  if (runErr || !run) throw new Error(`could not record the run: ${runErr?.message}`);
  try {
    return await persistFindings(
      svc,
      acc,
      run.id,
      findings,
      inputs.statements,
      lastRun?.input_sha256 === inputHash,
    );
  } catch (err) {
    await svc
      .from('municipal_reconciliation_runs')
      .update({
        status: 'failed',
        error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      })
      .eq('id', run.id);
    throw err;
  }
}

async function persistFindings(
  svc: SupabaseClient,
  acc: AccountRow,
  runId: string,
  findings: Finding[],
  statements: StatementInput[],
  unchangedInput: boolean,
): Promise<RunSummary> {
  const run = { id: runId };
  const inputs = { statements };

  const { data: existing, error: exErr } = await svc
    .from('municipal_findings')
    .select('id, dedupe_key, status')
    .eq('account_id', acc.id);
  if (exErr) throw new Error(`findings lookup failed: ${exErr.message}`);
  const byKey = new Map(
    (existing ?? []).map((f) => [f.dedupe_key as string, f as { id: string; status: string }]),
  );
  const seen = new Set<string>();
  const now = new Date().toISOString();
  let created = 0;
  let cleared = 0;
  const significant: { id: string; f: Finding }[] = [];
  const events: Record<string, unknown>[] = [];

  for (const f of findings) {
    seen.add(f.dedupeKey);
    const figures = {
      statement_id: f.statementId,
      related_statement_id: f.relatedStatementId,
      finding_type: f.type,
      classification: f.classification,
      service: f.service,
      amount: f.amountCents === null ? null : centsToDecimal(f.amountCents),
      certainty: f.certainty,
      title: f.title.slice(0, 200),
      explanation: f.explanation.slice(0, 2000),
      recommended_action: f.recommendedAction.slice(0, 500),
      calculation: jsonSafe(f.calculation),
      evidence: jsonSafe(f.evidence),
      tenant_impact: jsonSafe(await tenantImpact(svc, acc, f, inputs.statements)),
      last_detected_at: now,
      last_run_id: run.id,
    };
    const prior = byKey.get(f.dedupeKey);
    if (!prior) {
      const { data: ins, error: insErr } = await svc
        .from('municipal_findings')
        .upsert(
          {
            org_id: acc.org_id,
            property_id: acc.property_id,
            account_id: acc.id,
            dedupe_key: f.dedupeKey,
            ...figures,
          },
          { onConflict: 'account_id,dedupe_key', ignoreDuplicates: true },
        )
        .select('id');
      if (insErr) throw new Error(`finding insert failed: ${insErr.message}`);
      if (ins && ins.length) {
        created++;
        if (isSignificantFinding(f)) significant.push({ id: ins[0]!.id as string, f });
        events.push({
          finding_id: ins[0]!.id,
          org_id: acc.org_id,
          property_id: acc.property_id,
          event: 'detected',
          to_status: 'open',
          details: { runId: run.id },
        });
      }
    } else if (ACTIVE.has(prior.status)) {
      const { error: uErr } = await svc
        .from('municipal_findings')
        .update(figures)
        .eq('id', prior.id)
        .in('status', [...ACTIVE]);
      if (uErr) throw new Error(`finding update failed: ${uErr.message}`);
    } else if (prior.status === 'cleared') {
      const { data: reopened, error: uErr } = await svc
        .from('municipal_findings')
        .update({ ...figures, status: 'open' })
        .eq('id', prior.id)
        .eq('status', 'cleared')
        .select('id');
      if (uErr) throw new Error(`finding reopen failed: ${uErr.message}`);
      if (!reopened?.length) continue;
      if (isSignificantFinding(f)) significant.push({ id: prior.id, f });
      events.push({
        finding_id: prior.id,
        org_id: acc.org_id,
        property_id: acc.property_id,
        event: 'redetected',
        from_status: 'cleared',
        to_status: 'open',
        details: { runId: run.id },
      });
    } else {
      // A person decided this finding: keep the decision, record that it is still detected.
      const { error: uErr } = await svc
        .from('municipal_findings')
        .update({ last_detected_at: now, last_run_id: run.id })
        .eq('id', prior.id);
      if (uErr) throw new Error(`finding touch failed: ${uErr.message}`);
    }
  }
  for (const [key, prior] of byKey) {
    if (seen.has(key) || !ACTIVE.has(prior.status)) continue;
    const { data: done, error: cErr } = await svc
      .from('municipal_findings')
      .update({ status: 'cleared', last_run_id: run.id })
      .eq('id', prior.id)
      .eq('status', prior.status)
      .select('id');
    if (cErr) throw new Error(`finding clear failed: ${cErr.message}`);
    if (!done?.length) continue; // a person decided it meanwhile
    cleared++;
    events.push({
      finding_id: prior.id,
      org_id: acc.org_id,
      property_id: acc.property_id,
      event: 'cleared',
      from_status: prior.status,
      to_status: 'cleared',
      note: 'No longer detected by the latest reconciliation (for example, the missing item now appears on a statement).',
      details: { runId: run.id },
    });
  }
  if (events.length) {
    const { error: eErr } = await svc.from('municipal_finding_events').insert(events);
    if (eErr) throw new Error(`finding events insert failed: ${eErr.message}`);
  }
  const { count } = await svc
    .from('municipal_findings')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', acc.id)
    .in('status', ['open', 'investigating', 'disputed']);
  await svc
    .from('municipal_reconciliation_runs')
    .update({
      findings_open: count ?? 0,
      findings_new: created,
      findings_cleared: cleared,
      status: 'completed',
      completed_at: new Date().toISOString(),
    })
    .eq('id', run.id);
  // Managers (and principals) with access to the property hear about significant new findings once.
  for (const { id, f } of significant.slice(0, 10))
    await notifyPropertyStaff(svc, {
      orgId: acc.org_id,
      propertyId: acc.property_id,
      type: 'municipal_finding',
      title: f.title.slice(0, 200),
      body:
        f.classification === 'confirmed_credit'
          ? 'Confirmed by the municipal statement. Review it under Utilities → Municipal.'
          : 'Not yet confirmed by the municipality. Review the evidence under Utilities → Municipal.',
      relatedEntityType: 'municipal_finding',
      relatedEntityId: id,
      minRole: 'manager',
      onceOnly: true,
    });
  return {
    runId: run.id,
    statementsConsidered: inputs.statements.length,
    findingsOpen: count ?? 0,
    findingsNew: created,
    findingsCleared: cleared,
    unchangedInput,
  };
}
