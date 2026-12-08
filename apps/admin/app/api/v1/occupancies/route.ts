import { NextResponse, type NextRequest } from 'next/server';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError, occupancyCreateSchema, rpcErrorResponse } from '@/lib/occupancy';

/**
 * POST /api/v1/occupancies -- records that an existing tenant occupies one or more units, without
 * a lease (migration 233, record_unit_occupancy). Roles, property access and the one-claimant-per-
 * unit rule are enforced in the database. Nothing is billed, scheduled or sent: billing starts only
 * from an activated lease.
 */
export async function POST(request: NextRequest) {
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError(401, 'unauthenticated', 'Sign in required.');

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, 'invalid_json', 'Send a JSON body.');
  }
  const parsed = occupancyCreateSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(
      422,
      'validation_failed',
      parsed.error.issues[0]?.message ?? 'Check the occupancy details.',
      parsed.error.issues,
    );
  }
  const input = parsed.data;

  // 404 (not 403) for ids the caller cannot see, same convention as the unit lifecycle routes.
  const [{ data: units }, { data: tenant }] = await Promise.all([
    supabase.from('units').select('id').in('id', input.unitIds),
    supabase.from('tenants').select('id').eq('id', input.tenantId).maybeSingle(),
  ]);
  if (!tenant) return apiError(404, 'not_found', 'Tenant not found.');
  if ((units ?? []).length !== new Set(input.unitIds).size)
    return apiError(404, 'not_found', 'Unit not found.');

  const { data, error } = await supabase.rpc('record_unit_occupancy', {
    p_unit_ids: input.unitIds,
    p_tenant_id: input.tenantId,
    p_agreed_rent: input.agreedRent ?? null,
    p_rent_vat_percent: input.rentVatPercent ?? null,
    p_occupied_since: input.occupiedSince ?? null,
    p_lease_paperwork: input.leasePaperwork,
    p_declared_deposit_held: input.declaredDepositHeld ?? null,
    p_declared_balance: input.declaredBalance ?? null,
    p_declared_balance_as_of: input.declaredBalanceAsOf ?? null,
    p_notes: input.notes ?? null,
  });
  if (error)
    return rpcErrorResponse(error, 'Could not record this occupancy.', 'occupancies.create');
  return NextResponse.json({ occupancyId: data }, { status: 201 });
}
