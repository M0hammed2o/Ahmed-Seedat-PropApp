import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

// Group -> ownership entity -> property -> unit overview (property groups, migration 233 era).
//
// One organisation is the property group. Ownership entities are the existing `owners` records
// (individual / company / trust) linked to properties through `property_owners` percentages.
// Rules this module guarantees:
//   * Group totals count every property ONCE at its full value, however many owners it has.
//   * An entity view shows the full value of each property it holds AND the ownership-attributed
//     share (full x percentage). Percentages never grant access; RLS decides what is visible.
//   * "Expected monthly rent" is current operational data only: active leases plus CONFIRMED
//     occupancies. Imported historical schedule figures are reported separately, never mixed in.
// All money is summed in integer cents.

export interface StructureInput {
  properties: Array<{ id: string; nickname: string }>;
  units: Array<{ id: string; property_id: string; unit_label: string; status: string }>;
  activeLeases: Array<{
    unit_id: string;
    rent_amount: number | string | null;
    deposit_amount: number | string | null;
  }>;
  occupancies: Array<{
    property_id: string;
    status: string;
    lease_paperwork: string;
    agreed_rent: number | string | null;
    declared_deposit_held: number | string | null;
    unit_ids: string[];
  }>;
  owners: Array<{ id: string; name: string; owner_type: string }>;
  propertyOwners: Array<{ property_id: string; owner_id: string; ownership_pct: number | string }>;
}

export interface PropertyFigures {
  propertyId: string;
  nickname: string;
  units: number;
  occupied: number;
  vacant: number;
  maintenance: number;
  awaitingVerification: number;
  pendingLeasePaperwork: number;
  expectedMonthlyRentCents: number;
  depositsRecordedCents: number;
  owners: Array<{ ownerId: string; name: string; pct: number }>;
  ownershipTotalPct: number;
}

export interface EntityFigures {
  ownerId: string;
  name: string;
  ownerType: string;
  properties: Array<{ propertyId: string; nickname: string; pct: number }>;
  full: Totals;
  attributed: { expectedMonthlyRentCents: number; depositsRecordedCents: number };
}

export interface Totals {
  properties: number;
  units: number;
  occupied: number;
  vacant: number;
  maintenance: number;
  awaitingVerification: number;
  pendingLeasePaperwork: number;
  occupancyRatePct: number | null;
  expectedMonthlyRentCents: number;
  depositsRecordedCents: number;
}

export interface PortfolioStructure {
  group: Totals & {
    sharedProperties: number;
    propertiesWithoutOwner: number;
    propertiesNotFullyAllocated: number;
  };
  properties: PropertyFigures[];
  entities: EntityFigures[];
}

const cents = (v: number | string | null | undefined) =>
  v === null || v === undefined || v === '' ? 0 : Math.round(Number(v) * 100);

function totalsOf(rows: PropertyFigures[]): Totals {
  const t = rows.reduce(
    (a, p) => ({
      properties: a.properties + 1,
      units: a.units + p.units,
      occupied: a.occupied + p.occupied,
      vacant: a.vacant + p.vacant,
      maintenance: a.maintenance + p.maintenance,
      awaitingVerification: a.awaitingVerification + p.awaitingVerification,
      pendingLeasePaperwork: a.pendingLeasePaperwork + p.pendingLeasePaperwork,
      expectedMonthlyRentCents: a.expectedMonthlyRentCents + p.expectedMonthlyRentCents,
      depositsRecordedCents: a.depositsRecordedCents + p.depositsRecordedCents,
    }),
    {
      properties: 0,
      units: 0,
      occupied: 0,
      vacant: 0,
      maintenance: 0,
      awaitingVerification: 0,
      pendingLeasePaperwork: 0,
      expectedMonthlyRentCents: 0,
      depositsRecordedCents: 0,
    },
  );
  return {
    ...t,
    occupancyRatePct: t.units === 0 ? null : Math.round((t.occupied / t.units) * 1000) / 10,
  };
}

