import Link from 'next/link';
import { Plus } from 'lucide-react';
import type { Property } from '@propvault/types';
import { PropertiesGridClient } from '@/components/properties/PropertiesGridClient';
import { PropertiesStatusFilterBar } from '@/components/properties/PropertiesStatusFilterBar';
import type { PropertyCardData } from '@/components/properties/PropertyCard';
import { PageHeader } from '@/components/ui/PageHeader';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { fetchAllPages, fetchAllPagesResult } from '@/lib/pagedRead';
import { visibleOrgIds } from '@/lib/activeOrg';
import {
  OUTSTANDING_RENT_STATUSES,
  earliestPeriodNeeded,
  loadPaidCentsByLeasePeriod,
  scheduleOutstanding,
  type ScheduleForCollection,
} from '@/lib/rentCollection';
import { mapPropertyRow } from '@/lib/portfolio';
import { ADMIN_DEMO_MODE } from '@/lib/demoMode';
import { resolveCoverPhotoRowsByProperty, signCoverPhotoUrl } from '@/lib/propertyPhotos';

const DEMO_PROPERTIES: Property[] = [
  {
    id: 'demo-property-1',
    orgId: 'demo-org-1',
    nickname: 'Sea Point Apartment',
    fullAddress: '12 Main Road, Sea Point, Cape Town, 8005',
    addressLine1: '12 Main Road',
    addressLine2: null,
    suburb: 'Sea Point',
    city: 'Cape Town',
    province: 'Western Cape',
    postalCode: '8005',
    country: 'ZA',
    propertyType: 'apartment',
    municipalAccountNumber: null,
    notes: null,
    imagePath: null,
    status: 'active',
    estimatedValue: null,
    estimatedValueAsOf: null,
    latitude: -33.9166,
    longitude: 18.3833,
    createdAt: '2026-06-01T00:00:00Z',
    updatedAt: '2026-06-01T00:00:00Z',
  },
];

/**
 * GET /properties -- first page in the (dashboard) client-org-facing route group (TASKS.md M20).
 * Queries directly through the caller's own session-bound client, same "plain RLS-protected
 * read" pattern GET /api/v1/properties documents (RLS already scopes to the caller's org
 * memberships) -- no org_id filter applied here, which is correct for a single-org user and a
 * known, honest simplification for a multi-org user (shows properties across every org they
 * belong to, combined) until an org switcher exists.
 *
 * Rebuilt against reference/lovable-ui-reference's properties/index.tsx literal composition
 * (2026-08-04 Lovable-adoption batch, UI_INTEGRATION_PLAN.md): stat-card row (Monthly billed,
 * Occupied units, Arrears, Avg. rent/unit) above the grid, computed from the same real
 * per-property aggregates the cards themselves already use -- not a second, separate query.
 */
const DEMO_CARDS: PropertyCardData[] = [
  {
    id: 'demo-property-1',
    nickname: 'Sea Point Apartment',
    fullAddress: '12 Main Road, Sea Point, Cape Town, 8005',
    city: 'Cape Town',
    propertyType: 'apartment',
    status: 'active',
    imagePath: null,
    unitsCount: 1,
    occupiedCount: 1,
    monthlyIncome: 12500,
    outstanding: 0,
  },
];

/** `for=maintenance` arrives from the Maintenance page's "+ Add ticket": tickets are created
 *  against a property, so that button sends the user here to choose one. Public UAT 2026-09-07
 *  found it landing on a bare property list with no explanation and no way to continue -- a dead
 *  end. The banner below names the task and each card links straight into ticket creation. */
type PropertyPickIntent = 'maintenance';
type RouteParams = { searchParams: Promise<{ status?: string; for?: string }> };

