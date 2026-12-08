import Link from 'next/link';
import { Download } from 'lucide-react';
import {
  MAINTENANCE_STATUSES,
  RENT_SCHEDULE_STATUSES,
  type OwnerFinancialSummary,
} from '@propvault/types';
import { MiniBarChart } from '@/components/ui/MiniBarChart';
import { MiniLineChart } from '@/components/ui/MiniLineChart';
import { EmptyState } from '@/components/ui/EmptyState';
import { Button } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { ADMIN_DEMO_MODE } from '@/lib/demoMode';
import { resolvePortalSession } from '@/lib/orgSession';
import { resolveSummaryMonth, resolvePeriodRange } from '@/lib/dashboardKpis';
import { fetchAllPagesResult } from '@/lib/pagedRead';
import { visibleOrgIds } from '@/lib/activeOrg';
import {
  loadPaidCentsByLeasePeriod,
  earliestPeriodNeeded,
  schedulePaid,
} from '@/lib/rentCollection';
import { southAfricanDateOf, southAfricanNow, southAfricanToday } from '@/lib/southAfricanTime';
import {
  loadScopedFinancialOverview,
  ownershipAttributionFor,
  type ConsolidatedFinancialOverview,
} from '@/lib/financialOverview';
import { inScope, parseScopeSelection, resolveScope, type ScopeOwner } from '@/lib/portfolioScope';
import { DashboardFiltersBar } from '@/components/dashboard/DashboardFiltersBar';
import { FinancialOverviewSection } from '@/components/dashboard/FinancialOverviewSection';

function currency(n: number): string {
  return `R${Math.round(n).toLocaleString('en-ZA')}`;
}

// Real destinations only -- Lovable's "Report library" lists 8 fixed report names (Rent roll,
// Arrears ageing, Lease expiry, Vacancy analysis, Owner statements, Maintenance log, Tax summary,
// Portfolio valuation); only 4 have a real, already-built page behind them in this codebase. The
// other 4 are omitted rather than linked to a page that doesn't exist or relabelled to something
// that overstates what the real page actually shows.
const REPORT_LIBRARY = [
  { label: 'Rent Due', href: '/accounting/rent-due' },
  { label: 'Owner Statements', href: '/accounting/owner-statements' },
  { label: 'Trial Balance', href: '/accounting/trial-balance' },
  { label: 'Tax Pack', href: '/accounting/tax-pack' },
];

// 4 report cards, matching PROPVIEW_SCREENSHOT_AUDIT.md's evidenced Reports module exactly
// (IMG_7991-7995): Income vs Expense Trend, Occupancy by Property, Tenant Payment Status,
// Maintenance by Status -- each with a matching empty state + CTA. Deliberately simple,
// dependency-free charts (MiniBarChart/MiniLineChart, already used by the Super Admin overview
// dashboard) rather than a charting library, and month-bucketed rent_schedules/expenses sums
// rather than a full journal_lines/chart_of_accounts join -- a V1-appropriate approximation of
// "income vs expense," not a general ledger report (that's Trial Balance's job).

function monthLabel(isoDate: string): string {
  return new Date(isoDate).toLocaleDateString('en-ZA', { month: 'short' });
}

function lastNMonthKeys(n: number): string[] {
  const keys: string[] = [];
  const now = southAfricanNow();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return keys;
}

type SearchParams = { searchParams: Promise<{ owner?: string; propertyId?: string }> };

