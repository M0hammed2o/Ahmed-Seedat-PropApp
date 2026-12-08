import { NextResponse, type NextRequest } from 'next/server';
import { jsonError, parseJson, requireUser, serverError } from '@/lib/smartUtility/http';
import { accountAccess, isUuid } from '@/lib/municipal/access';
import { findingActionSchema } from '@/lib/municipal/schemas';

type RouteParams = { params: Promise<{ findingId: string }> };

/** GET — one finding with its decision history. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { findingId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  if (!isUuid(findingId)) return jsonError(404, 'not_found', 'Finding not found.');
  const { data: f } = await auth.supabase
    .from('municipal_findings')
    .select('*')
    .eq('id', findingId)
    .maybeSingle();
  if (!f) return jsonError(404, 'not_found', 'Finding not found.');
  const access = await accountAccess(auth.supabase, f.account_id, { write: false });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const { data: events } = await auth.supabase
    .from('municipal_finding_events')
    .select('event, from_status, to_status, note, details, actor_user_id, created_at')
    .eq('finding_id', findingId)
    .order('created_at');
  return NextResponse.json({ finding: f, events: events ?? [], canManage: access.canWrite });
}

/**
 * POST — decide a finding. investigate / dismiss / resolve / reopen, or allocate_tenant_credit.
 * The database functions enforce every rule (permission, required notes, finance authority,
 * amount limits, no duplicates); this route only maps their errors to HTTP.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { findingId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, findingActionSchema);
  if ('response' in parsed) return parsed.response;
  if (!isUuid(findingId)) return jsonError(404, 'not_found', 'Finding not found.');
  const { data: f } = await auth.supabase
    .from('municipal_findings')
    .select('id, account_id')
    .eq('id', findingId)
    .maybeSingle();
  if (!f) return jsonError(404, 'not_found', 'Finding not found.');
  const access = await accountAccess(auth.supabase, f.account_id, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const d = parsed.data;
  const { data, error } =
    d.action === 'allocate_tenant_credit'
      ? await auth.supabase.rpc('municipal_finding_allocate_tenant_credit', {
          p_finding_id: findingId,
          p_allocations: d.allocations.map((a) => ({ lease_id: a.leaseId, amount: a.amount })),
          p_note: d.note,
        })
      : await auth.supabase.rpc('municipal_finding_decide', {
          p_finding_id: findingId,
          p_action: d.action,
          p_note: d.note ?? null,
        });
  if (error) {
    if (error.code === '42501') return jsonError(403, 'forbidden', error.message);
    if (error.code === '23514' || error.code === '22023')
      return jsonError(409, 'not_allowed', error.message);
    if (error.code === '23505') return jsonError(409, 'already_allocated', error.message);
    return serverError(
      'finding_action_failed',
      'Could not record the decision.',
      `municipal_finding.${d.action}`,
      error,
    );
  }
  return NextResponse.json({ ok: true, result: data });
}