export function buildPortfolioStructure(input: StructureInput): PortfolioStructure {
  const ownerById = new Map(input.owners.map((o) => [o.id, o]));
  const liveUnits = input.units.filter((u) => u.status !== 'archived');
  const leaseByUnit = new Map<string, StructureInput['activeLeases'][number]>();
  for (const l of input.activeLeases)
    if (!leaseByUnit.has(l.unit_id)) leaseByUnit.set(l.unit_id, l);

  const properties: PropertyFigures[] = input.properties.map((p) => {
    const units = liveUnits.filter((u) => u.property_id === p.id);
    const unitIds = new Set(units.map((u) => u.id));
    const occs = input.occupancies.filter((o) => o.property_id === p.id);
    const confirmed = occs.filter((o) => o.status === 'occupied');
    const pending = occs.filter((o) => o.status === 'pending_verification');
    const pendingUnits = new Set(
      pending.flatMap((o) => o.unit_ids).filter((id) => unitIds.has(id)),
    );
    let rent = 0;
    let deposits = 0;
    for (const u of units) {
      const l = leaseByUnit.get(u.id);
      if (l) {
        rent += cents(l.rent_amount);
        deposits += cents(l.deposit_amount);
      }
    }
    for (const o of confirmed) {
      // One rent per occupancy, however many units it covers (never split or repeated).
      rent += cents(o.agreed_rent);
      deposits += cents(o.declared_deposit_held);
    }
    const owners = input.propertyOwners
      .filter((po) => po.property_id === p.id)
      .map((po) => ({
        ownerId: po.owner_id,
        name: ownerById.get(po.owner_id)?.name ?? 'Owner',
        pct: Number(po.ownership_pct),
      }));
    return {
      propertyId: p.id,
      nickname: p.nickname,
      units: units.length,
      occupied: units.filter((u) => u.status === 'occupied').length,
      vacant: units.filter((u) => u.status === 'vacant' && !pendingUnits.has(u.id)).length,
      maintenance: units.filter((u) => u.status === 'maintenance').length,
      awaitingVerification: pendingUnits.size,
      pendingLeasePaperwork: confirmed.filter((o) => o.lease_paperwork === 'pending').length,
      expectedMonthlyRentCents: rent,
      depositsRecordedCents: deposits,
      owners,
      ownershipTotalPct: Math.round(owners.reduce((a, o) => a + o.pct, 0) * 100) / 100,
    };
  });

  const entities: EntityFigures[] = input.owners
    .map((o) => {
      const held = properties
        .map((p) => ({ p, share: p.owners.find((x) => x.ownerId === o.id) }))
        .filter(
          (x): x is { p: PropertyFigures; share: PropertyFigures['owners'][number] } => !!x.share,
        );
      return {
        ownerId: o.id,
        name: o.name,
        ownerType: o.owner_type,
        properties: held.map(({ p, share }) => ({
          propertyId: p.propertyId,
          nickname: p.nickname,
          pct: share.pct,
        })),
        full: totalsOf(held.map((x) => x.p)),
        attributed: {
          expectedMonthlyRentCents: held.reduce(
            (a, { p, share }) => a + Math.round((p.expectedMonthlyRentCents * share.pct) / 100),
            0,
          ),
          depositsRecordedCents: held.reduce(
            (a, { p, share }) => a + Math.round((p.depositsRecordedCents * share.pct) / 100),
            0,
          ),
        },
      };
    })
    .filter((e) => e.properties.length > 0);

  return {
    group: {
      ...totalsOf(properties),
      sharedProperties: properties.filter((p) => p.owners.length > 1).length,
      propertiesWithoutOwner: properties.filter((p) => p.owners.length === 0).length,
      propertiesNotFullyAllocated: properties.filter(
        (p) => p.owners.length > 0 && p.ownershipTotalPct < 100,
      ).length,
    },
    properties,
    entities,
  };
}

/** Loads everything the overview needs with the caller's own session client (RLS-scoped). */
export async function loadPortfolioStructure(
  supabase: SupabaseClient,
  orgId: string,
): Promise<PortfolioStructure> {
  const [props, units, leases, occs, owners, propertyOwners] = await Promise.all([
    supabase
      .from('properties')
      .select('id, nickname')
      .eq('org_id', orgId)
      .neq('status', 'archived')
      .order('nickname'),
    supabase.from('units').select('id, property_id, unit_label, status').eq('org_id', orgId),
    supabase
      .from('leases')
      .select('unit_id, rent_amount, deposit_amount')
      .eq('org_id', orgId)
      .eq('status', 'active'),
    supabase
      .from('unit_occupancies')
      .select(
        'property_id, status, lease_paperwork, agreed_rent, declared_deposit_held, unit_occupancy_units(unit_id, released_at)',
      )
      .eq('org_id', orgId)
      .in('status', ['pending_verification', 'occupied']),
    supabase.from('owners').select('id, name, owner_type').eq('org_id', orgId).order('name'),
    supabase
      .from('property_owners')
      .select('property_id, owner_id, ownership_pct, properties!inner(org_id)')
      .eq('properties.org_id', orgId),
  ]);
  for (const r of [props, units, leases, occs, owners, propertyOwners]) {
    if (r.error) throw new Error(`portfolio structure: ${r.error.message}`);
  }
  type OccRow = {
    property_id: string;
    status: string;
    lease_paperwork: string;
    agreed_rent: number | null;
    declared_deposit_held: number | null;
    unit_occupancy_units: Array<{ unit_id: string; released_at: string | null }>;
  };
  return buildPortfolioStructure({
    properties: (props.data ?? []) as StructureInput['properties'],
    units: (units.data ?? []) as StructureInput['units'],
    activeLeases: (leases.data ?? []) as StructureInput['activeLeases'],
    occupancies: ((occs.data ?? []) as unknown as OccRow[]).map((o) => ({
      property_id: o.property_id,
      status: o.status,
      lease_paperwork: o.lease_paperwork,
      agreed_rent: o.agreed_rent,
      declared_deposit_held: o.declared_deposit_held,
      unit_ids: o.unit_occupancy_units.filter((u) => u.released_at === null).map((u) => u.unit_id),
    })),
    owners: (owners.data ?? []) as StructureInput['owners'],
    propertyOwners: (propertyOwners.data ?? []) as unknown as StructureInput['propertyOwners'],
  });
}
