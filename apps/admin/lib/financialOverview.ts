import type { OwnerFinancialSummary, BudgetAlert } from '@propvault/types';
import type { getServerSupabaseClient } from '@/lib/supabase/server';

// Web owner financial dashboard pass (this date, per UTILITIES_RATES_BUDGET_GAP_AUDIT.md's own
// finding that owner_financial_summary()/owner_portfolio_financial_summary() -- migrations 166/167
// -- were fully built and wired into API routes but never actually called by any web page). This
// is the one place the web dashboard and the property detail page both go for the server-
// authoritative month figures (rent, utilities/rates&levies/other expenses, budget, operating
// position) -- calls the RPC directly (this runs in server components, not over HTTP) rather than
// re-deriving any of it from raw table rows, so the web app never shows "a different financial
// truth" than the RPC's own definition. Returns null (never a fabricated zero) on any RPC error --
// callers render an honest "not available" state, same rule DashboardData's own portfolioValue
// field already follows.

const BUDGET_APPROACHING_THRESHOLD_PERCENT = 80;

interface PropertySummaryRow {
  rent_planned: string;
  rent_collected: string;
  rent_outstanding: string;
  utilities_expense: string;
  water_expense: string;
  electricity_expense: string;
  rates_and_levies_expense: string;
  rates_taxes_expense: string;
  levies_expense: string;
  other_expenses: string;
  total_expenses: string;
  awaiting_confirmation_count: number;
}

interface PortfolioSummaryRow extends PropertySummaryRow {
  budget_planned: string;
  budget_actual: string;
  budget_remaining: string;
  budget_used_percent: string | null;
  net_operating_position: string;
  property_count: number;
}

interface BudgetVsActualRow {
  budget_id: string | null;
  planned_amount: string | null;
  actual_amount: string;
  remaining_amount: string | null;
  variance_amount: string | null;
  percent_used: string | null;
}

type SupabaseClient = Awaited<ReturnType<typeof getServerSupabaseClient>>;

function budgetAlertsFor(
  scopeId: string,
  month: string,
  budgetUsedPercent: number | null,
): BudgetAlert[] {
  if (budgetUsedPercent === null) return [];
  if (budgetUsedPercent >= 100) {
    return [{ propertyId: scopeId, month, level: 'exceeded', percentUsed: budgetUsedPercent }];
  }
  if (budgetUsedPercent >= BUDGET_APPROACHING_THRESHOLD_PERCENT) {
    return [{ propertyId: scopeId, month, level: 'approaching', percentUsed: budgetUsedPercent }];
  }
  return [];
}

/** Property-scoped: owner_financial_summary() + budget_vs_actual(), the same pair
 *  GET /api/v1/properties/:id/financial-summary composes -- called directly here instead of via
 *  HTTP since this always runs from a server component. */
export async function loadPropertyFinancialOverview(
  supabase: SupabaseClient,
  propertyId: string,
  month: string,
): Promise<OwnerFinancialSummary | null> {
  const [summaryResult, budgetResult] = await Promise.all([
    supabase
      .rpc('owner_financial_summary', { p_property_id: propertyId, p_month: month })
      .maybeSingle(),
    supabase.rpc('budget_vs_actual', { p_property_id: propertyId, p_month: month }).maybeSingle(),
  ]);
  if (summaryResult.error) return null;

  const summary = summaryResult.data as PropertySummaryRow | null;
  const budget = budgetResult.data as BudgetVsActualRow | null;
  const rentCollected = Number(summary?.rent_collected ?? 0);
  const totalExpenses = Number(summary?.total_expenses ?? 0);
  const budgetPlanned =
    budget?.planned_amount === null || budget?.planned_amount === undefined
      ? null
      : Number(budget.planned_amount);
  const budgetUsedPercent =
    budget?.percent_used === null || budget?.percent_used === undefined
      ? null
      : Number(budget.percent_used);
  const budgetRemaining =
    budget?.remaining_amount === null || budget?.remaining_amount === undefined
      ? null
      : Number(budget.remaining_amount);

  return {
    propertyId,
    month,
    rentPlanned: Number(summary?.rent_planned ?? 0),
    rentCollected,
    rentOutstanding: Number(summary?.rent_outstanding ?? 0),
    utilitiesExpense: Number(summary?.utilities_expense ?? 0),
    waterExpense: Number(summary?.water_expense ?? 0),
    electricityExpense: Number(summary?.electricity_expense ?? 0),
    ratesAndLeviesExpense: Number(summary?.rates_and_levies_expense ?? 0),
    ratesTaxesExpense: Number(summary?.rates_taxes_expense ?? 0),
    leviesExpense: Number(summary?.levies_expense ?? 0),
    otherExpenses: Number(summary?.other_expenses ?? 0),
    totalExpenses,
    budgetPlanned,
    budgetUsedPercent,
    budgetRemaining,
    netOperatingPosition: rentCollected - totalExpenses,
    awaitingConfirmationCount: Number(summary?.awaiting_confirmation_count ?? 0),
    budgetAlerts: budgetAlertsFor(propertyId, month, budgetUsedPercent),
    utilityAnomalyAlerts: [],
  };
}

