import { describe, expect, it } from 'vitest';
import {
  aggregateMonthUnits,
  EMPTY_SCOPE_REASON,
  loadPortfolioFinancialOverview,
  loadPropertyFinancialOverview,
  loadScopedFinancialOverview,
  ownershipAttributionFor,
  parsePropertyMonth,
} from '../financialOverview';
import { parseScopeSelection, resolveScope } from '../portfolioScope';

// TD-101 consolidated monthly overview. Fictional group, November 2026. Every expected figure
// below was worked out by hand from the RPC rows in this file (the arithmetic is written next to
// each expectation), never by calling the code under test.
//
//   P1 Harbour View  -- Alpha Holdings (Pty) Ltd (company) 100%                 budget R5,000
//   P2 Oak Court     -- Alpha Holdings 60%, Baobab Family Trust (trust) 40%     no budget
//   P3 Pine Lofts    -- T. Example (individual) 87.5%, Baobab Family Trust 12.5% budget R1,000
//   P4 Mill Yard     -- Alpha Holdings, share NOT recorded (unknown)             no budget

const P = {
  P1: '00000000-0000-4000-8000-000000000001',
  P2: '00000000-0000-4000-8000-000000000002',
  P3: '00000000-0000-4000-8000-000000000003',
  P4: '00000000-0000-4000-8000-000000000004',
};
const O = {
  alpha: '00000000-0000-4000-9000-00000000000a',
  baobab: '00000000-0000-4000-9000-00000000000b',
  thandi: '00000000-0000-4000-9000-00000000000c',
};
const ORG1 = '00000000-0000-4000-a000-000000000001';
const ORG2 = '00000000-0000-4000-a000-000000000002';
const MONTH = '2026-11-01';

const owners = [
  { id: O.alpha, name: 'Alpha Holdings (Pty) Ltd', ownerType: 'company' as const },
  { id: O.baobab, name: 'Baobab Family Trust', ownerType: 'trust' as const },
  { id: O.thandi, name: 'T. Example', ownerType: 'individual' as const },
];
const ownerships = [
  { propertyId: P.P1, ownerId: O.alpha, pct: 100 },
  { propertyId: P.P2, ownerId: O.alpha, pct: '60.00' },
  { propertyId: P.P2, ownerId: O.baobab, pct: '40.00' },
  { propertyId: P.P3, ownerId: O.thandi, pct: 87.5 },
  { propertyId: P.P3, ownerId: O.baobab, pct: 12.5 },
  { propertyId: P.P4, ownerId: O.alpha, pct: null },
];

function summaryRow(r: {
  planned: number;
  collected: number;
  water: number;
  electricity: number;
  ratesTaxes: number;
  levies: number;
  other: number;
  awaiting: number;
}) {
  // Shaped exactly like owner_financial_summary() output; the derived columns are the RPC's own
  // sums, written out here as literals so the fixture is self-checking (see the asserts below).
  return {
    rent_planned: r.planned,
    rent_collected: r.collected,
    rent_outstanding: Math.round((r.planned - r.collected) * 100) / 100,
    utilities_expense: Math.round((r.water + r.electricity) * 100) / 100,
    water_expense: r.water,
    electricity_expense: r.electricity,
    rates_and_levies_expense: Math.round((r.ratesTaxes + r.levies) * 100) / 100,
    rates_taxes_expense: r.ratesTaxes,
    levies_expense: r.levies,
    other_expenses: r.other,
    total_expenses:
      Math.round((r.water + r.electricity + r.ratesTaxes + r.levies + r.other) * 100) / 100,
    awaiting_confirmation_count: r.awaiting,
  };
}

