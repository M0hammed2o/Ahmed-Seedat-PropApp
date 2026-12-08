import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  loadPortfolioFinancialOverview,
  loadPropertyFinancialOverview,
  loadScopedFinancialOverview,
  ownershipAttributionFor,
} from '../financialOverview';
import { parseScopeSelection, resolveScope, type ScopeOwner } from '../portfolioScope';

// TD-101 consolidated monthly overview against REAL local Supabase (the RPCs as migrated, RLS and
// SECURITY DEFINER checks included). Fictional group, March 2026:
//
//   PA Kestrel Point  -- Kestrel Holdings (Pty) Ltd 100%                budget R5,000
//   PB Marula Court   -- Kestrel 60%, Marula Family Trust 40%           multi-unit agreement layout
//   PC Wild Fig House -- Marula Family Trust 100%
//
// A principal sees everything; a viewer in 'selected' mode has read_only access to PA only.
// Every expected figure is hand-calculated in the comments, never produced by the code under test.

const URL_ = 'http://127.0.0.1:54321';
// Local Supabase demo keys (public defaults for `supabase start`, not secrets).
const SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';
const ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
const PASSWORD = 'TestPassw0rd!23';
const MONTH = '2026-03-01';

let reachable = false;
try {
  reachable = (await fetch(`${URL_}/auth/v1/health`)).ok;
} catch {
  reachable = false;
}
const d = reachable ? describe : describe.skip;
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const cents = (v: number | null | undefined) =>
  v === null || v === undefined ? v : Math.round(v * 100);

