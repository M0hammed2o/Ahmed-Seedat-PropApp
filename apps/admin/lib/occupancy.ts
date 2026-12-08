import 'server-only';

import { NextResponse } from 'next/server';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { safeErrorMessage } from '@/lib/safeError';

// Occupancy without a lease (migration 233). An occupancy records that a tenant occupies one or
// more units, with the agreed rent and whether lease paperwork is still pending. It never bills:
// rent schedules, invoices and reminders start only from an activated lease.

export const OCCUPANCY_STATUSES = [
  'pending_verification',
  'occupied',
  'ended',
  'superseded_by_lease',
] as const;
export type OccupancyStatus = (typeof OCCUPANCY_STATUSES)[number];
export const OCCUPANCY_PAPERWORK = ['pending', 'on_file', 'not_applicable'] as const;
export type OccupancyPaperwork = (typeof OCCUPANCY_PAPERWORK)[number];

export const OCCUPANCY_STATUS_LABEL: Record<OccupancyStatus, string> = {
  pending_verification: 'Awaiting verification',
  occupied: 'Occupied',
  ended: 'Ended',
  superseded_by_lease: 'Replaced by lease',
};
export const OCCUPANCY_PAPERWORK_LABEL: Record<OccupancyPaperwork, string> = {
  pending: 'Lease documentation pending',
  on_file: 'Lease documentation on file',
  not_applicable: 'No written lease',
};

const twoDecimals = (v: number) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
const money = z.coerce
  .number()
  .finite()
  .min(0)
  .max(99_999_999.99)
  .refine(twoDecimals, 'Use at most two decimals (cents).');
const signedMoney = z.coerce
  .number()
  .finite()
  .min(-99_999_999.99)
  .max(99_999_999.99)
  .refine(twoDecimals, 'Use at most two decimals (cents).');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const occupancyCreateSchema = z
  .object({
    unitIds: z.array(z.string().uuid()).min(1, 'Choose at least one unit').max(50),
    tenantId: z.string().uuid(),
    agreedRent: money.nullish(),
    // null/undefined = VAT treatment not specified (never inferred).
    rentVatPercent: z.coerce.number().min(0).max(100).nullish(),
    occupiedSince: isoDate.nullish(),
    leasePaperwork: z.enum(OCCUPANCY_PAPERWORK).default('pending'),
    declaredDepositHeld: money.nullish(),
    declaredBalance: signedMoney.nullish(),
    declaredBalanceAsOf: isoDate.nullish(),
    notes: z.string().max(2000).nullish(),
  })
  .refine((v) => (v.declaredBalance == null) === (v.declaredBalanceAsOf == null), {
    message: 'A declared balance needs an as-of date (and an as-of date needs a balance).',
    path: ['declaredBalanceAsOf'],
  });
export type OccupancyCreateInput = z.infer<typeof occupancyCreateSchema>;

/** POST /api/v1/occupancies/:id/rental-agreement (TD-99, migration 238). No date is defaulted: the
 *  billing start must be a real date the authorising user confirms. */
export const rentalAgreementCreateSchema = z
  .object({
    billingStartsOn: isoDate,
    recurringRentFrom: isoDate.nullish(),
    rentVatPercent: z.number().min(0).max(100).nullish(),
  })
  .strict();

/** PATCH /api/v1/leases/:id/rent-invoicing -- from: null switches recurring rent off. */
export const rentInvoicingSchema = z
  .object({
    from: isoDate.nullable(),
    rentVatPercent: z.number().min(0).max(100).nullish(),
  })
  .strict();

/** POST /api/v1/leases/:id/paperwork */
export const agreementPaperworkSchema = z
  .object({
    leaseDocumentId: z.string().uuid().nullish(),
    note: z.string().trim().max(500).nullish(),
  })
  .strict()
  .refine((v) => Boolean(v.leaseDocumentId) || Boolean(v.note), {
    message: 'Attach the signed document or say where the signed copy is kept.',
    path: ['note'],
  });

export const occupancyUpdateSchema = z
  .object({
    agreedRent: money.nullable(),
    rentVatPercent: z.coerce.number().min(0).max(100).nullable(),
    occupiedSince: isoDate.nullable(),
    leasePaperwork: z.enum(OCCUPANCY_PAPERWORK),
    declaredDepositHeld: money.nullable(),
    declaredBalance: signedMoney.nullable(),
    declaredBalanceAsOf: isoDate.nullable(),
    notes: z.string().max(2000).nullable(),
  })
  .partial()
  .strict();

const UPDATE_COLUMN: Record<string, string> = {
  agreedRent: 'agreed_rent',
  rentVatPercent: 'rent_vat_percent',
  occupiedSince: 'occupied_since',
  leasePaperwork: 'lease_paperwork',
  declaredDepositHeld: 'declared_deposit_held',
  declaredBalance: 'declared_balance',
  declaredBalanceAsOf: 'declared_balance_as_of',
  notes: 'notes',
};

export function toOccupancyChanges(
  input: z.infer<typeof occupancyUpdateSchema>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) out[UPDATE_COLUMN[k]!] = v;
  return out;
}