const SUMMARY = {
  // total 820.40 + 1310.25 + 950.00 + 1200.00 + 333.33 = 4613.98; outstanding 12000 - 10500.50
  [P.P1]: summaryRow({
    planned: 12000,
    collected: 10500.5,
    water: 820.4,
    electricity: 1310.25,
    ratesTaxes: 950,
    levies: 1200,
    other: 333.33,
    awaiting: 1,
  }),
  // total 1105.10 + 2240.90 + 1480.75 + 0 + 2799.99 = 7626.74
  [P.P2]: summaryRow({
    planned: 18500,
    collected: 18500,
    water: 1105.1,
    electricity: 2240.9,
    ratesTaxes: 1480.75,
    levies: 0,
    other: 2799.99,
    awaiting: 0,
  }),
  // total 0 + 615.15 + 410.00 + 0 + 0 = 1025.15
  [P.P3]: summaryRow({
    planned: 7250,
    collected: 3625,
    water: 0,
    electricity: 615.15,
    ratesTaxes: 410,
    levies: 0,
    other: 0,
    awaiting: 2,
  }),
  // total 100.00
  [P.P4]: summaryRow({
    planned: 4000,
    collected: 4000,
    water: 0,
    electricity: 0,
    ratesTaxes: 100,
    levies: 0,
    other: 0,
    awaiting: 0,
  }),
};

// budget_vs_actual(): one row when a budget is set (actual = the same expense set as the summary's
// total_expenses), no row otherwise. percent_used = round(actual / planned * 100, 1).
const BUDGET: Record<string, unknown> = {
  // 4613.98 / 5000 * 100 = 92.2796 -> 92.3; remaining 5000 - 4613.98 = 386.02
  [P.P1]: {
    budget_id: 'b1',
    planned_amount: 5000,
    actual_amount: 4613.98,
    remaining_amount: 386.02,
    variance_amount: -386.02,
    percent_used: 92.3,
  },
  [P.P2]: null,
  // 1025.15 / 1000 * 100 = 102.515 -> 102.5; remaining 1000 - 1025.15 = -25.15
  [P.P3]: {
    budget_id: 'b3',
    planned_amount: 1000,
    actual_amount: 1025.15,
    remaining_amount: -25.15,
    variance_amount: 25.15,
    percent_used: 102.5,
  },
  [P.P4]: null,
};

type Rpc = { data: unknown; error: unknown };
const ok = (data: unknown): Rpc => ({ data, error: null });
const denied: Rpc = {
  data: null,
  error: { message: "Caller does not have access to this property's financial summary" },
};

function mockSupabase(overrides: {
  summary?: Record<string, Rpc>;
  budget?: Record<string, Rpc>;
  portfolio?: Record<string, Rpc>;
}) {
  const calls: Array<{ fn: string; key: string }> = [];
  const client = {
    rpc(fn: string, args: Record<string, string>) {
      const key = args.p_property_id ?? args.p_org_id ?? '';
      calls.push({ fn, key });
      let result: Rpc = denied; // anything not in the fixture behaves like an unseen property
      if (fn === 'owner_financial_summary') {
        result = overrides.summary?.[key] ?? (SUMMARY[key] ? ok(SUMMARY[key]) : denied);
      } else if (fn === 'budget_vs_actual') {
        result = overrides.budget?.[key] ?? (key in BUDGET ? ok(BUDGET[key]) : denied);
      } else if (fn === 'owner_portfolio_financial_summary') {
        result = overrides.portfolio?.[key] ?? denied;
      }
      return { maybeSingle: async () => result };
    },
  };
  return { calls, client: client as never };
}

/** Money compared to the cent: the figures are rand amounts, so a float representation
 *  difference below half a cent is not a different number. */
const cents = (v: number | null | undefined) =>
  v === null || v === undefined ? v : Math.round(v * 100);

function scopeFor(owner: string | null, propertyId: string | null = null) {
  return resolveScope({
    selection: parseScopeSelection({ owner, propertyId }),
    propertyIds: Object.values(P),
    owners,
    ownerships,
  });
}

