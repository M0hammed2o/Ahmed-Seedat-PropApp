import { NextResponse, type NextRequest } from 'next/server';
import { errorResponse, requireUser } from '@/lib/tenantMessagingRoutes';

/** GET /api/v1/assistant-actions?orgId=&status= -- the assistant/copilot action history and approval queue
 * (migration 219), read through the caller's own client (org role + property access to the tenant). */
export async function GET(request: NextRequest) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  if (status && !['proposed', 'approved', 'executed', 'rejected', 'failed'].includes(status)) {
    return NextResponse.json(
      { error: { code: 'validation_failed', message: 'Unknown status.' } },
      { status: 400 },
    );
  }
  try {
    let q = auth.supabase
      .from('assistant_actions')
      .select(
        'id, org_id, conversation_id, tenant_id, source, kind, status, payload, result, requested_by, decided_by, decided_at, executed_at, created_at, tenants(full_name)',
      )
      .order('created_at', { ascending: false })
      .limit(100);
    const orgId = url.searchParams.get('orgId');
    if (orgId) q = q.eq('org_id', orgId);
    if (status) q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return NextResponse.json({ actions: data ?? [] });
  } catch (err) {
    return errorResponse(err, 'assistantActions.list');
  }
}