export default async function PropertiesPage({ searchParams }: RouteParams) {
  const { status: statusParam, for: forParam } = await searchParams;
  const pickIntent: PropertyPickIntent | null = forParam === 'maintenance' ? 'maintenance' : null;
  const statusFilter: 'active' | 'archived' | 'all' =
    statusParam === 'archived' || statusParam === 'all' ? statusParam : 'active';

  const properties: Property[] = ADMIN_DEMO_MODE
    ? DEMO_PROPERTIES
    : await loadProperties(statusFilter);
  const cards: PropertyCardData[] = ADMIN_DEMO_MODE
    ? DEMO_CARDS
    : await loadPropertyCards(properties);

  const totals = cards.reduce(
    (acc, c) => ({
      income: acc.income + c.monthlyIncome,
      units: acc.units + c.unitsCount,
      occupied: acc.occupied + c.occupiedCount,
      outstanding: acc.outstanding + c.outstanding,
    }),
    { income: 0, units: 0, occupied: 0, outstanding: 0 },
  );

  const addAction = (
    <Link
      href="/properties/new"
      className="flex h-9 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-[13px] font-semibold text-primary-foreground shadow-glow"
    >
      <Plus className="h-4 w-4" aria-hidden="true" /> Add property
    </Link>
  );

  return (
    <>
      <PageHeader
        title={pickIntent === 'maintenance' ? 'Choose a property' : 'Properties'}
        subtitle={
          pickIntent === 'maintenance'
            ? 'Maintenance tickets are logged against a property. Pick the one this ticket is for.'
            : `${properties.length} ${properties.length === 1 ? 'asset' : 'assets'} · ${totals.units} units · ${currency(totals.income)} billed monthly`
        }
        actions={
          <div className="flex items-center gap-2">
            <PropertiesStatusFilterBar selected={statusFilter} />
            {pickIntent === 'maintenance' ? null : (
              <Link
                href="/imports/rental-schedule"
                className="flex h-9 items-center rounded-xl border border-border px-3.5 text-[13px] font-medium"
              >
                Import schedule
              </Link>
            )}
            {properties.length > 0 ? addAction : null}
          </div>
        }
      />

      {properties.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {[
            { label: 'Monthly billed', value: currency(totals.income) },
            { label: 'Occupied units', value: `${totals.occupied} / ${totals.units}` },
            { label: 'Arrears', value: currency(totals.outstanding) },
            {
              label: 'Avg. rent per unit',
              value: currency(totals.units > 0 ? Math.round(totals.income / totals.units) : 0),
            },
          ].map((s) => (
            <div key={s.label} className="panel px-5 py-4">
              <p className="text-[11px] text-muted-foreground">{s.label}</p>
              <p className="tabular mt-1 font-display text-xl font-bold text-foreground">
                {s.value}
              </p>
            </div>
          ))}
        </div>
      ) : null}

      <PropertiesGridClient
        cards={cards}
        tableData={properties}
        emptyAction={addAction}
        cardHrefTemplate={
          pickIntent === 'maintenance' ? '/properties/:id/maintenance/new' : undefined
        }
      />
    </>
  );
}

function currency(n: number): string {
  return new Intl.NumberFormat('en-ZA', {
    style: 'currency',
    currency: 'ZAR',
    maximumFractionDigits: 0,
  }).format(n);
}

async function loadProperties(statusFilter: 'active' | 'archived' | 'all'): Promise<Property[]> {
  const supabase = await getServerSupabaseClient();
  // Explicit org scope (lib/activeOrg.ts): same rows as RLS alone, without scanning every organisation.
  const orgs = await visibleOrgIds();
  let query = supabase
    .from('properties')
    .select('*')
    .in('org_id', orgs)
    .order('created_at', { ascending: false });
  if (statusFilter !== 'all') query = query.eq('status', statusFilter);
  const { data, error } = await query;
  if (error) throw new Error(`Failed to load properties: ${error.message}`);
  return (data ?? []).map(mapPropertyRow);
}