async function overviewFor(
  owner: string | null,
  overrides: Parameters<typeof mockSupabase>[0] = {},
  propertyId: string | null = null,
) {
  const scope = scopeFor(owner, propertyId);
  const { client, calls } = mockSupabase(overrides);
  const result = await loadScopedFinancialOverview(client, {
    month: MONTH,
    propertyIds: scope.propertyIds,
    portfolioOrgIds: [ORG1],
    attribution: ownershipAttributionFor({
      appliedOwner: scope.appliedOwner,
      propertyIds: scope.propertyIds,
      owners,
      ownerships,
    }),
    scopeLabel: scope.label,
  });
  return { result, calls, scope };
}

describe('fixture self-check', () => {
  it('each summary row is internally consistent (the RPC identities hold)', () => {
    expect(SUMMARY[P.P1]!.total_expenses).toBe(4613.98);
    expect(SUMMARY[P.P2]!.total_expenses).toBe(7626.74);
    expect(SUMMARY[P.P3]!.total_expenses).toBe(1025.15);
    expect(SUMMARY[P.P1]!.rent_outstanding).toBe(1499.5);
  });
});

describe('consolidated overview: an ownership company covering several properties', () => {
  it('Alpha Holdings: full = P1 + P2 at 100%, attributed = P1 x 100% + P2 x 60%', async () => {
    // P4 (share unknown) is also Alpha's, so narrow to the two known properties via a fixture
    // without P4 for this case.
    const known = ownerships.filter((o) => o.propertyId !== P.P4);
    const scope = resolveScope({
      selection: parseScopeSelection({ owner: O.alpha }),
      propertyIds: [P.P1, P.P2, P.P3],
      owners,
      ownerships: known,
    });
    expect([...scope.propertyIds!].sort()).toEqual([P.P1, P.P2]);
    const { client } = mockSupabase({});
    const r = await loadScopedFinancialOverview(client, {
      month: MONTH,
      propertyIds: scope.propertyIds,
      portfolioOrgIds: [ORG1],
      attribution: ownershipAttributionFor({
        appliedOwner: scope.appliedOwner,
        propertyIds: scope.propertyIds,
        owners,
        ownerships: known,
      }),
      scopeLabel: scope.label,
    });
    const s = r.summary!;
    expect(s.propertyId).toBeNull();
    expect(s.propertyCount).toBe(2);
    expect(cents(s.rentPlanned)).toBe(3050000); // 12000.00 + 18500.00 = 30500.00
    expect(cents(s.rentCollected)).toBe(2900050); // 10500.50 + 18500.00 = 29000.50
    expect(cents(s.rentOutstanding)).toBe(149950); // 1499.50 + 0.00
    expect(cents(s.waterExpense)).toBe(192550); // 820.40 + 1105.10 = 1925.50
    expect(cents(s.electricityExpense)).toBe(355115); // 1310.25 + 2240.90 = 3551.15
    expect(cents(s.utilitiesExpense)).toBe(547665); // 2130.65 + 3346.00 = 5476.65
    expect(cents(s.ratesTaxesExpense)).toBe(243075); // 950.00 + 1480.75 = 2430.75
    expect(cents(s.leviesExpense)).toBe(120000); // 1200.00 + 0.00
    expect(cents(s.ratesAndLeviesExpense)).toBe(363075); // 2150.00 + 1480.75 = 3630.75
    expect(cents(s.otherExpenses)).toBe(313332); // 333.33 + 2799.99 = 3133.32
    expect(cents(s.totalExpenses)).toBe(1224072); // 4613.98 + 7626.74 = 12240.72
    expect(cents(s.netOperatingPosition)).toBe(1675978); // 29000.50 - 12240.72 = 16759.78
    expect(s.awaitingConfirmationCount).toBe(1); // 1 + 0
    // Budget: only P1 has one. Portfolio RPC formula: all expenses in scope / total planned.
    expect(cents(s.budgetPlanned)).toBe(500000); // 5000.00
    expect(s.budgetUsedPercent).toBe(244.8); // 12240.72 / 5000 * 100 = 244.8144 -> 244.8
    expect(cents(s.budgetRemaining)).toBe(-724072); // 5000.00 - 12240.72 = -7240.72
    expect(r.budgetUnavailable).toBe(false);
    expect(r.scopeNote).toBe(
      'Alpha Holdings (Pty) Ltd: full performance of 2 properties, each counted once at 100%.',
    );

    const a = r.attribution!;
    expect(a.label).toBe('Alpha Holdings (Pty) Ltd');
    expect(a.unavailableReason).toBeNull();
    expect(a.figures!.propertyCount).toBe(2);
    expect(cents(a.figures!.rentPlanned)).toBe(2310000); // 12000.00 + 18500 x 0.6 (11100.00)
    expect(cents(a.figures!.rentCollected)).toBe(2160050); // 10500.50 + 11100.00 = 21600.50
    expect(cents(a.figures!.rentOutstanding)).toBe(149950); // 23100.00 - 21600.50
    // 4613.98 + 7626.74 x 0.6 (= 4576.044 -> 4576.04) = 9190.02
    expect(cents(a.figures!.totalExpenses)).toBe(919002);
    expect(cents(a.figures!.netOperatingPosition)).toBe(1241048); // 21600.50 - 9190.02
  });
});