/** Portfolio-wide (no property filter): owner_portfolio_financial_summary() -- the org-wide
 *  counterpart GET /api/v1/organizations/:orgId/financial-summary wraps. */
export async function loadPortfolioFinancialOverview(
  supabase: SupabaseClient,
  orgId: string,
  month: string,
): Promise<OwnerFinancialSummary | null> {
  const { data, error } = await supabase
    .rpc('owner_portfolio_financial_summary', { p_org_id: orgId, p_month: month })
    .maybeSingle();
  if (error) return null;

  const row = data as PortfolioSummaryRow | null;
  const rentCollected = Number(row?.rent_collected ?? 0);
  const totalExpenses = Number(row?.total_expenses ?? 0);
  const budgetPlanned = Number(row?.budget_planned ?? 0);
  const budgetUsedPercent =
    row?.budget_used_percent === null || row?.budget_used_percent === undefined
      ? null
      : Number(row.budget_used_percent);
  const budgetRemaining = Number(row?.budget_remaining ?? 0);

  return {
    propertyId: null,
    propertyCount: Number(row?.property_count ?? 0),
    month,
    rentPlanned: Number(row?.rent_planned ?? 0),
    rentCollected,
    rentOutstanding: Number(row?.rent_outstanding ?? 0),
    utilitiesExpense: Number(row?.utilities_expense ?? 0),
    waterExpense: Number(row?.water_expense ?? 0),
    electricityExpense: Number(row?.electricity_expense ?? 0),
    ratesAndLeviesExpense: Number(row?.rates_and_levies_expense ?? 0),
    ratesTaxesExpense: Number(row?.rates_taxes_expense ?? 0),
    leviesExpense: Number(row?.levies_expense ?? 0),
    otherExpenses: Number(row?.other_expenses ?? 0),
    totalExpenses,
    budgetPlanned: budgetPlanned || null,
    budgetUsedPercent,
    budgetRemaining: budgetPlanned ? budgetRemaining : null,
    netOperatingPosition: rentCollected - totalExpenses,
    awaitingConfirmationCount: Number(row?.awaiting_confirmation_count ?? 0),
    budgetAlerts: budgetAlertsFor(orgId, month, budgetUsedPercent),
    utilityAnomalyAlerts: [],
  };
}

