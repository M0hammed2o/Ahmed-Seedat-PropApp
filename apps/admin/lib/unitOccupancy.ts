import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

// Proplyst Mobile Design System redesign pass: real per-property unit/occupancy counts for the
// Properties grid card ("n units / % let" stat) and property detail summary. Plain counts of
// existing rows, never a financial calculation.
//
// Migration 233 (occupancy without a lease): "occupied" now comes from units.status, which the
// database derives from an ACTIVE lease OR a CONFIRMED occupancy (refresh_unit_occupancy_status).
// Before 233 this helper counted active leases directly; that would now disagree with the web
// dashboard, reports and assistant for tenants recorded without a lease. One query instead of two.

export interface UnitOccupancy {
  unitCount: number;
  occupiedUnitCount: number;
}

/**
 * Batch unit + occupied-unit counts for a set of properties in one query (never N+1).
 * `supabase` must be the caller's own session-bound client (RLS-scoped).
 */
export async function loadUnitOccupancyByProperty(
  supabase: SupabaseClient,
  propertyIds: string[],
): Promise<Map<string, UnitOccupancy>> {
  const result = new Map<string, UnitOccupancy>();
  if (propertyIds.length === 0) return result;

  const { data: units } = await supabase
    .from('units')
    .select('id, property_id, status')
    .in('property_id', propertyIds);
  const unitRows = (units ?? []) as { id: string; property_id: string; status: string }[];
  if (unitRows.length === 0) return result;

  for (const propertyId of propertyIds) {
    result.set(propertyId, { unitCount: 0, occupiedUnitCount: 0 });
  }
  for (const unit of unitRows) {
    const entry = result.get(unit.property_id);
    if (!entry) continue;
    entry.unitCount += 1;
    if (unit.status === 'occupied') entry.occupiedUnitCount += 1;
  }
  return result;
}