describe('consolidated overview: a trust, with half-cent rounding per property', () => {
  it('Baobab Family Trust: full = P2 + P3, attributed = P2 x 40% + P3 x 12.5%', async () => {
    const { result: r, calls } = await overviewFor(O.baobab);
    const s = r.summary!;
    expect(cents(s.rentPlanned)).toBe(2575000); // 18500.00 + 7250.00 = 25750.00
    expect(cents(s.rentCollected)).toBe(2212500); // 18500.00 + 3625.00 = 22125.00
    expect(cents(s.rentOutstanding)).toBe(362500); // 0.00 + 3625.00
    expect(cents(s.waterExpense)).toBe(110510); // 1105.10 + 0
    expect(cents(s.electricityExpense)).toBe(285605); // 2240.90 + 615.15 = 2856.05
    expect(cents(s.utilitiesExpense)).toBe(396115); // 3346.00 + 615.15 = 3961.15
    expect(cents(s.ratesTaxesExpense)).toBe(189075); // 1480.75 + 410.00 = 1890.75
    expect(cents(s.leviesExpense)).toBe(0);
    expect(cents(s.otherExpenses)).toBe(279999); // 2799.99 + 0
    expect(cents(s.totalExpenses)).toBe(865189); // 7626.74 + 1025.15 = 8651.89
    expect(cents(s.netOperatingPosition)).toBe(1347311); // 22125.00 - 8651.89 = 13473.11
    expect(s.awaitingConfirmationCount).toBe(2); // 0 + 2
    expect(cents(s.budgetPlanned)).toBe(100000); // only P3: 1000.00
    expect(s.budgetUsedPercent).toBe(865.2); // 8651.89 / 1000 * 100 = 865.189 -> 865.2
    expect(cents(s.budgetRemaining)).toBe(-765189); // 1000.00 - 8651.89
    // Each in-scope property queried exactly once, nothing else.
    expect(
      calls
        .filter((c) => c.fn === 'owner_financial_summary')
        .map((c) => c.key)
        .sort(),
    ).toEqual([P.P2, P.P3]);
    expect(calls.some((c) => c.fn === 'owner_portfolio_financial_summary')).toBe(false);

    const f = r.attribution!.figures!;
    // planned: 18500 x 0.4 = 7400.00; 7250 x 0.125 = 906.25 -> 8306.25
    expect(cents(f.rentPlanned)).toBe(830625);
    // collected: 7400.00 + 3625 x 0.125 (= 453.125 -> 453.13, half away from zero) = 7853.13
    expect(cents(f.rentCollected)).toBe(785313);
    expect(cents(f.rentOutstanding)).toBe(45312); // 8306.25 - 7853.13 = 453.12
    // expenses: 7626.74 x 0.4 = 3050.696 -> 3050.70; 1025.15 x 0.125 = 128.14375 -> 128.14
    expect(cents(f.totalExpenses)).toBe(317884); // 3050.70 + 128.14 = 3178.84
    expect(cents(f.netOperatingPosition)).toBe(467429); // 7853.13 - 3178.84 = 4674.29
  });

  it("the owner-type filter 'trust' gives the same attribution (one trust in the group)", async () => {
    const { result: r } = await overviewFor('trust');
    expect(r.attribution!.label).toBe('trusts (combined share)');
    expect(cents(r.attribution!.figures!.rentCollected)).toBe(785313);
    expect(cents(r.attribution!.figures!.totalExpenses)).toBe(317884);
  });
});