// ================================================================================================
// TD-101: one consolidated monthly overview for every authorised scope (whole portfolio, an
// ownership entity or owner type covering several properties, or a single property).
//
// Nothing here is a new accounting rule. The month figures are the SAME RPC outputs as above,
// added together:
//   * a property scope sums owner_financial_summary() + budget_vs_actual() for each property in
//     scope (scope.propertyIds is a Set, so a shared property contributes once, at 100%). Every
//     lease belongs to one unit and so to one property, and a multi-unit rental agreement keeps its
//     rent schedules on the primary unit's lease only (migration 238), so summing per-property
//     results never counts an agreement twice -- it equals owner_portfolio_financial_summary()'s own
//     set-based sums restricted to those properties.
//   * the whole portfolio sums owner_portfolio_financial_summary() over the caller's organisations
//     (one organisation -> exactly loadPortfolioFinancialOverview()'s result).
// Additive fields (rent planned/collected/outstanding, every expense bucket, the payments-awaiting
// count, budget planned) are summed in integer cents. Non-additive fields are RECOMPUTED from the
// summed components with the RPCs' own formulas, never summed or averaged:
//   * operating position = rent collected - total expenses (both loaders' rule);
//   * budget % used = round(total expenses / total planned * 100, 1), null when planned is 0, and
//     budget remaining = planned - total expenses -- owner_portfolio_financial_summary()'s formula
//     (its expense side is every expense in scope, including properties without a budget);
//   * a budget is "not configured" only when no property in scope has one; if any property's
//     budget_vs_actual() call failed, the budget is UNAVAILABLE (not "not configured", not R0).
// Any failed summary call makes the whole overview unavailable (null) -- a partial sum would be a
// wrong number presented as a total.
//
// Ownership-attributed figures (an owner or owner type is selected) are each property's figures
// x that owner's share, rounded per property to the cent -- the /portfolio Group overview rule
// (lib/portfolioStructure.ts) -- then summed. A share that is unknown (no ownership row, or the
// property's recorded shares add up to more than 100%) makes the attributed figures unavailable,
// never zero. Budget and counts are property-level controls and are not attributed.
//
// Access: only ids from the RLS-resolved scope are passed in, and every RPC is SECURITY DEFINER
// with its own has_org_role(viewer) + has_property_access(read_only) checks (migration 220), so a
// property the caller cannot read raises -> the overview is unavailable, never widened.
// ================================================================================================

/** Additive money for one unit (a property or an organisation), in integer cents. */
interface MoneyCents {
  rentPlanned: number;
  rentCollected: number;
  rentOutstanding: number;
  utilities: number;
  water: number;
  electricity: number;
  ratesAndLevies: number;
  ratesTaxes: number;
  levies: number;
  other: number;
  totalExpenses: number;
}

const MONEY_KEYS: Array<keyof MoneyCents> = [
  'rentPlanned',
  'rentCollected',
  'rentOutstanding',
  'utilities',
  'water',
  'electricity',
  'ratesAndLevies',
  'ratesTaxes',
  'levies',
  'other',
  'totalExpenses',
];

type UnitBudget =
  /** percentUsed is the unit's own RPC figure, used only for that unit's budget alert. */
  | { status: 'set'; plannedCents: number; percentUsed: number | null }
  | { status: 'none' }
  | { status: 'unavailable' };

/** One property's or one organisation's month figures, parsed from the RPC output. */
export interface MonthUnit {
  id: string;
  /** 1 for a property; property_count for an organisation. */
  propertyCount: number;
  money: MoneyCents;
  awaitingConfirmationCount: number;
  budget: UnitBudget;
}

export type MonthUnitResult = { id: string; ok: true; unit: MonthUnit } | { id: string; ok: false };

/** The per-property share applied to ownership-attributed figures, in basis points (100% = 10000);
 *  null = unknown for that property. */
export interface OwnershipAttribution {
  label: string;
  sharesBp: Map<string, number | null>;
}

export interface AttributedFinancials {
  propertyCount: number;
  rentPlanned: number;
  rentCollected: number;
  rentOutstanding: number;
  totalExpenses: number;
  netOperatingPosition: number;
}

export interface FinancialAttribution {
  label: string;
  /** null = unavailable; unavailableReason says why. */
  figures: AttributedFinancials | null;
  unavailableReason: string | null;
}

export interface ConsolidatedFinancialOverview {
  /** Full performance: 100% of every property in scope. null = not available. */
  summary: OwnerFinancialSummary | null;
  /** True when a budget_vs_actual() call failed: the budget block must say "not available". */
  budgetUnavailable: boolean;
  /** Properties that contributed (each once). */
  propertyCount: number;
  /** Set only when an owner or owner type is selected. */
  attribution: FinancialAttribution | null;
  /** Shown instead of the figures when summary is deliberately null (e.g. an empty scope). */
  unavailableReason: string | null;
  /** One line saying what the full figures cover, for an ownership selection. */
  scopeNote: string | null;
}