// Real per-property aggregates for the card grid (UI_INTEGRATION_PLAN.md) -- units/occupancy from
// `units`, monthly income from active leases' real rent_amount (not the unit's market_rent
// estimate), outstanding from rent_schedules rows not yet paid. Three flat queries + client-side
// grouping, matching this codebase's existing join style (e.g. leases/page.tsx), rather than a
// deep nested PostgREST embed.
// Property cover-photo audit (WORKLOG.md this date), root cause: this function used to pass
// `property.imagePath` straight through -- properties.image_path has no writer anywhere in the
// app (see properties/[id]/page.tsx's own comment) and stays permanently null, so every card fell
// through to the generic placeholder unconditionally, even for a property with a real uploaded
// cover photo. Now resolves the SAME authoritative property_photos-backed cover (one query,
// shared with the detail page's hero) and signs its card (~850px) derivative -- never the
// original at this display size, and never a second, independent cover-photo authority.
async function loadPropertyCards(properties: Property[]): Promise<PropertyCardData[]> {
  if (properties.length === 0) return [];
  const supabase = await getServerSupabaseClient();
  const propertyIds = properties.map((p) => p.id);
  // Explicit org scope (lib/activeOrg.ts): same rows as RLS alone, without scanning every organisation.
  const orgs = await visibleOrgIds();

  const [unitsResult, leasesResult, coverRowsByProperty] = await Promise.all([
    supabase.from('units').select('id, property_id, status').in('property_id', propertyIds),
    fetchAllPagesResult<{ id: string; unit_id: string; rent_amount: number; status: string }>(
      'leases',
      (from, to) =>
        supabase
          .from('leases')
          .select('id, unit_id, rent_amount, status')
          .in('org_id', orgs)
          .order('id')
          .range(from, to),
    ),
    resolveCoverPhotoRowsByProperty(supabase, propertyIds),
  ]);
  if (unitsResult.error) throw new Error(`Failed to load units: ${unitsResult.error.message}`);
  if (leasesResult.error) throw new Error(`Failed to load leases: ${leasesResult.error.message}`);

  const units = unitsResult.data ?? [];
  const unitPropertyById = new Map(units.map((u) => [u.id, u.property_id]));
  const activeLeases = (leasesResult.data ?? []).filter((l) => l.status === 'active');
  const activeLeaseIds = activeLeases.map((l) => l.id);

  // Only unpaid schedules matter here. Read by status and paged (lib/pagedRead.ts) rather than
  // `lease_id=in.(<every active lease>)`, which both hit PostgREST's 1000-row cap and grows the URL.
  const activeLeaseIdSet = new Set(activeLeaseIds);
  const rentSchedules =
    activeLeaseIds.length > 0
      ? (
          await fetchAllPages<ScheduleForCollection>('rent schedule', (from, to) =>
            supabase
              .from('rent_schedules')
              .select('id, lease_id, due_date, amount, status')
              .in('org_id', orgs)
              .in('status', [...OUTSTANDING_RENT_STATUSES])
              .order('id', { ascending: true })
              .range(from, to),
          )
        ).filter((r) => activeLeaseIdSet.has(r.lease_id))
      : [];
  // Outstanding = unpaid balance, so a part-paid schedule no longer counts at its full amount.
  const paidByLeasePeriod =
    rentSchedules.length > 0
      ? await loadPaidCentsByLeasePeriod(supabase, {
          fromPeriod: earliestPeriodNeeded(rentSchedules, '9999-12-31'),
          orgIds: orgs,
        })
      : new Map<string, number>();

  const leaseByUnit = new Map(activeLeases.map((l) => [l.unit_id, l]));

  const outstandingByProperty = new Map<string, number>();
  const leasePropertyById = new Map(
    activeLeases.map((l) => [l.id, unitPropertyById.get(l.unit_id)]),
  );
  for (const r of rentSchedules) {
    const propId = leasePropertyById.get(r.lease_id);
    if (!propId) continue;
    outstandingByProperty.set(
      propId,
      (outstandingByProperty.get(propId) ?? 0) + scheduleOutstanding(r, paidByLeasePeriod),
    );
  }

  const coverUrlEntries = await Promise.all(
    [...coverRowsByProperty.entries()].map(
      async ([propertyId, row]) =>
        [propertyId, await signCoverPhotoUrl(supabase, row, 'card')] as const,
    ),
  );
  const coverUrlByProperty = new Map(coverUrlEntries);

  return properties.map((property) => {
    const propertyUnits = units.filter((u) => u.property_id === property.id);
    const occupiedCount = propertyUnits.filter((u) => u.status === 'occupied').length;
    const monthlyIncome = propertyUnits.reduce(
      (sum, u) => sum + Number(leaseByUnit.get(u.id)?.rent_amount ?? 0),
      0,
    );
    return {
      id: property.id,
      nickname: property.nickname,
      fullAddress: property.fullAddress,
      city: property.city,
      propertyType: property.propertyType,
      status: property.status,
      imagePath: coverUrlByProperty.get(property.id) ?? null,
      unitsCount: propertyUnits.length,
      occupiedCount,
      monthlyIncome,
      outstanding: outstandingByProperty.get(property.id) ?? 0,
    };
  });
}