export function apiError(status: number, code: string, message: string, details?: unknown) {
  return NextResponse.json(
    { error: { code, message, ...(details ? { details } : {}) } },
    { status },
  );
}

/** Maps a Postgres error from an occupancy/import RPC to an HTTP response without leaking raw
 *  database text (deny-by-default via safeErrorMessage). */
export function rpcErrorResponse(
  error: { message: string; code?: string },
  fallback: string,
  context: string,
) {
  if (error.code === '23514') {
    // A database CHECK rejected a value (for example a negative rent in an imported row).
    console.error(`[rpcError] ${context}:`, error.message);
    return apiError(
      422,
      'value_rejected',
      `${fallback} A value breaks a rule (for example a negative rent); check the issues listed, correct the source or skip that part.`,
    );
  }
  const message = safeErrorMessage(error, fallback, context);
  const status =
    error.code === '42501'
      ? 403
      : error.code === 'P0002'
        ? 404
        : error.code === '23505'
          ? 409
          : error.code === '22023'
            ? 422
            : 400;
  return apiError(status, 'occupancy_request_failed', message);
}

export interface OccupancyView {
  id: string;
  propertyId: string;
  tenantId: string;
  tenantName: string;
  status: OccupancyStatus;
  leasePaperwork: OccupancyPaperwork;
  agreedRent: number | null;
  rentVatPercent: number | null;
  occupiedSince: string | null;
  declaredDepositHeld: number | null;
  declaredBalance: number | null;
  declaredBalanceAsOf: string | null;
  notes: string | null;
  source: string;
  sourceReference: string | null;
  units: Array<{ id: string; label: string; isPrimary: boolean; released: boolean }>;
  createdAt: string;
}

type OccupancyRow = {
  id: string;
  property_id: string;
  tenant_id: string;
  status: OccupancyStatus;
  lease_paperwork: OccupancyPaperwork;
  agreed_rent: number | string | null;
  rent_vat_percent: number | string | null;
  occupied_since: string | null;
  declared_deposit_held: number | string | null;
  declared_balance: number | string | null;
  declared_balance_as_of: string | null;
  notes: string | null;
  source: string;
  source_reference: string | null;
  created_at: string;
  tenants: { full_name: string } | null;
  unit_occupancy_units: Array<{
    unit_id: string;
    is_primary: boolean;
    released_at: string | null;
    units: { unit_label: string } | null;
  }>;
};

const num = (v: number | string | null) => (v === null || v === undefined ? null : Number(v));

const OCCUPANCY_SELECT =
  'id, property_id, tenant_id, status, lease_paperwork, agreed_rent, rent_vat_percent, occupied_since, declared_deposit_held, declared_balance, declared_balance_as_of, notes, source, source_reference, created_at, tenants(full_name), unit_occupancy_units(unit_id, is_primary, released_at, units(unit_label))';

function mapOccupancy(r: OccupancyRow): OccupancyView {
  return {
    id: r.id,
    propertyId: r.property_id,
    tenantId: r.tenant_id,
    tenantName: r.tenants?.full_name ?? 'Unknown tenant',
    status: r.status,
    leasePaperwork: r.lease_paperwork,
    agreedRent: num(r.agreed_rent),
    rentVatPercent: num(r.rent_vat_percent),
    occupiedSince: r.occupied_since,
    declaredDepositHeld: num(r.declared_deposit_held),
    declaredBalance: num(r.declared_balance),
    declaredBalanceAsOf: r.declared_balance_as_of,
    notes: r.notes,
    source: r.source,
    sourceReference: r.source_reference,
    units: (r.unit_occupancy_units ?? [])
      .map((u) => ({
        id: u.unit_id,
        label: u.units?.unit_label ?? '?',
        isPrimary: u.is_primary,
        released: u.released_at !== null,
      }))
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.label.localeCompare(b.label)),
    createdAt: r.created_at,
  };
}

/** Current occupancies (awaiting verification or occupied) of one property, RLS-scoped. */
export async function loadCurrentOccupancies(
  supabase: SupabaseClient,
  filter: { propertyId?: string; tenantId?: string; orgIds?: string[] },
) {
  let q = supabase
    .from('unit_occupancies')
    .select(OCCUPANCY_SELECT)
    .in('status', ['pending_verification', 'occupied'])
    .order('created_at', { ascending: true });
  if (filter.propertyId) q = q.eq('property_id', filter.propertyId);
  if (filter.tenantId) q = q.eq('tenant_id', filter.tenantId);
  if (filter.orgIds) q = q.in('org_id', filter.orgIds);
  const { data, error } = await q;
  if (error) throw new Error(`occupancies: ${error.message}`);
  return ((data ?? []) as unknown as OccupancyRow[]).map(mapOccupancy);
}

/** Map of unit id -> its current occupancy, for unit lists. */
export function occupancyByUnit(occupancies: OccupancyView[]): Map<string, OccupancyView> {
  const out = new Map<string, OccupancyView>();
  for (const o of occupancies) for (const u of o.units) if (!u.released) out.set(u.id, o);
  return out;
}