describe('shared property counted once', () => {
  it("'shared' scope: Oak Court once at 100%, never 60% + 40% twice; no single owner to attribute", async () => {
    const { result: r, calls } = await overviewFor('shared');
    // P2 and P3 both have two owners.
    expect(
      calls
        .filter((c) => c.fn === 'owner_financial_summary')
        .map((c) => c.key)
        .sort(),
    ).toEqual([P.P2, P.P3]);
    expect(cents(r.summary!.totalExpenses)).toBe(865189); // 7626.74 + 1025.15
    expect(r.attribution).toBeNull();
  });

  it('a property passed twice (e.g. once per ownership row) contributes once', () => {
    const p2 = parsePropertyMonth(P.P2, ok(SUMMARY[P.P2]), ok(null));
    const r = aggregateMonthUnits({ month: MONTH, kind: 'properties', results: [p2, p2] });
    expect(cents(r.summary!.totalExpenses)).toBe(762674);
    expect(r.summary!.propertyId).toBe(P.P2);
    expect(r.propertyCount).toBe(1);
  });

  it("the co-owners' attributed shares of Oak Court add back to its full figure", () => {
    const p2 = parsePropertyMonth(P.P2, ok(SUMMARY[P.P2]), ok(null));
    const share = (owner: string) =>
      aggregateMonthUnits({
        month: MONTH,
        kind: 'properties',
        results: [p2],
        attribution: ownershipAttributionFor({
          appliedOwner: owner,
          propertyIds: new Set([P.P2]),
          owners,
          ownerships,
        }),
      }).attribution!.figures!;
    // 7626.74 x 0.6 = 4576.044 -> 4576.04; x 0.4 = 3050.696 -> 3050.70; 4576.04 + 3050.70 = 7626.74
    expect(cents(share(O.alpha).totalExpenses)! + cents(share(O.baobab).totalExpenses)!).toBe(
      762674,
    );
  });
});