export default async function ReportsPage({ searchParams }: SearchParams) {
  const { owner, propertyId } = await searchParams;
  const data = ADMIN_DEMO_MODE
    ? demoData()
    : await loadData(parseScopeSelection({ owner, propertyId }));

  const stats = [
    { label: 'Revenue YTD', value: currency(data.stats.revenueYtd) },
    { label: 'Avg. occupancy', value: `${data.stats.avgOccupancyPct}%` },
    { label: 'Collection rate', value: `${data.stats.collectionRatePct}%` },
    { label: 'Maintenance spend YTD', value: currency(data.stats.maintenanceSpendYtd) },
  ];

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader title="Reports" subtitle="A snapshot across your portfolio." />
      {!ADMIN_DEMO_MODE ? (
        <DashboardFiltersBar
          basePath="/reports"
          hidePeriod
          properties={data.scope.propertyOptions}
          owners={data.scope.ownerOptions}
          selectedOwner={data.scope.selectedOwner}
          selectedPropertyId={data.scope.selectedPropertyId}
          selectedPeriod="this_month"
        />
      ) : null}
      {data.scope.label ? (
        <p className="text-[12px] text-muted-foreground" data-testid="reports-scope-note">
          Showing {data.scope.label}
          {data.scope.sharedInScope > 0
            ? ` — ${data.scope.sharedInScope} shared ${data.scope.sharedInScope === 1 ? 'property is' : 'properties are'} counted in full; each owner's share is on the Group overview.`
            : '.'}
        </p>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {stats.map((s) => (
          <div key={s.label} className="panel px-5 py-4">
            <p className="text-[11px] text-light-textMuted dark:text-dark-textMuted">{s.label}</p>
            <p className="tabular mt-1.5 font-display text-[22px] font-bold text-light-textPrimary dark:text-dark-textPrimary">
              {s.value}
            </p>
          </div>
        ))}
      </div>

      {/* Web financials V1 pass, part 2 (WORKLOG.md this date): Reports previously computed its
          own income/expense figures independently of Dashboard/Property Finances (raw
          rent_schedules/expenses queries, bucketed by created_at rather than invoice_date, no
          rates/levies/utilities split at all) -- the exact "multiple independent definitions of
          the same concept" the task's own audit flagged. This reuses the SAME
          FinancialOverviewSection component, fed by the SAME loadPortfolioFinancialOverview() call
          the dashboard uses, for the current month -- by construction, Reports and Dashboard show
          identical rent/utilities/rates & taxes/levies/other/total/operating-position figures for
          the same org+month. The chart panels below (6-month trend, occupancy, etc.) are a
          different, genuinely distinct concept (a portfolio-wide history/breakdown) and are left as
          they were. */}
      <FinancialOverviewSection
        summary={data.financialOverview}
        monthLabel={data.financialOverviewMonthLabel}
        periodLabel={data.financialOverviewMonthLabel}
        manageBudgetHref="/budget"
        manageUtilitiesHref="/properties"
        unavailableReason={data.financialOverviewContext.unavailableReason ?? undefined}
        scopeNote={data.financialOverviewContext.scopeNote}
        attribution={data.financialOverviewContext.attribution}
        budgetUnavailable={data.financialOverviewContext.budgetUnavailable}
      />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Panel title="Income vs Expense Trend">
          {data.incomeExpense.every((p) => p.income === 0 && p.expense === 0) ? (
            <EmptyState
              icon={<span className="text-lg">📈</span>}
              title="No rent or expenses recorded yet"
              action={
                <Link href="/accounting/rent-due">
                  <Button size="sm">+ Open Rent Due</Button>
                </Link>
              }
            />
          ) : (
            <div className="grid grid-cols-2 gap-4">
              <div>
                <p className="text-xs text-light-textMuted dark:text-dark-textMuted">
                  Income (rent paid)
                </p>
                <MiniLineChart
                  points={data.incomeExpense.map((p) => ({ label: p.label, value: p.income }))}
                />
              </div>
              <div>
                <p className="text-xs text-light-textMuted dark:text-dark-textMuted">
                  Expenses (recorded)
                </p>
                <MiniLineChart
                  points={data.incomeExpense.map((p) => ({ label: p.label, value: p.expense }))}
                  color="#B3541E"
                />
              </div>
            </div>
          )}
        </Panel>

        <Panel title="Occupancy by Property">
          {data.occupancy.length === 0 ? (
            <EmptyState
              icon={<span className="text-lg">🏠</span>}
              title="No properties yet"
              action={
                <Link href="/properties/new">
                  <Button size="sm">+ Add property</Button>
                </Link>
              }
            />
          ) : (
            <MiniBarChart
              bars={data.occupancy.map((o) => ({ label: o.label, value: o.occupiedPct }))}
            />
          )}
        </Panel>

        <Panel title="Tenant Payment Status">
          {data.rentStatusCounts.every((c) => c.value === 0) ? (
            <EmptyState
              icon={<span className="text-lg">🧾</span>}
              title="No tenants yet"
              action={
                <Link href="/tenants/new">
                  <Button size="sm">+ Add tenant</Button>
                </Link>
              }
            />
          ) : (
            <MiniBarChart bars={data.rentStatusCounts} color="#2F5D50" />
          )}
        </Panel>

        <Panel title="Maintenance by Status">
          {data.maintenanceStatusCounts.every((c) => c.value === 0) ? (
            <EmptyState
              icon={<span className="text-lg">🔧</span>}
              title="No maintenance tickets yet"
            />
          ) : (
            <MiniBarChart bars={data.maintenanceStatusCounts} color="#7A5CC7" />
          )}
        </Panel>

        <Panel
          className="lg:col-span-2"
          title="Monthly performance"
          description="Last 12 months · rent billed by due date, cash received by payment date, expenses by date recorded"
          bodyClassName="p-0"
        >
          <MonthlyPerformanceTable rows={data.monthly} />
        </Panel>

        <Panel title="Report library" bodyClassName="p-5">
          <div className="grid gap-3 sm:grid-cols-2">
            {REPORT_LIBRARY.map((r) => (
              <Link
                key={r.label}
                href={r.href}
                className="flex items-center justify-between rounded-xl border border-light-border px-4 py-3 text-left text-[13px] font-medium text-light-textPrimary transition-colors hover:bg-light-surface dark:border-dark-border dark:text-dark-textPrimary dark:hover:bg-dark-surface"
              >
                {r.label}{' '}
                <Download
                  className="h-4 w-4 text-light-textMuted dark:text-dark-textMuted"
                  aria-hidden="true"
                />
              </Link>
            ))}
          </div>
        </Panel>
      </div>
    </div>
  );
}

interface MonthlyRow {
  month: string;
  label: string;
  from: string;
  to: string;
  billed: number;
  collected: number;
  outstanding: number;
  expenses: number;
  net: number;
  occupiedUnits: number;
  totalUnits: number;
}

// Twelve-month operating history (added with the cemetery/property demo, 2026-10-26). Each month links to the
// dashboard filtered to that month, where the individual figures can be inspected.
function MonthlyPerformanceTable({ rows }: { rows: MonthlyRow[] }) {
  if (rows.every((r) => r.billed === 0 && r.collected === 0 && r.expenses === 0)) {
    return (
      <p className="px-5 py-6 text-sm text-muted-foreground">
        No rent or expenses recorded in the last 12 months.
      </p>
    );
  }
  const total = (k: 'billed' | 'collected' | 'expenses' | 'net') =>
    rows.reduce((a, r) => a + r[k], 0);
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] text-sm">
        <thead className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
          <tr>
            <th className="px-5 py-2.5">Month</th>
            <th className="px-3 py-2.5 text-right">Rent billed</th>
            <th className="px-3 py-2.5 text-right">Received</th>
            <th className="px-3 py-2.5 text-right">Outstanding (month end)</th>
            <th className="px-3 py-2.5 text-right">Expenses</th>
            <th className="px-3 py-2.5 text-right">Net cash</th>
            <th className="px-5 py-2.5 text-right">Occupancy</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((r) => (
            <tr key={r.month} className="hover:bg-surface">
              <td className="px-5 py-2">
                <Link
                  href={`/dashboard?period=custom&from=${r.from}&to=${r.to}`}
                  className="font-medium text-primary hover:underline"
                >
                  {r.label}
                </Link>
              </td>
              <td className="tabular px-3 py-2 text-right">{currency(r.billed)}</td>
              <td className="tabular px-3 py-2 text-right">{currency(r.collected)}</td>
              <td className="tabular px-3 py-2 text-right">{currency(r.outstanding)}</td>
              <td className="tabular px-3 py-2 text-right">{currency(r.expenses)}</td>
              <td
                className={`tabular px-3 py-2 text-right font-medium ${r.net < 0 ? 'text-destructive' : ''}`}
              >
                {currency(r.net)}
              </td>
              <td className="tabular px-5 py-2 text-right">
                {r.occupiedUnits}/{r.totalUnits}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t-2 border-border font-semibold">
          <tr>
            <td className="px-5 py-2.5">12 months</td>
            <td className="tabular px-3 py-2.5 text-right">{currency(total('billed'))}</td>
            <td className="tabular px-3 py-2.5 text-right">{currency(total('collected'))}</td>
            <td className="tabular px-3 py-2.5 text-right">
              {currency(rows[rows.length - 1]?.outstanding ?? 0)}
            </td>
            <td className="tabular px-3 py-2.5 text-right">{currency(total('expenses'))}</td>
            <td className="tabular px-3 py-2.5 text-right">{currency(total('net'))}</td>
            <td className="px-5 py-2.5" />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

interface ReportsData {
  monthly: MonthlyRow[];
  incomeExpense: { label: string; income: number; expense: number }[];
  occupancy: { label: string; occupiedPct: number }[];
  rentStatusCounts: { label: string; value: number }[];
  maintenanceStatusCounts: { label: string; value: number }[];
  stats: {
    revenueYtd: number;
    avgOccupancyPct: number;
    collectionRatePct: number;
    maintenanceSpendYtd: number;
  };
  financialOverview: OwnerFinancialSummary | null;
  financialOverviewMonthLabel: string;
  /** TD-101: scope note, ownership-attributed figures and budget availability for the overview. */
  financialOverviewContext: Omit<ConsolidatedFinancialOverview, 'summary'>;
  /** TD-101 ownership/property scope. */
  scope: {
    label: string | null;
    sharedInScope: number;
    selectedOwner: string;
    selectedPropertyId: string;
    ownerOptions: ScopeOwner[];
    propertyOptions: Array<{ id: string; nickname: string }>;
  };
}

function demoData(): ReportsData {
  const months = lastNMonthKeys(6).map((k) => k.slice(5));
  return {
    scope: {
      label: null,
      sharedInScope: 0,
      selectedOwner: '',
      selectedPropertyId: '',
      ownerOptions: [],
      propertyOptions: [],
    },
    monthly: [],
    incomeExpense: months.map((m, i) => ({
      label: m,
      income: i === months.length - 1 ? 12500 : 0,
      expense: i === months.length - 1 ? 1850 : 0,
    })),
    occupancy: [{ label: 'Sea Point Apart…', occupiedPct: 100 }],
    rentStatusCounts: RENT_SCHEDULE_STATUSES.map((s) => ({
      label: s,
      value: s === 'pending' ? 1 : 0,
    })),
    maintenanceStatusCounts: MAINTENANCE_STATUSES.map((s) => ({
      label: s.replace('_', ' '),
      value: s === 'to_do' ? 1 : 0,
    })),
    stats: {
      revenueYtd: 84500,
      avgOccupancyPct: 92,
      collectionRatePct: 94,
      maintenanceSpendYtd: 1850,
    },
    financialOverviewMonthLabel: 'August 2026',
    financialOverview: {
      propertyId: null,
      propertyCount: 4,
      month: '2026-08-01',
      rentPlanned: 90700,
      rentCollected: 84500,
      rentOutstanding: 6200,
      utilitiesExpense: 2850,
      waterExpense: 1650,
      electricityExpense: 1200,
      ratesAndLeviesExpense: 3100,
      ratesTaxesExpense: 1950,
      leviesExpense: 1150,
      otherExpenses: 1450,
      totalExpenses: 7400,
      budgetPlanned: 9000,
      budgetUsedPercent: 82.2,
      budgetRemaining: 1600,
      netOperatingPosition: 77100,
      awaitingConfirmationCount: 1,
      budgetAlerts: [],
      utilityAnomalyAlerts: [],
    },
    financialOverviewContext: {
      budgetUnavailable: false,
      propertyCount: 4,
      attribution: null,
      unavailableReason: null,
      scopeNote: null,
    },
  };
}

async function loadData(selection: ReturnType<typeof parseScopeSelection>): Promise<ReportsData> {
  const supabase = await getServerSupabaseClient();
  const monthKeys = lastNMonthKeys(12);
  const yearStart = `${southAfricanNow().getFullYear()}-01-01`;

  // Explicit org scope (lib/activeOrg.ts): RLS-only list reads evaluated every organisation's rows.
  const orgs = await visibleOrgIds();
  const [
    propertiesResult,
    unitsResult,
    rentSchedulesResult,
    expensesResult,
    maintenanceResult,
    leasesResult,
    invoicesResult,
    invoicePaymentsResult,
    vendorBillsResult,
    ownersResult,
    propertyOwnersResult,
  ] = await Promise.all([
    supabase.from('properties').select('id, nickname').in('org_id', orgs).eq('status', 'active'),
    // Every list below grows with time, so each is paged past PostgREST's 1000-row cap
    // (lib/pagedRead.ts) and ordered by id so pages never overlap.
    fetchAllPagesResult<{ id: string; property_id: string; status: string }>('units', (f, t) =>
      supabase
        .from('units')
        .select('id, property_id, status')
        .in('org_id', orgs)
        .order('id')
        .range(f, t),
    ),
    fetchAllPagesResult<{ lease_id: string; due_date: string; amount: number; status: string }>(
      'rent schedule',
      (f, t) =>
        supabase
          .from('rent_schedules')
          .select('id, lease_id, due_date, amount, status')
          .in('org_id', orgs)
          .order('id')
          .range(f, t),
    ),
    fetchAllPagesResult<{
      created_at: string;
      amount: number;
      status: string;
      property_id: string | null;
    }>('expenses', (f, t) =>
      supabase
        .from('expenses')
        .select('id, created_at, amount, status, property_id')
        .in('org_id', orgs)
        .order('id')
        .range(f, t),
    ),
    fetchAllPagesResult<{ id: string; status: string; property_id: string }>(
      'maintenance tickets',
      (f, t) =>
        supabase
          .from('maintenance_tickets')
          .select('id, status, property_id')
          .in('org_id', orgs)
          .order('id')
          .range(f, t),
    ),
    fetchAllPagesResult<{
      id: string;
      unit_id: string;
      start_date: string;
      end_date: string | null;
      status: string;
    }>('leases', (f, t) =>
      supabase
        .from('leases')
        .select('id, unit_id, start_date, end_date, status')
        .in('org_id', orgs)
        .order('id')
        .range(f, t),
    ),
    fetchAllPagesResult<{
      id: string;
      amount: number;
      period: string;
      voided_at: string | null;
      lease_id: string;
    }>('invoices', (f, t) =>
      supabase
        .from('invoices')
        .select('id, amount, period, voided_at, lease_id')
        .in('org_id', orgs)
        .order('id')
        .range(f, t),
    ),
    fetchAllPagesResult<{
      invoice_id: string;
      amount: number;
      paid_at: string;
      reversed_at: string | null;
    }>('invoice payments', (f, t) =>
      supabase
        .from('invoice_payments')
        .select('id, invoice_id, amount, paid_at, reversed_at')
        .in('org_id', orgs)
        .order('id')
        .range(f, t),
    ),
    fetchAllPagesResult<{
      amount: number;
      status: string;
      created_at: string;
      maintenance_ticket_id: string | null;
    }>('vendor bills', (f, t) =>
      supabase
        .from('vendor_bills')
        .select('id, amount, status, created_at, maintenance_ticket_id')
        .in('org_id', orgs)
        .not('maintenance_ticket_id', 'is', null)
        .gte('created_at', yearStart)
        .order('id')
        .range(f, t),
    ),
    supabase.from('owners').select('id, name, owner_type').in('org_id', orgs).order('name'),
    supabase
      .from('property_owners')
      .select('property_id, owner_id, ownership_pct, properties!inner(org_id)')
      .in('properties.org_id', orgs),
  ]);
  if (propertiesResult.error)
    throw new Error(`Failed to load properties: ${propertiesResult.error.message}`);
  if (unitsResult.error) throw new Error(`Failed to load units: ${unitsResult.error.message}`);
  if (rentSchedulesResult.error)
    throw new Error(`Failed to load rent schedule: ${rentSchedulesResult.error.message}`);
  if (expensesResult.error)
    throw new Error(`Failed to load expenses: ${expensesResult.error.message}`);
  if (maintenanceResult.error)
    throw new Error(`Failed to load maintenance tickets: ${maintenanceResult.error.message}`);
  if (vendorBillsResult.error)
    throw new Error(`Failed to load vendor bills: ${vendorBillsResult.error.message}`);

  // TD-101: one ownership/property scope for every report below (lib/portfolioScope.ts). Archived
  // units are excluded from occupancy.
  const allProperties = propertiesResult.data ?? [];
  const allUnits = unitsResult.data ?? [];
  const scopeOwners: ScopeOwner[] = (ownersResult.data ?? []).map((o) => ({
    id: o.id as string,
    name: o.name as string,
    ownerType: o.owner_type as ScopeOwner['ownerType'],
  }));
  const visiblePropertyIds = new Set(allProperties.map((p) => p.id));
  const visibleOwnerIds = new Set(
    (propertyOwnersResult.data ?? [])
      .filter((r) => visiblePropertyIds.has(r.property_id as string))
      .map((r) => r.owner_id as string),
  );
  const scope = resolveScope({
    selection,
    propertyIds: allProperties.map((p) => p.id),
    owners: scopeOwners.filter((o) => visibleOwnerIds.has(o.id)),
    ownerships: (propertyOwnersResult.data ?? []).map((r) => ({
      propertyId: r.property_id as string,
      ownerId: r.owner_id as string,
    })),
  });
  const unitProperty = new Map(allUnits.map((u) => [u.id, u.property_id]));
  const leaseProperty = new Map(
    (leasesResult.data ?? []).map((l) => [l.id, unitProperty.get(l.unit_id)]),
  );
  const ticketProperty = new Map((maintenanceResult.data ?? []).map((m) => [m.id, m.property_id]));
  const scopedInvoiceRows = (invoicesResult.data ?? []).filter((i) =>
    inScope(scope, leaseProperty.get(i.lease_id)),
  );
  const scopedInvoiceIds = new Set(scopedInvoiceRows.map((i) => i.id));
  const rentRowsAll = rentSchedulesResult.data.filter((r) =>
    inScope(scope, leaseProperty.get(r.lease_id)),
  );
  // Rent income = received against each month's rent, part-payments included (lib/rentCollection.ts),
  // the same definition the dashboard and accounting overview use.
  const firstMonthIso = `${monthKeys[0]}-01`;
  const paidByLeasePeriod = await loadPaidCentsByLeasePeriod(supabase, {
    orgIds: orgs,
    fromPeriod: earliestPeriodNeeded(
      rentRowsAll,
      firstMonthIso < yearStart ? firstMonthIso : yearStart,
    ),
  });
  const incomeByMonth = new Map(monthKeys.map((k) => [k, 0]));
  for (const row of rentRowsAll) {
    const key = row.due_date.slice(0, 7);
    if (incomeByMonth.has(key))
      incomeByMonth.set(key, (incomeByMonth.get(key) ?? 0) + schedulePaid(row, paidByLeasePeriod));
  }
  const expenseByMonth = new Map(monthKeys.map((k) => [k, 0]));
  for (const row of expensesResult.data ?? []) {
    if (row.status !== 'recorded' && row.status !== 'reimbursed') continue;
    if (!inScope(scope, row.property_id)) continue;
    const key = southAfricanDateOf(row.created_at).slice(0, 7);
    if (expenseByMonth.has(key))
      expenseByMonth.set(key, (expenseByMonth.get(key) ?? 0) + Number(row.amount));
  }
  const incomeExpense = monthKeys.map((k) => ({
    label: monthLabel(`${k}-01`),
    income: incomeByMonth.get(k) ?? 0,
    expense: expenseByMonth.get(k) ?? 0,
  }));

  const properties = allProperties.filter((p) => inScope(scope, p.id));
  const units = allUnits.filter((u) => u.status !== 'archived' && inScope(scope, u.property_id));
  const occupancy = properties.map((p) => {
    const propertyUnits = units.filter((u) => u.property_id === p.id);
    const occupied = propertyUnits.filter((u) => u.status === 'occupied').length;
    const pct = propertyUnits.length > 0 ? Math.round((occupied / propertyUnits.length) * 100) : 0;
    return {
      label: p.nickname.length > 14 ? `${p.nickname.slice(0, 13)}…` : p.nickname,
      occupiedPct: pct,
    };
  });

  const rentRows = rentRowsAll;
  const rentStatusCounts = RENT_SCHEDULE_STATUSES.map((s) => ({
    label: s,
    value: rentRows.filter((r) => r.status === s).length,
  }));

  const maintenanceRows = (maintenanceResult.data ?? []).filter((m) =>
    inScope(scope, m.property_id),
  );
  const maintenanceStatusCounts = MAINTENANCE_STATUSES.map((s) => ({
    label: s.replace('_', ' '),
    value: maintenanceRows.filter((m) => m.status === s).length,
  }));

  const ytdRentRows = rentRows.filter((r) => r.due_date >= yearStart);
  const revenueYtd = ytdRentRows.reduce((sum, r) => sum + schedulePaid(r, paidByLeasePeriod), 0);
  const billedYtd = ytdRentRows.reduce((sum, r) => sum + Number(r.amount), 0);
  const collectionRatePct = billedYtd > 0 ? Math.round((revenueYtd / billedYtd) * 100) : 0;

  const totalUnits = units.length;
  const totalOccupied = units.filter((u) => u.status === 'occupied').length;
  const avgOccupancyPct = totalUnits > 0 ? Math.round((totalOccupied / totalUnits) * 100) : 0;

  const maintenanceSpendYtd = (vendorBillsResult.data ?? [])
    .filter((b) => b.status === 'paid')
    .filter((b) =>
      inScope(scope, b.maintenance_ticket_id ? ticketProperty.get(b.maintenance_ticket_id) : null),
    )
    .reduce((sum, b) => sum + Number(b.amount), 0);

  // Web financials V1 pass, part 2 (WORKLOG.md this date): the one authoritative financial
  // summary, same source and same scope rule as Dashboard's own FinancialOverviewSection (TD-101:
  // lib/financialOverview.ts loadScopedFinancialOverview) -- current month.
  const session = await resolvePortalSession();
  const { month: summaryMonth, monthLabel: financialOverviewMonthLabel } = resolveSummaryMonth(
    resolvePeriodRange('this_month', {}, southAfricanNow()),
  );
  const { summary: financialOverview, ...financialOverviewContext } =
    await loadScopedFinancialOverview(supabase, {
      month: summaryMonth,
      propertyIds: scope.propertyIds,
      portfolioOrgIds: (session?.organizations ?? [])
        .filter((m) => m.status === 'active' && m.orgStatus !== 'archived')
        .map((m) => m.orgId),
      attribution: ownershipAttributionFor({
        appliedOwner: scope.appliedOwner,
        propertyIds: scope.propertyIds,
        owners: scopeOwners.filter((o) => visibleOwnerIds.has(o.id)),
        ownerships: (propertyOwnersResult.data ?? []).map((r) => ({
          propertyId: r.property_id as string,
          ownerId: r.owner_id as string,
          pct: r.ownership_pct as number | string | null,
        })),
      }),
      scopeLabel: scope.label,
    });

  // Monthly performance (last 12 months). Received = invoice payments by payment date (not reversed);
  // outstanding = issued invoices for periods up to the month end, less payments made by then; occupancy =
  // units under a lease (any status but draft) covering the month end.
  const leases = (leasesResult.data ?? []).filter((l) =>
    inScope(scope, unitProperty.get(l.unit_id)),
  );
  const invoices = scopedInvoiceRows.filter((i) => !i.voided_at);
  const invoicePayments = (
    (invoicePaymentsResult.data ?? []) as {
      invoice_id: string;
      amount: number;
      paid_at: string;
      reversed_at: string | null;
    }[]
  ).filter((p) => !p.reversed_at && scopedInvoiceIds.has(p.invoice_id));
  const today = southAfricanToday();
  const monthly: MonthlyRow[] = monthKeys.map((k) => {
    const [y, m] = k.split('-').map(Number) as [number, number];
    const from = `${k}-01`;
    const to = `${k}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
    const asOf = to < today ? to : today;
    const billed = rentRowsAll
      .filter((r) => r.due_date.slice(0, 7) === k)
      .reduce((a, r) => a + Number(r.amount), 0);
    const collected = invoicePayments
      .filter((p) => p.paid_at.slice(0, 7) === k)
      .reduce((a, p) => a + Number(p.amount), 0);
    const paidBy = new Map<string, number>();
    for (const p of invoicePayments) {
      if (p.paid_at <= asOf)
        paidBy.set(p.invoice_id, (paidBy.get(p.invoice_id) ?? 0) + Number(p.amount));
    }
    const outstanding = invoices
      .filter((i) => i.period <= asOf)
      .reduce((a, i) => a + Math.max(0, Number(i.amount) - (paidBy.get(i.id) ?? 0)), 0);
    const expenses = expenseByMonth.get(k) ?? 0;
    const occupiedUnits = new Set(
      leases
        .filter(
          (l) =>
            l.status !== 'draft' && l.start_date <= asOf && (!l.end_date || l.end_date >= asOf),
        )
        .map((l) => l.unit_id),
    ).size;
    return {
      month: k,
      label: new Date(`${from}T00:00:00`).toLocaleDateString('en-ZA', {
        month: 'short',
        year: 'numeric',
      }),
      from,
      to,
      billed,
      collected,
      outstanding,
      expenses,
      net: collected - expenses,
      occupiedUnits,
      totalUnits: units.length,
    };
  });

  return {
    monthly,
    incomeExpense,
    occupancy,
    rentStatusCounts,
    maintenanceStatusCounts,
    stats: { revenueYtd, avgOccupancyPct, collectionRatePct, maintenanceSpendYtd },
    financialOverview,
    financialOverviewMonthLabel,
    financialOverviewContext,
    scope: {
      label: scope.label,
      sharedInScope: scope.sharedInScope,
      selectedOwner: scope.appliedOwner,
      selectedPropertyId: selection.propertyId ?? '',
      // Only entities with a share in a property this member can see (owners are org-wide by RLS).
      ownerOptions: scopeOwners.filter((o) => visibleOwnerIds.has(o.id)),
      propertyOptions: allProperties.map((p) => ({ id: p.id, nickname: p.nickname })),
    },
  };
}