d('consolidated monthly financial overview (real local Supabase)', () => {
  const svc: SupabaseClient = createClient(URL_, SERVICE_ROLE_KEY, opts);
  const principal: SupabaseClient = createClient(URL_, ANON_KEY, opts);
  const restricted: SupabaseClient = createClient(URL_, ANON_KEY, opts);
  const sfx = randomUUID().slice(0, 8);
  let orgId = '';
  const users: Record<'principal' | 'restricted', string> = { principal: '', restricted: '' };
  const prop: Record<'PA' | 'PB' | 'PC', string> = { PA: '', PB: '', PC: '' };
  const owner: Record<'kestrel' | 'marula', string> = { kestrel: '', marula: '' };

  async function must<T>(
    label: string,
    p: PromiseLike<{ data: T; error: { message: string } | null }>,
  ) {
    const { data, error } = await p;
    if (error) throw new Error(`${label}: ${error.message}`);
    return data as NonNullable<T>;
  }

  async function lease(
    propertyId: string,
    unitLabel: string,
    rent: number,
    schedule: { amount: number; paid: number } | null,
  ) {
    const unitId = (
      await must(
        'unit',
        svc
          .from('units')
          .insert({ org_id: orgId, property_id: propertyId, unit_label: unitLabel })
          .select('id')
          .single(),
      )
    ).id as string;
    const tenantId = (
      await must(
        'tenant',
        svc
          .from('tenants')
          .insert({ org_id: orgId, full_name: `Tenant ${unitLabel} ${sfx}` })
          .select('id')
          .single(),
      )
    ).id as string;
    const leaseId = (
      await must(
        'lease',
        svc
          .from('leases')
          .insert({
            org_id: orgId,
            unit_id: unitId,
            start_date: '2026-01-01',
            rent_amount: rent,
            status: 'active',
          })
          .select('id')
          .single(),
      )
    ).id as string;
    if (!schedule) return;
    await must(
      'schedule',
      svc.from('rent_schedules').insert({
        org_id: orgId,
        lease_id: leaseId,
        due_date: MONTH,
        amount: schedule.amount,
        status: 'invoiced',
      }),
    );
    const invoiceId = (
      await must(
        'invoice',
        svc
          .from('invoices')
          .insert({
            org_id: orgId,
            lease_id: leaseId,
            tenant_id: tenantId,
            period: MONTH,
            amount: schedule.amount,
            status: 'issued',
            issued_at: `${MONTH}T08:00:00Z`,
            source: 'rent_schedule',
            invoice_number: `TD101-${sfx}-${unitLabel}`,
          })
          .select('id')
          .single(),
      )
    ).id as string;
    if (schedule.paid > 0)
      await must(
        'payment',
        svc.from('invoice_payments').insert({
          invoice_id: invoiceId,
          org_id: orgId,
          tenant_id: tenantId,
          amount: schedule.paid,
          paid_at: '2026-03-03T10:00:00Z',
          method: 'eft',
        }),
      );
  }

  beforeAll(async () => {
    for (const k of ['principal', 'restricted'] as const) {
      const u = await svc.auth.admin.createUser({
        email: `td101-${k}-${sfx}@propertyvault.example`,
        password: PASSWORD,
        email_confirm: true,
      });
      if (u.error) throw u.error;
      users[k] = u.data.user!.id;
    }
    orgId = (
      await must(
        'org',
        svc
          .from('organizations')
          .insert({ legal_name: `TD101 Overview ${sfx}`, org_type: 'agency', status: 'active' })
          .select('id')
          .single(),
      )
    ).id as string;
    const names = { PA: 'Kestrel Point', PB: 'Marula Court', PC: 'Wild Fig House' } as const;
    for (const k of ['PA', 'PB', 'PC'] as const) {
      prop[k] = (
        await must(
          'property',
          svc
            .from('properties')
            .insert({
              org_id: orgId,
              nickname: `${names[k]} ${sfx}`,
              address_line1: '1 Example Road',
              city: 'Durban',
            })
            .select('id')
            .single(),
        )
      ).id as string;
    }
    await must(
      'members',
      svc.from('organization_members').insert([
        {
          org_id: orgId,
          user_id: users.principal,
          role: 'principal',
          status: 'active',
          joined_at: new Date().toISOString(),
          property_access_mode: 'all',
        },
        {
          org_id: orgId,
          user_id: users.restricted,
          role: 'viewer',
          status: 'active',
          joined_at: new Date().toISOString(),
          property_access_mode: 'selected',
        },
      ]),
    );
    await must(
      'property_access',
      svc.from('property_access').upsert(
        {
          property_id: prop.PA,
          user_id: users.restricted,
          property_role: 'read_only',
          granted_by: users.principal,
        },
        { onConflict: 'property_id,user_id' },
      ),
    );
    owner.kestrel = (
      await must(
        'owner',
        svc
          .from('owners')
          .insert({ org_id: orgId, name: `Kestrel Holdings ${sfx}`, owner_type: 'company' })
          .select('id')
          .single(),
      )
    ).id as string;
    owner.marula = (
      await must(
        'owner',
        svc
          .from('owners')
          .insert({ org_id: orgId, name: `Marula Family Trust ${sfx}`, owner_type: 'trust' })
          .select('id')
          .single(),
      )
    ).id as string;
    await must(
      'property_owners',
      svc.from('property_owners').insert([
        { property_id: prop.PA, owner_id: owner.kestrel, ownership_pct: 100 },
        { property_id: prop.PB, owner_id: owner.kestrel, ownership_pct: 60 },
        { property_id: prop.PB, owner_id: owner.marula, ownership_pct: 40 },
        { property_id: prop.PC, owner_id: owner.marula, ownership_pct: 100 },
      ]),
    );

    // Rent. PA: 10000 due, 7500.25 paid. PB: a two-unit agreement laid out as migration 238 does
    // (full rent and the only schedule on the primary unit; the other unit's lease carries 0 and
    // no schedule): 18000 due, 18000 paid. PC: 6400 due, nothing paid.
    await lease(prop.PA, 'A1', 10000, { amount: 10000, paid: 7500.25 });
    await lease(prop.PB, 'B1', 18000, { amount: 18000, paid: 18000 });
    await lease(prop.PB, 'B2', 0, null);
    await lease(prop.PC, 'C1', 6400, { amount: 6400, paid: 0 });

    const expense = (
      propertyId: string,
      category: string,
      code: string,
      amount: number,
      date = '2026-03-15',
      status = 'pending', // 'recorded' needs a journal entry; the RPCs exclude only 'void'
    ) => ({
      org_id: orgId,
      property_id: propertyId,
      category,
      category_code: code,
      amount,
      invoice_date: date,
      status,
    });
    await must(
      'expenses',
      svc.from('expenses').insert([
        // PA: 812.40 + 1290.10 + 955.00 + 300.00 = 3357.50
        expense(prop.PA, 'Water', 'water', 812.4),
        expense(prop.PA, 'Electricity', 'electricity', 1290.1),
        expense(prop.PA, 'Rates and taxes', 'rates_taxes', 955),
        expense(prop.PA, 'Maintenance', 'maintenance', 300),
        expense(prop.PA, 'Maintenance', 'maintenance', 999.99, '2026-03-20', 'void'), // excluded
        expense(prop.PA, 'Water', 'water', 111.11, '2026-02-27'), // other month, excluded
        // PB: 1500.00 + 649.99 = 2149.99
        expense(prop.PB, 'Levies', 'levies', 1500),
        expense(prop.PB, 'Insurance', 'insurance', 649.99),
        // PC: 333.33
        expense(prop.PC, 'Water', 'water', 333.33),
      ]),
    );
    await must(
      'budget',
      svc.from('property_budgets').insert({
        org_id: orgId,
        property_id: prop.PA,
        month: MONTH,
        planned_amount: 5000,
        created_by: users.principal,
      }),
    );

    for (const [k, client] of [
      ['principal', principal],
      ['restricted', restricted],
    ] as const) {
      const s = await client.auth.signInWithPassword({
        email: `td101-${k}-${sfx}@propertyvault.example`,
        password: PASSWORD,
      });
      if (s.error) throw s.error;
    }
  }, 120_000);

  afterAll(async () => {
    // Best effort only. Creating a property writes immutable audit_events rows that reference it,
    // so the fictional organisation (unique "TD101 Overview <suffix>" name) stays in the disposable
    // local database, like every other property-creating integration fixture here; the principal
    // stays too (property_budgets.created_by references it).
    for (const id of Object.values(users))
      if (id) await svc.auth.admin.deleteUser(id).catch(() => undefined);
  });

  /** The dashboard/reports pipeline: RLS-scoped reads -> resolveScope -> attribution -> loader. */
  async function overviewAs(client: SupabaseClient, ownerSelection: string | null) {
    const [props, owners, ownerships] = await Promise.all([
      client.from('properties').select('id').eq('org_id', orgId).eq('status', 'active'),
      client.from('owners').select('id, name, owner_type').eq('org_id', orgId),
      client
        .from('property_owners')
        .select('property_id, owner_id, ownership_pct, properties!inner(org_id)')
        .eq('properties.org_id', orgId),
    ]);
    for (const r of [props, owners, ownerships]) if (r.error) throw r.error;
    const scopeOwners: ScopeOwner[] = (owners.data ?? []).map((o) => ({
      id: o.id as string,
      name: o.name as string,
      ownerType: o.owner_type as ScopeOwner['ownerType'],
    }));
    const rows = (ownerships.data ?? []).map((r) => ({
      propertyId: r.property_id as string,
      ownerId: r.owner_id as string,
      pct: r.ownership_pct as number | string | null,
    }));
    const scope = resolveScope({
      selection: parseScopeSelection({ owner: ownerSelection }),
      propertyIds: (props.data ?? []).map((p) => p.id as string),
      owners: scopeOwners,
      ownerships: rows,
    });
    const result = await loadScopedFinancialOverview(client as never, {
      month: MONTH,
      propertyIds: scope.propertyIds,
      portfolioOrgIds: [orgId],
      attribution: ownershipAttributionFor({
        appliedOwner: scope.appliedOwner,
        propertyIds: scope.propertyIds,
        owners: scopeOwners,
        ownerships: rows,
      }),
      scopeLabel: scope.label,
    });
    return { scope, result, ownershipRows: rows };
  }

  it('company scope: full PA + PB at 100% (agreement once), attributed PA x 100% + PB x 60%', async () => {
    const { scope, result } = await overviewAs(principal, owner.kestrel);
    expect([...scope.propertyIds!].sort()).toEqual([prop.PA, prop.PB].sort());
    const s = result.summary!;
    expect(s.propertyCount).toBe(2);
    expect(cents(s.rentPlanned)).toBe(2800000); // 10000 + 18000 (B2's zero-rent lease adds nothing)
    expect(cents(s.rentCollected)).toBe(2550025); // 7500.25 + 18000.00
    expect(cents(s.rentOutstanding)).toBe(249975); // 2499.75 + 0
    expect(cents(s.waterExpense)).toBe(81240); // void + February expenses excluded by the RPC
    expect(cents(s.electricityExpense)).toBe(129010);
    expect(cents(s.ratesTaxesExpense)).toBe(95500);
    expect(cents(s.leviesExpense)).toBe(150000);
    expect(cents(s.otherExpenses)).toBe(94999); // 300.00 maintenance + 649.99 insurance
    expect(cents(s.totalExpenses)).toBe(550749); // 3357.50 + 2149.99 = 5507.49
    expect(cents(s.netOperatingPosition)).toBe(1999276); // 25500.25 - 5507.49 = 19992.76
    expect(cents(s.budgetPlanned)).toBe(500000);
    expect(s.budgetUsedPercent).toBe(110.1); // 5507.49 / 5000 * 100 = 110.1498 -> 110.1
    expect(cents(s.budgetRemaining)).toBe(-50749); // 5000 - 5507.49
    expect(result.budgetUnavailable).toBe(false);

    const f = result.attribution!.figures!;
    expect(cents(f.rentPlanned)).toBe(2080000); // 10000 + 18000 x 0.6 = 20800.00
    expect(cents(f.rentCollected)).toBe(1830025); // 7500.25 + 10800.00 = 18300.25
    expect(cents(f.rentOutstanding)).toBe(249975); // 20800.00 - 18300.25
    expect(cents(f.totalExpenses)).toBe(464749); // 3357.50 + 2149.99 x 0.6 (1289.994 -> 1289.99)
    expect(cents(f.netOperatingPosition)).toBe(1365276); // 18300.25 - 4647.49
  });

  it('trust scope: full PB + PC, attributed PB x 40% + PC x 100%', async () => {
    const { result } = await overviewAs(principal, owner.marula);
    const s = result.summary!;
    expect(cents(s.rentPlanned)).toBe(2440000); // 18000 + 6400
    expect(cents(s.rentCollected)).toBe(1800000); // 18000 + 0
    expect(cents(s.totalExpenses)).toBe(248332); // 2149.99 + 333.33 = 2483.32
    expect(s.budgetPlanned).toBeNull(); // neither PB nor PC has a budget -> "not configured"
    const f = result.attribution!.figures!;
    expect(cents(f.rentCollected)).toBe(720000); // 18000 x 0.4 + 0
    expect(cents(f.totalExpenses)).toBe(119333); // 2149.99 x 0.4 (859.996 -> 860.00) + 333.33
    expect(cents(f.netOperatingPosition)).toBe(600667); // 7200.00 - 1193.33
  });

  it('whole portfolio: organisation RPC; per-property sum over the same properties matches it', async () => {
    const { result } = await overviewAs(principal, null);
    const s = result.summary!;
    expect(s.propertyCount).toBe(3);
    expect(cents(s.rentPlanned)).toBe(3440000); // 10000 + 18000 + 6400
    expect(cents(s.rentCollected)).toBe(2550025);
    expect(cents(s.totalExpenses)).toBe(584082); // 5507.49 + 333.33 = 5840.82
    expect(cents(s.netOperatingPosition)).toBe(1965943); // 25500.25 - 5840.82
    expect(s.budgetUsedPercent).toBe(116.8); // 5840.82 / 5000 * 100 = 116.8164 -> 116.8
    expect(result.summary).toEqual(
      await loadPortfolioFinancialOverview(principal as never, orgId, MONTH),
    );

    // The same three properties through the per-property path: identical figures, so summing the
    // per-property RPCs never double counts and follows the organisation RPC's own rules.
    const perProperty = await loadScopedFinancialOverview(principal as never, {
      month: MONTH,
      propertyIds: new Set([prop.PA, prop.PB, prop.PC]),
      portfolioOrgIds: [],
      attribution: null,
      scopeLabel: null,
    });
    const { budgetAlerts: _a, ...portfolioFigures } = s;
    const { budgetAlerts: _b, ...propertyFigures } = perProperty.summary!;
    expect(propertyFigures).toEqual(portfolioFigures);
  });

  it('single property: identical to loadPropertyFinancialOverview()', async () => {
    const r = await loadScopedFinancialOverview(principal as never, {
      month: MONTH,
      propertyIds: new Set([prop.PA]),
      portfolioOrgIds: [orgId],
      attribution: null,
      scopeLabel: null,
    });
    const expected = await loadPropertyFinancialOverview(principal as never, prop.PA, MONTH);
    expect(r.summary).toEqual(expected);
    expect(r.summary!.budgetUsedPercent).toBe(67.2); // 3357.50 / 5000 * 100 = 67.15 -> 67.2
  });

  it('selected-property viewer: the company scope covers only the property they can see', async () => {
    const { scope, result, ownershipRows } = await overviewAs(restricted, owner.kestrel);
    // RLS hides PB/PC and their ownership rows; the scope cannot reach them.
    expect(ownershipRows.map((r) => r.propertyId)).toEqual([prop.PA]);
    expect([...scope.propertyIds!]).toEqual([prop.PA]);
    const s = result.summary!;
    expect(s.propertyId).toBe(prop.PA);
    expect(cents(s.rentCollected)).toBe(750025);
    expect(cents(s.totalExpenses)).toBe(335750);
    expect(cents(result.attribution!.figures!.totalExpenses)).toBe(335750); // PA x 100%
  });

  it('selected-property viewer: a tampered scope with an unseen property yields nothing', async () => {
    const r = await loadScopedFinancialOverview(restricted as never, {
      month: MONTH,
      propertyIds: new Set([prop.PA, prop.PB]),
      portfolioOrgIds: [orgId],
      attribution: null,
      scopeLabel: 'Tampered',
    });
    expect(r.summary).toBeNull();
    const direct = await restricted
      .rpc('owner_financial_summary', { p_property_id: prop.PB, p_month: MONTH })
      .maybeSingle();
    expect(direct.error).not.toBeNull();
  });

  it('selected-property viewer: whole portfolio covers only their accessible property', async () => {
    const { result } = await overviewAs(restricted, null);
    const s = result.summary!;
    expect(s.propertyCount).toBe(1);
    expect(cents(s.rentPlanned)).toBe(1000000);
    expect(cents(s.totalExpenses)).toBe(335750);
  });
});
