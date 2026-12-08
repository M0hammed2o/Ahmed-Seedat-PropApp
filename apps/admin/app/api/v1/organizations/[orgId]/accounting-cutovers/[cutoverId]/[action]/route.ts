import { NextResponse, type NextRequest } from 'next/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';
import {
  cutoverActionSchema,
  prefillCutoverLinesFromImport,
  type CutoverLineInput,
  type ImportRowForPrefill,
} from '@/lib/accountingCutover';
import { requireCutoverAccess } from '@/lib/accountingCutoverHttp';
import { UUID_RE } from '@/lib/rentalScheduleImport/http';

type RouteParams = { params: Promise<{ orgId: string; cutoverId: string; action: string }> };

const RPC: Record<string, string> = {
  approve: 'approve_accounting_cutover',
  reopen: 'reopen_accounting_cutover',
  cancel: 'cancel_accounting_cutover',
  post: 'post_accounting_cutover',
  reverse: 'reverse_accounting_cutover',
};

/**
 * POST .../accounting-cutovers/:cutoverId/:action (TD-100, migration 239)
 *   approve  {note?}   four-eyes unless the approver is the principal; blocked by any blocking finding
 *   reopen             approved -> draft
 *   cancel             draft/approved -> cancelled
 *   post               posts an approved, unchanged cutover (opening invoices + journals)
 *   reverse  {reason}  voids its opening invoices and reverses its journals
 *   prefill            adds lines from the cutover's committed rental-schedule import, all EXCLUDED
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { orgId, cutoverId, action } = await params;
  const ctx = await requireCutoverAccess(orgId);
  if ('response' in ctx) return ctx.response;
  if (!UUID_RE.test(cutoverId)) return apiError(404, 'not_found', 'Cutover not found.');
  if (action !== 'prefill' && !RPC[action]) return apiError(404, 'not_found', 'Unknown action.');
  let body: unknown = {};
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : {};
  } catch {
    return apiError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
  const parsed = cutoverActionSchema.safeParse(body);
  if (!parsed.success)
    return apiError(
      400,
      'validation_failed',
      'Check the highlighted fields.',
      parsed.error.flatten().fieldErrors,
    );
  const { data: cutover } = await ctx.supabase
    .from('accounting_cutovers')
    .select('id, import_id, status')
    .eq('id', cutoverId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!cutover) return apiError(404, 'not_found', 'Cutover not found.');

  if (action === 'prefill')
    return prefill(ctx.supabase, orgId, cutoverId, cutover.import_id as string | null);

  const args: Record<string, unknown> = { p_cutover_id: cutoverId };
  if (action === 'approve') args.p_note = parsed.data.note ?? null;
  if (action === 'reverse') {
    if (!parsed.data.reason)
      return apiError(400, 'validation_failed', 'Give a reason for the reversal.');
    args.p_reason = parsed.data.reason;
  }
  const { data, error } = await ctx.supabase.rpc(RPC[action]!, args);
  if (error)
    return rpcErrorResponse(
      error,
      'Could not complete this step.',
      `accounting-cutovers.${action}`,
    );
  return NextResponse.json({ result: data ?? null });
}

type Supabase =
  Awaited<ReturnType<typeof requireCutoverAccess>> extends infer T
    ? T extends { supabase: infer S }
      ? S
      : never
    : never;

async function prefill(
  supabase: Supabase,
  orgId: string,
  cutoverId: string,
  importId: string | null,
) {
  if (!importId)
    return apiError(
      422,
      'invalid_field',
      'Link the cutover to a committed rental-schedule import first.',
    );
  const { data: imp } = await supabase
    .from('rental_schedule_imports')
    .select('id, status')
    .eq('id', importId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!imp || imp.status !== 'committed')
    return apiError(
      422,
      'import_not_committed',
      'Only a committed import can prefill opening balances.',
    );
  const { data: rows, error: rowsError } = await supabase
    .from('rental_schedule_import_rows')
    .select('source_key, source_row, record_class, tenant_id, tenant_name, property_id, amounts')
    .eq('import_id', importId)
    .order('source_row');
  if (rowsError) return apiError(500, 'import_rows_failed', 'Could not read the import.');
  const tenantIds = [
    ...new Set((rows ?? []).map((r) => r.tenant_id as string | null).filter(Boolean)),
  ] as string[];
  const leaseByTenant = new Map<string, string>();
  if (tenantIds.length) {
    const { data: links } = await supabase
      .from('lease_tenants')
      .select('tenant_id, lease_id, leases!inner(status, rent_amount)')
      .in('tenant_id', tenantIds)
      .eq('leases.status', 'active');
    // Prefer the agreement row that carries the rent when a tenant has several unit rows.
    const ranked = (
      (links ?? []) as unknown as Array<{
        tenant_id: string;
        lease_id: string;
        leases: { rent_amount: number } | null;
      }>
    ).sort((a, b) => Number(b.leases?.rent_amount ?? 0) - Number(a.leases?.rent_amount ?? 0));
    for (const l of ranked)
      if (!leaseByTenant.has(l.tenant_id)) leaseByTenant.set(l.tenant_id, l.lease_id);
  }
  const input: ImportRowForPrefill[] = (rows ?? []).map((r) => ({
    sourceKey: r.source_key as string,
    sourceRow: r.source_row as number,
    recordClass: r.record_class as string,
    tenantId: (r.tenant_id as string | null) ?? null,
    tenantName: (r.tenant_name as string | null) ?? null,
    propertyId: (r.property_id as string | null) ?? null,
    amounts: (r.amounts ?? {}) as ImportRowForPrefill['amounts'],
  }));
  const { lines, skipped } = prefillCutoverLinesFromImport(input, leaseByTenant);
  const { data: existing } = await supabase
    .from('accounting_cutover_lines')
    .select('*')
    .eq('cutover_id', cutoverId)
    .order('line_no');
  const kept: CutoverLineInput[] = (existing ?? []).map((l) => ({
    kind: l.kind,
    category: l.category,
    tenantId: l.tenant_id,
    leaseId: l.lease_id,
    propertyId: l.property_id,
    amount: Number(l.amount),
    description: l.description,
    sourceReference: l.source_reference,
    evidenceDate: l.evidence_date,
    status: l.status,
    exclusionReason: l.exclusion_reason,
  }));
  const { error } = await supabase.rpc('set_accounting_cutover_lines', {
    p_cutover_id: cutoverId,
    p_lines: [...kept, ...lines],
  });
  if (error)
    return rpcErrorResponse(
      error,
      'Could not add the imported lines.',
      'accounting-cutovers.prefill',
    );
  return NextResponse.json({ added: lines.length, skipped });
}