describe('unknown values are unavailable, never R0', () => {
  it('unknown share: full figures shown, attributed figures unavailable', async () => {
    // Alpha's scope includes P4, whose ownership_pct is missing.
    const { result: r } = await overviewFor(O.alpha);
    expect(r.summary).not.toBeNull();
    // P1 + P2 + P4: 4613.98 + 7626.74 + 100.00 = 12340.72
    expect(cents(r.summary!.totalExpenses)).toBe(1234072);
    expect(r.attribution!.figures).toBeNull();
    expect(r.attribution!.unavailableReason).toMatch(/ownership share is not recorded/);
  });

  it('shares recorded above 100% on a property are treated as unknown', () => {
    const attribution = ownershipAttributionFor({
      appliedOwner: O.alpha,
      propertyIds: new Set([P.P1]),
      owners,
      ownerships: [
        { propertyId: P.P1, ownerId: O.alpha, pct: 70 },
        { propertyId: P.P1, ownerId: O.baobab, pct: 40 },
      ],
    });
    expect(attribution!.sharesBp.get(P.P1)).toBeNull();
  });

  it('owner type sums the shares of every owner of that type on the property', () => {
    const attribution = ownershipAttributionFor({
      appliedOwner: 'company',
      propertyIds: new Set([P.P1]),
      owners: [...owners, { id: 'co-2', name: 'Delta Example Co', ownerType: 'company' as const }],
      ownerships: [
        { propertyId: P.P1, ownerId: O.alpha, pct: '30.00' },
        { propertyId: P.P1, ownerId: 'co-2', pct: '20.00' },
        { propertyId: P.P1, ownerId: O.thandi, pct: '50.00' },
      ],
    });
    expect(attribution!.sharesBp.get(P.P1)).toBe(5000); // 30% + 20% = 50.00%
  });

  it('RPC error on one property: the whole overview is unavailable (no partial total)', async () => {
    const { result: r } = await overviewFor(O.baobab, { summary: { [P.P3]: denied } });
    expect(r.summary).toBeNull();
    expect(r.unavailableReason).toBeNull(); // the section's generic "could not be loaded" text
    expect(r.attribution!.figures).toBeNull();
    expect(r.attribution!.unavailableReason).toMatch(/could not be loaded/);
  });

  it('malformed summary row (a null money column) is unavailable, not zero', () => {
    const bad = { ...SUMMARY[P.P1], rent_collected: null };
    expect(parsePropertyMonth(P.P1, ok(bad), ok(null)).ok).toBe(false);
    expect(parsePropertyMonth(P.P1, ok(null), ok(null)).ok).toBe(false);
  });

  it('budget RPC error: budget unavailable (not "not configured", not R0); rest shown', async () => {
    const { result: r } = await overviewFor(O.baobab, { budget: { [P.P2]: denied } });
    expect(r.summary).not.toBeNull();
    expect(cents(r.summary!.totalExpenses)).toBe(865189);
    expect(r.budgetUnavailable).toBe(true);
    expect(r.summary!.budgetPlanned).toBeNull();
    expect(r.summary!.budgetUsedPercent).toBeNull();
    expect(r.summary!.budgetRemaining).toBeNull();
    expect(r.summary!.budgetAlerts).toEqual([]);
  });

  it('empty scope (property not visible): explicit reason, no figures', async () => {
    const { result: r, calls } = await overviewFor(
      null,
      {},
      '00000000-0000-4000-8000-0000000000ff',
    );
    expect(r.summary).toBeNull();
    expect(r.unavailableReason).toBe(EMPTY_SCOPE_REASON);
    expect(calls).toEqual([]); // nothing is queried for a property outside the visible set
  });

  it('a property the caller cannot read (RPC raises) never contributes', async () => {
    // Simulates a tampered scope: an id that is not in the caller's visible set reaches the loader.
    const { client } = mockSupabase({});
    const r = await loadScopedFinancialOverview(client, {
      month: MONTH,
      propertyIds: new Set([P.P1, '00000000-0000-4000-8000-0000000000ff']),
      portfolioOrgIds: [],
      attribution: null,
      scopeLabel: 'Example',
    });
    expect(r.summary).toBeNull();
  });
});