export const EMPTY_SCOPE_REASON =
  'No property you can access is in this selection, so there is no financial overview to show for it.';
const ATTRIBUTION_LOAD_FAILED =
  'Not available: the financial overview for this selection could not be loaded.';
const ATTRIBUTION_SHARE_UNKNOWN =
  'Not available: the ownership share is not recorded (or the recorded shares exceed 100%) for at least one property in this selection. The full figures above are unaffected.';

/** round(n / d), half away from zero (Postgres round(numeric) semantics), exact for integers
 *  within the safe-integer range; d > 0. */
function divRound(n: number, d: number): number {
  const sign = n < 0 ? -1 : 1;
  const a = Math.abs(n);
  let q = Math.floor(a / d);
  let r = a - q * d;
  while (r < 0) {
    q -= 1;
    r += d;
  }
  while (r >= d) {
    q += 1;
    r -= d;
  }
  if (2 * r >= d) q += 1;
  return sign * q;
}

function toCents(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

function toCount(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function toPercent(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function moneyFrom(row: Record<string, unknown>): MoneyCents | null {
  const money = {
    rentPlanned: toCents(row.rent_planned),
    rentCollected: toCents(row.rent_collected),
    rentOutstanding: toCents(row.rent_outstanding),
    utilities: toCents(row.utilities_expense),
    water: toCents(row.water_expense),
    electricity: toCents(row.electricity_expense),
    ratesAndLevies: toCents(row.rates_and_levies_expense),
    ratesTaxes: toCents(row.rates_taxes_expense),
    levies: toCents(row.levies_expense),
    other: toCents(row.other_expenses),
    totalExpenses: toCents(row.total_expenses),
  };
  return Object.values(money).every((v) => v !== null) ? (money as MoneyCents) : null;
}

interface RpcResult {
  data: unknown;
  error: unknown;
}

/** Pure: one property's owner_financial_summary() + budget_vs_actual() results -> a month unit.
 *  A failed or malformed summary is ok:false (unavailable), never zeros. */
export function parsePropertyMonth(
  propertyId: string,
  summaryResult: RpcResult,
  budgetResult: RpcResult,
): MonthUnitResult {
  if (summaryResult.error || !summaryResult.data) return { id: propertyId, ok: false };
  const row = summaryResult.data as Record<string, unknown>;
  const money = moneyFrom(row);
  const awaiting = toCount(row.awaiting_confirmation_count);
  if (!money || awaiting === null) return { id: propertyId, ok: false };

  let budget: UnitBudget;
  if (budgetResult.error) {
    budget = { status: 'unavailable' };
  } else if (!budgetResult.data) {
    // budget_vs_actual() returns no row when no budget is set for the month.
    budget = { status: 'none' };
  } else {
    const b = budgetResult.data as Record<string, unknown>;
    const plannedCents = toCents(b.planned_amount);
    budget =
      b.planned_amount === null
        ? { status: 'none' }
        : plannedCents === null
          ? { status: 'unavailable' }
          : { status: 'set', plannedCents, percentUsed: toPercent(b.percent_used) };
  }
  return {
    id: propertyId,
    ok: true,
    unit: { id: propertyId, propertyCount: 1, money, awaitingConfirmationCount: awaiting, budget },
  };
}

/** Pure: one organisation's owner_portfolio_financial_summary() result -> a month unit. The RPC
 *  sums budgets across properties, so "configured" is planned > 0 -- the same reading
 *  loadPortfolioFinancialOverview() gives it. */
export function parseOrganisationMonth(orgId: string, result: RpcResult): MonthUnitResult {
  if (result.error || !result.data) return { id: orgId, ok: false };
  const row = result.data as Record<string, unknown>;
  const money = moneyFrom(row);
  const awaiting = toCount(row.awaiting_confirmation_count);
  const propertyCount = toCount(row.property_count);
  const plannedCents = toCents(row.budget_planned ?? 0);
  if (!money || awaiting === null || propertyCount === null || plannedCents === null)
    return { id: orgId, ok: false };
  return {
    id: orgId,
    ok: true,
    unit: {
      id: orgId,
      propertyCount,
      money,
      awaitingConfirmationCount: awaiting,
      budget:
        plannedCents > 0
          ? { status: 'set', plannedCents, percentUsed: toPercent(row.budget_used_percent) }
          : { status: 'none' },
    },
  };
}

/** Pure: sums month units into one overview. `kind` decides only the shape fields the existing
 *  loaders already set (propertyId for one property, propertyCount for a portfolio or a
 *  multi-property scope), so one property / one organisation reproduces
 *  loadPropertyFinancialOverview() / loadPortfolioFinancialOverview() exactly. */
export function aggregateMonthUnits(input: {
  month: string;
  kind: 'properties' | 'organisations';
  results: MonthUnitResult[];
  attribution?: OwnershipAttribution | null;
  scopeLabel?: string | null;
}): ConsolidatedFinancialOverview {
  const { month, kind } = input;
  // A unit (property/organisation) contributes at most once, whatever the caller passed.
  const byId = new Map<string, MonthUnitResult>();
  for (const r of input.results) if (!byId.has(r.id)) byId.set(r.id, r);
  const results = [...byId.values()];
  const attributionRequested =
    kind === 'properties' && input.attribution ? input.attribution : null;
  const count = results.length;
  const scopeNote =
    kind === 'properties' && input.scopeLabel && count > 0
      ? `${input.scopeLabel}: full performance of ${count} ${count === 1 ? 'property' : 'properties'}, each counted once at 100%.`
      : null;

  if (count === 0) {
    return {
      summary: null,
      budgetUnavailable: false,
      propertyCount: 0,
      attribution: attributionRequested
        ? {
            label: attributionRequested.label,
            figures: null,
            unavailableReason: EMPTY_SCOPE_REASON,
          }
        : null,
      unavailableReason: EMPTY_SCOPE_REASON,
      scopeNote: null,
    };
  }
  if (results.some((r) => !r.ok)) {
    return {
      summary: null,
      budgetUnavailable: false,
      propertyCount: count,
      attribution: attributionRequested
        ? {
            label: attributionRequested.label,
            figures: null,
            unavailableReason: ATTRIBUTION_LOAD_FAILED,
          }
        : null,
      unavailableReason: null,
      scopeNote,
    };
  }
  const units = results.map((r) => (r as Extract<MonthUnitResult, { ok: true }>).unit);

  const money = Object.fromEntries(MONEY_KEYS.map((k) => [k, 0])) as unknown as MoneyCents;
  for (const u of units) for (const k of MONEY_KEYS) money[k] += u.money[k];
  const awaiting = units.reduce((a, u) => a + u.awaitingConfirmationCount, 0);
  const propertyCount = units.reduce((a, u) => a + u.propertyCount, 0);

  const budgetUnavailable = units.some((u) => u.budget.status === 'unavailable');
  const budgeted = units.filter(
    (u): u is MonthUnit & { budget: Extract<UnitBudget, { status: 'set' }> } =>
      u.budget.status === 'set',
  );
  const hasBudget = !budgetUnavailable && budgeted.length > 0;
  const plannedCents = budgeted.reduce((a, u) => a + u.budget.plannedCents, 0);
  const budgetPlanned = hasBudget ? plannedCents / 100 : null;
  const budgetUsedPercent =
    hasBudget && plannedCents > 0 ? divRound(money.totalExpenses * 1000, plannedCents) / 10 : null;
  const budgetRemaining = hasBudget ? (plannedCents - money.totalExpenses) / 100 : null;

  const rentCollected = money.rentCollected / 100;
  const totalExpenses = money.totalExpenses / 100;
  const single = kind === 'properties' && units.length === 1 ? units[0]! : null;

  const summary: OwnerFinancialSummary = {
    propertyId: single ? single.id : null,
    ...(single ? {} : { propertyCount }),
    month,
    rentPlanned: money.rentPlanned / 100,
    rentCollected,
    rentOutstanding: money.rentOutstanding / 100,
    utilitiesExpense: money.utilities / 100,
    waterExpense: money.water / 100,
    electricityExpense: money.electricity / 100,
    ratesAndLeviesExpense: money.ratesAndLevies / 100,
    ratesTaxesExpense: money.ratesTaxes / 100,
    leviesExpense: money.levies / 100,
    otherExpenses: money.other / 100,
    totalExpenses,
    budgetPlanned,
    budgetUsedPercent,
    budgetRemaining,
    netOperatingPosition: rentCollected - totalExpenses,
    awaitingConfirmationCount: awaiting,
    // Each unit's own alert, from its own RPC percentage (one unit -> the existing loader's alert).
    budgetAlerts: budgetUnavailable
      ? []
      : budgeted.flatMap((u) => budgetAlertsFor(u.id, month, u.budget.percentUsed)),
    utilityAnomalyAlerts: [],
  };

  let attribution: FinancialAttribution | null = null;
  if (attributionRequested) {
    const shares = units.map((u) => attributionRequested.sharesBp.get(u.id) ?? null);
    if (shares.some((bp) => bp === null)) {
      attribution = {
        label: attributionRequested.label,
        figures: null,
        unavailableReason: ATTRIBUTION_SHARE_UNKNOWN,
      };
    } else {
      let planned = 0;
      let collected = 0;
      let expenses = 0;
      units.forEach((u, i) => {
        const bp = shares[i]!;
        planned += divRound(u.money.rentPlanned * bp, 10000);
        collected += divRound(u.money.rentCollected * bp, 10000);
        expenses += divRound(u.money.totalExpenses * bp, 10000);
      });
      attribution = {
        label: attributionRequested.label,
        figures: {
          propertyCount: units.length,
          rentPlanned: planned / 100,
          rentCollected: collected / 100,
          rentOutstanding: (planned - collected) / 100,
          totalExpenses: expenses / 100,
          netOperatingPosition: collected / 100 - expenses / 100,
        },
        unavailableReason: null,
      };
    }
  }

  return {
    summary,
    budgetUnavailable,
    propertyCount,
    attribution,
    unavailableReason: null,
    scopeNote,
  };
}

/** Pure: the share each in-scope property contributes to ownership-attributed figures, for the
 *  applied ownership selection (scope.appliedOwner). An owner id -> that owner's share; an owner
 *  type -> the combined share of that type's owners. No selection or 'shared' -> null (there is no
 *  single owner to attribute to). Shares come from property_owners.ownership_pct. */
export function ownershipAttributionFor(input: {
  appliedOwner: string;
  propertyIds: Set<string> | null;
  owners: Array<{ id: string; name: string; ownerType: string }>;
  ownerships: Array<{
    propertyId: string;
    ownerId: string;
    pct: number | string | null | undefined;
  }>;
}): OwnershipAttribution | null {
  const { appliedOwner, propertyIds } = input;
  if (!appliedOwner || appliedOwner === 'shared' || propertyIds === null) return null;
  const ownerById = new Map(input.owners.map((o) => [o.id, o]));
  const typeLabels: Record<string, string> = {
    company: 'companies (combined share)',
    trust: 'trusts (combined share)',
    individual: 'individual owners (combined share)',
  };
  const isType = Object.prototype.hasOwnProperty.call(typeLabels, appliedOwner);
  const owner = isType ? null : ownerById.get(appliedOwner);
  if (!isType && !owner) return null;

  const rowsByProperty = new Map<string, Array<{ ownerId: string; bp: number | null }>>();
  for (const o of input.ownerships) {
    if (!propertyIds.has(o.propertyId)) continue;
    const n = o.pct === null || o.pct === undefined || o.pct === '' ? NaN : Number(o.pct);
    const bp = Number.isFinite(n) ? Math.round(n * 100) : null;
    const rows = rowsByProperty.get(o.propertyId) ?? [];
    rows.push({ ownerId: o.ownerId, bp: bp !== null && bp > 0 && bp <= 10000 ? bp : null });
    rowsByProperty.set(o.propertyId, rows);
  }

  const sharesBp = new Map<string, number | null>();
  for (const propertyId of propertyIds) {
    const rows = rowsByProperty.get(propertyId) ?? [];
    const consistent =
      rows.every((r) => r.bp !== null) && rows.reduce((a, r) => a + (r.bp ?? 0), 0) <= 10000;
    const mine = rows.filter((r) =>
      isType ? ownerById.get(r.ownerId)?.ownerType === appliedOwner : r.ownerId === appliedOwner,
    );
    // An owner of unknown type on the property makes an owner-type share uncertain.
    const typesKnown = !isType || rows.every((r) => ownerById.has(r.ownerId));
    sharesBp.set(
      propertyId,
      consistent && typesKnown && mine.length > 0 ? mine.reduce((a, r) => a + r.bp!, 0) : null,
    );
  }
  return { label: isType ? typeLabels[appliedOwner]! : owner!.name, sharesBp };
}

const PROPERTY_RPC_CONCURRENCY = 10;

async function fetchPropertyMonth(
  supabase: SupabaseClient,
  propertyId: string,
  month: string,
): Promise<MonthUnitResult> {
  const [summaryResult, budgetResult] = await Promise.all([
    supabase
      .rpc('owner_financial_summary', { p_property_id: propertyId, p_month: month })
      .maybeSingle(),
    supabase.rpc('budget_vs_actual', { p_property_id: propertyId, p_month: month }).maybeSingle(),
  ]);
  return parsePropertyMonth(propertyId, summaryResult, budgetResult);
}

async function fetchOrganisationMonth(
  supabase: SupabaseClient,
  orgId: string,
  month: string,
): Promise<MonthUnitResult> {
  const result = await supabase
    .rpc('owner_portfolio_financial_summary', { p_org_id: orgId, p_month: month })
    .maybeSingle();
  return parseOrganisationMonth(orgId, result);
}

/** The consolidated month overview for a resolved scope (lib/portfolioScope.ts).
 *  propertyIds null = the whole authorised portfolio: owner_portfolio_financial_summary() for each
 *  organisation in portfolioOrgIds (the caller's active memberships), which also keeps the RPC's
 *  rule that archived properties' money still counts. Otherwise the per-property RPCs for exactly
 *  those properties, two calls each, run in batches of PROPERTY_RPC_CONCURRENCY properties. */
export async function loadScopedFinancialOverview(
  supabase: SupabaseClient,
  input: {
    month: string;
    propertyIds: Set<string> | null;
    portfolioOrgIds: string[];
    attribution: OwnershipAttribution | null;
    scopeLabel: string | null;
  },
): Promise<ConsolidatedFinancialOverview> {
  const { month } = input;
  if (input.propertyIds === null) {
    const orgIds = [...new Set(input.portfolioOrgIds)];
    if (orgIds.length === 0) {
      return {
        summary: null,
        budgetUnavailable: false,
        propertyCount: 0,
        attribution: null,
        unavailableReason: null,
        scopeNote: null,
      };
    }
    const results = await Promise.all(
      orgIds.map((id) => fetchOrganisationMonth(supabase, id, month)),
    );
    return aggregateMonthUnits({ month, kind: 'organisations', results });
  }
  const ids = [...input.propertyIds];
  const results: MonthUnitResult[] = [];
  for (let i = 0; i < ids.length; i += PROPERTY_RPC_CONCURRENCY) {
    results.push(
      ...(await Promise.all(
        ids
          .slice(i, i + PROPERTY_RPC_CONCURRENCY)
          .map((id) => fetchPropertyMonth(supabase, id, month)),
      )),
    );
  }
  return aggregateMonthUnits({
    month,
    kind: 'properties',
    results,
    attribution: input.attribution,
    scopeLabel: input.scopeLabel,
  });
}
