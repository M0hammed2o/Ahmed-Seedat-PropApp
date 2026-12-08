import { NextResponse, type NextRequest } from 'next/server';
import { requireOrgRole } from '@/lib/portfolio';
import { maskNumber } from '@/lib/whatsappStatus';
import { errorResponse, requireUser } from '@/lib/tenantMessagingRoutes';

type RouteParams = { params: Promise<{ orgId: string }> };

/** GET /api/v1/organizations/:orgId/whatsapp-delivery -- messages that failed or are waiting to be
 * retried, last 30 days (Conversations -> Delivery). Manager+; read through the caller's own RLS
 * client (whatsapp_messages_select_manager, migration 221). Message bodies are not returned. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { orgId } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  try {
    if (!(await requireOrgRole(auth.supabase, orgId, 'manager'))) {
      return NextResponse.json(
        { error: { code: 'forbidden', message: 'Managers only.' } },
        { status: 403 },
      );
    }
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const { data, error } = await auth.supabase
      .from('whatsapp_messages')
      .select(
        'id, to_number, template_name, message_kind, status, failure_reason, last_error, attempt_count, next_attempt_at, dead_lettered_at, created_at, related_entity_type, payload',
      )
      .eq('org_id', orgId)
      .eq('direction', 'outbound')
      .gte('created_at', since)
      .or('dead_lettered_at.not.is.null,and(status.eq.queued,attempt_count.gt.1)')
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw new Error(error.message);
    const messages = ((data ?? []) as Record<string, unknown>[]).map((m) => ({
      id: m.id,
      to: maskNumber(String(m.to_number)),
      template: m.template_name,
      kind: m.message_kind,
      status: m.dead_lettered_at ? 'dead_letter' : 'retrying',
      reason: m.failure_reason,
      error: m.last_error,
      attempts: m.attempt_count,
      nextAttemptAt: m.next_attempt_at,
      deadLetteredAt: m.dead_lettered_at,
      createdAt: m.created_at,
      relatedTo: m.related_entity_type,
      // Re-queue needs the kept variables of a template message (never the values themselves here).
      requeueable:
        Boolean(m.dead_lettered_at) &&
        m.message_kind === 'template' &&
        m.failure_reason !== 'opted_out' &&
        m.payload !== null,
    }));
    return NextResponse.json({ messages });
  } catch (err) {
    return errorResponse(err, 'whatsappDelivery.list');
  }
}