describe('single property and whole portfolio reproduce the existing loaders exactly', () => {
  it.each([P.P1, P.P2, P.P3])('property %s equals loadPropertyFinancialOverview()', async (id) => {
    const { client } = mockSupabase({});
    const expected = await loadPropertyFinancialOverview(client, id, MONTH);
    const { result } = await overviewFor(null, {}, id);
    expect(result.summary).toEqual(expected);
    expect(result.attribution).toBeNull();
    expect(result.scopeNote).toBeNull();
  });

  it('single property with an owner selected: identical full figures plus that owner share', async () => {
    const { client } = mockSupabase({});
    const expected = await loadPropertyFinancialOverview(client, P.P3, MONTH);
    const { result } = await overviewFor(O.baobab, {}, P.P3);
    expect(result.summary).toEqual(expected);
    // 3625.00 x 0.125 = 453.125 -> 453.13; 1025.15 x 0.125 = 128.14375 -> 128.14
    expect(cents(result.attribution!.figures!.rentCollected)).toBe(45313);
    expect(cents(result.attribution!.figures!.totalExpenses)).toBe(12814);
    expect(cents(result.attribution!.figures!.netOperatingPosition)).toBe(32499); // 453.13 - 128.14
  });

  const portfolioRow = {
    rent_planned: 37750,
    rent_collected: 32625.5,
    rent_outstanding: 5124.5,
    utilities_expense: 8091.8,
    water_expense: 1925.5,
    electricity_expense: 6166.3,
    rates_and_levies_expense: 4040.75,
    rates_taxes_expense: 2840.75,
    levies_expense: 1200,
    other_expenses: 3133.32,
    total_expenses: 15265.87,
    budget_planned: 6000,
    budget_actual: 15265.87,
    budget_remaining: -9265.87,
    budget_used_percent: 254.4, // 15265.87 / 6000 * 100 = 254.431 -> 254.4
    net_operating_position: 17359.63,
    awaiting_confirmation_count: 3,
    property_count: 3,
  };

  it('whole portfolio, one organisation: equals loadPortfolioFinancialOverview()', async () => {
    const overrides = { portfolio: { [ORG1]: ok(portfolioRow) } };
    const { client } = mockSupabase(overrides);
    const expected = await loadPortfolioFinancialOverview(client, ORG1, MONTH);
    const { result, calls } = await overviewFor(null, overrides);
    expect(result.summary).toEqual(expected);
    expect(calls.map((c) => c.fn)).toEqual(['owner_portfolio_financial_summary']);
  });

  it('whole portfolio, no budget anywhere: "not configured" exactly as before', async () => {
    const row = {
      ...portfolioRow,
      budget_planned: 0,
      budget_remaining: -15265.87,
      budget_used_percent: null,
    };
    const overrides = { portfolio: { [ORG1]: ok(row) } };
    const { client } = mockSupabase(overrides);
    const expected = await loadPortfolioFinancialOverview(client, ORG1, MONTH);
    const { result } = await overviewFor(null, overrides);
    expect(result.summary).toEqual(expected);
    expect(result.summary!.budgetPlanned).toBeNull();
  });

  it('whole portfolio across two organisations: summed, percentage recomputed', async () => {
    const second = {
      ...portfolioRow,
      rent_planned: 1000,
      rent_collected: 500,
      rent_outstanding: 500,
      utilities_expense: 0,
      water_expense: 0,
      electricity_expense: 0,
      rates_and_levies_expense: 0,
      rates_taxes_expense: 0,
      levies_expense: 0,
      other_expenses: 734.13,
      total_expenses: 734.13,
      budget_planned: 2000,
      budget_actual: 734.13,
      budget_remaining: 1265.87,
      budget_used_percent: 36.7,
      net_operating_position: -234.13,
      awaiting_confirmation_count: 0,
      property_count: 1,
    };
    const { client } = mockSupabase({
      portfolio: { [ORG1]: ok(portfolioRow), [ORG2]: ok(second) },
    });
    const r = await loadScopedFinancialOverview(client, {
      month: MONTH,
      propertyIds: null,
      portfolioOrgIds: [ORG1, ORG2, ORG1],
      attribution: null,
      scopeLabel: null,
    });
    const s = r.summary!;
    expect(s.propertyCount).toBe(4); // 3 + 1
    expect(cents(s.rentCollected)).toBe(3312550); // 32625.50 + 500.00
    expect(cents(s.totalExpenses)).toBe(1600000); // 15265.87 + 734.13 = 16000.00
    expect(cents(s.netOperatingPosition)).toBe(1712550); // 33125.50 - 16000.00
    expect(cents(s.budgetPlanned)).toBe(800000); // 6000 + 2000
    expect(s.budgetUsedPercent).toBe(200); // 16000 / 8000 * 100
    expect(cents(s.budgetRemaining)).toBe(-800000); // 8000 - 16000
  });

  it('whole portfolio: an organisation RPC error makes it unavailable', async () => {
    const { client } = mockSupabase({ portfolio: { [ORG1]: ok(portfolioRow) } });
    const r = await loadScopedFinancialOverview(client, {
      month: MONTH,
      propertyIds: null,
      portfolioOrgIds: [ORG1, ORG2],
      attribution: null,
      scopeLabel: null,
    });
    expect(r.summary).toBeNull();
  });
});
