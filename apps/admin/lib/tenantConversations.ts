import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendWhatsAppReply } from '@/lib/whatsappDispatch';
import { insertTicket, loadTenantContext } from '@/lib/tenantAssistant/tools';
import { writeAuditEvent } from '@/lib/audit';

// Staff side of tenant messaging (migration 219): the conversation inbox, staff replies, and manager approval of
// actions the assistant or copilot proposed. Reads use the signed-in user's own client, so RLS
// (org role + property access to the tenant) decides what they see. Writes go through the SECURITY DEFINER
// functions, which check permissions themselves; only the provider send and the follow-up bookkeeping use the
// service-role client, and only after the user-client call succeeded.

export const WHATSAPP_SERVICE_WINDOW_MS = 24 * 3_600_000;

export class ConversationError extends Error {
  constructor(
    readonly code:
      'not_found' | 'window_closed' | 'invalid' | 'send_failed' | 'already_decided' | 'forbidden',
    message: string,
  ) {
    super(message);
  }
}

function mapDbError(err: { code?: string; message: string }): ConversationError {
  if (err.code === 'P0002' || /not_found/.test(err.message))
    return new ConversationError('not_found', 'Not found.');
  if (/already_decided/.test(err.message))
    return new ConversationError('already_decided', 'This action was already decided.');
  if (err.code === '42501' || /forbidden/.test(err.message))
    return new ConversationError('forbidden', 'Not allowed.');
  if (err.code === '22023') return new ConversationError('invalid', 'Invalid request.');
  return new ConversationError('invalid', 'The request could not be completed.');
}

export interface ConversationSummary {
  id: string;
  orgId: string;
  tenantId: string;
  tenantName: string | null;
  state: string;
  handoverReason: string | null;
  assignedTo: string | null;
  lastInboundAt: string | null;
  lastMessageAt: string;
  windowOpen: boolean;
}

export async function listConversations(
  userClient: SupabaseClient,
  filters: { orgId?: string | null; state?: string | null; limit?: number },
): Promise<ConversationSummary[]> {
  let q = userClient
    .from('tenant_conversations')
    .select(
      'id, org_id, tenant_id, state, handover_reason, assigned_to, last_inbound_at, last_message_at, tenants(full_name)',
    )
    .order('last_message_at', { ascending: false })
    .limit(Math.min(Math.max(filters.limit ?? 50, 1), 200));
  if (filters.orgId) q = q.eq('org_id', filters.orgId);
  if (filters.state) q = q.eq('state', filters.state);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const now = Date.now();
  return (
    (data ?? []) as unknown as {
      id: string;
      org_id: string;
      tenant_id: string;
      state: string;
      handover_reason: string | null;
      assigned_to: string | null;
      last_inbound_at: string | null;
      last_message_at: string;
      tenants: { full_name: string } | null;
    }[]
  ).map((r) => ({
    id: r.id,
    orgId: r.org_id,
    tenantId: r.tenant_id,
    tenantName: r.tenants?.full_name ?? null,
    state: r.state,
    handoverReason: r.handover_reason,
    assignedTo: r.assigned_to,
    lastInboundAt: r.last_inbound_at,
    lastMessageAt: r.last_message_at,
    windowOpen:
      !!r.last_inbound_at && now - Date.parse(r.last_inbound_at) < WHATSAPP_SERVICE_WINDOW_MS,
  }));
}

export async function getConversationDetail(userClient: SupabaseClient, id: string) {
  const [conv] = await listConversationsById(userClient, id);
  if (!conv) throw new ConversationError('not_found', 'Conversation not found.');
  const [{ data: messages, error: mErr }, { data: actions, error: aErr }] = await Promise.all([
    userClient
      .from('tenant_conversation_messages')
      .select('id, direction, sender, body, intent, media, status, error, sent_by, created_at')
      .eq('conversation_id', id)
      .order('created_at', { ascending: true })
      .limit(500),
    userClient
      .from('assistant_actions')
      .select(
        'id, kind, status, payload, result, source, decided_by, decided_at, executed_at, created_at',
      )
      .eq('conversation_id', id)
      .order('created_at', { ascending: false })
      .limit(100),
  ]);
  if (mErr) throw new Error(mErr.message);
  if (aErr) throw new Error(aErr.message);
  return {
    conversation: conv,
    messages: messages ?? [],
    actions: actions ?? [],
    tenantContext: await loadTenantPanel(userClient, conv.tenantId, conv.phoneMasked),
  };
}

/** Tenant and property context beside the thread, read through the staff member's own RLS client
 * (so nothing appears that they could not open elsewhere). Facts only; no balances (those stay on
 * the tenant's ledger page). */
async function loadTenantPanel(userClient: SupabaseClient, tenantId: string, phoneMasked: string) {
  const [{ data: leases }, { data: prefs }, { count: openTickets }] = await Promise.all([
    userClient
      .from('lease_tenants')
      .select(
        'leases(id, status, start_date, end_date, rent_amount, units(unit_label, properties(nickname)))',
      )
      .eq('tenant_id', tenantId)
      .limit(10),
    userClient
      .from('tenant_communication_preferences')
      .select('whatsapp_consent, preferred_language, reminders_enabled, assistant_enabled')
      .eq('tenant_id', tenantId)
      .maybeSingle(),
    userClient
      .from('maintenance_tickets')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', tenantId)
      .neq('status', 'completed'),
  ]);
  type LeaseRow = {
    leases: {
      id: string;
      status: string;
      start_date: string | null;
      end_date: string | null;
      rent_amount: number | null;
      units: { unit_label: string | null; properties: { nickname: string | null } | null } | null;
    } | null;
  };
  const rows = ((leases ?? []) as unknown as LeaseRow[]).map((r) => r.leases).filter(Boolean);
  const active = rows.find((l) => l!.status === 'active') ?? rows[0] ?? null;
  const p = prefs as Record<string, unknown> | null;
  return {
    phone: phoneMasked,
    property: active?.units?.properties?.nickname ?? null,
    unit: active?.units?.unit_label ?? null,
    leaseStatus: active?.status ?? null,
    leaseEnds: active?.end_date ?? null,
    rentAmount: active?.rent_amount ?? null,
    openTickets: openTickets ?? 0,
    consent: (p?.whatsapp_consent as string | undefined) ?? 'unknown',
    language: (p?.preferred_language as string | undefined) ?? 'en',
    remindersEnabled: (p?.reminders_enabled as boolean | undefined) ?? true,
    assistantEnabled: (p?.assistant_enabled as boolean | undefined) ?? true,
  };
}

async function listConversationsById(userClient: SupabaseClient, id: string) {
  const { data, error } = await userClient
    .from('tenant_conversations')
    .select(
      'id, org_id, tenant_id, state, handover_reason, assigned_to, last_inbound_at, last_message_at, phone_e164, tenants(full_name)',
    )
    .eq('id', id)
    .limit(1);
  if (error) throw new Error(error.message);
  const now = Date.now();
  return (
    (data ?? []) as unknown as {
      id: string;
      org_id: string;
      tenant_id: string;
      state: string;
      handover_reason: string | null;
      assigned_to: string | null;
      last_inbound_at: string | null;
      last_message_at: string;
      phone_e164: string;
      tenants: { full_name: string } | null;
    }[]
  ).map((r) => ({
    id: r.id,
    orgId: r.org_id,
    tenantId: r.tenant_id,
    tenantName: r.tenants?.full_name ?? null,
    state: r.state,
    handoverReason: r.handover_reason,
    assignedTo: r.assigned_to,
    lastInboundAt: r.last_inbound_at,
    lastMessageAt: r.last_message_at,
    phoneMasked: r.phone_e164.length > 4 ? `••• ${r.phone_e164.slice(-4)}` : '•••',
    windowOpen:
      !!r.last_inbound_at && now - Date.parse(r.last_inbound_at) < WHATSAPP_SERVICE_WINDOW_MS,
  }));
}

export async function setConversationState(userClient: SupabaseClient, id: string, state: string) {
  const { data, error } = await userClient.rpc('tenant_conversation_set_state', {
    p_conversation_id: id,
    p_state: state,
  });
  if (error) throw mapDbError(error);
  return data as { id: string; state: string };
}

/**
 * A staff member's free-text reply. The permission check and the record happen first, through the user's own session
 * (tenant_conversation_record_staff_reply). Free text is only allowed inside Meta's 24-hour window since the tenant's
 * last message; outside it the recorded reply is marked failed with window_closed and nothing is sent.
 */
export async function staffReply(
  userClient: SupabaseClient,
  svc: SupabaseClient,
  input: { conversationId: string; body: string; userId: string },
): Promise<{ messageId: string; sent: boolean }> {
  const { data: messageId, error } = await userClient.rpc(
    'tenant_conversation_record_staff_reply',
    {
      p_conversation_id: input.conversationId,
      p_body: input.body,
    },
  );
  if (error) throw mapDbError(error);

  const { data: conv, error: convError } = await svc
    .from('tenant_conversations')
    .select('id, org_id, phone_e164, last_inbound_at')
    .eq('id', input.conversationId)
    .single();
  if (convError) throw new Error(convError.message);

  const windowOpen =
    !!conv.last_inbound_at &&
    Date.now() - Date.parse(conv.last_inbound_at as string) < WHATSAPP_SERVICE_WINDOW_MS;
  if (!windowOpen) {
    await svc
      .from('tenant_conversation_messages')
      .update({ status: 'failed', error: 'window_closed' })
      .eq('id', messageId as string);
    throw new ConversationError(
      'window_closed',
      'The tenant has not messaged in the last 24 hours, so WhatsApp only allows an approved template. Ask them to message first, or use another channel.',
    );
  }

  const sent = await sendWhatsAppReply(svc, {
    orgId: conv.org_id as string,
    toPhone: conv.phone_e164 as string,
    body: input.body.trim(),
    relatedEntityType: 'tenant_conversation',
    relatedEntityId: conv.id as string,
    actorUserId: input.userId,
  });
  await svc
    .from('tenant_conversation_messages')
    .update({
      status: sent.sent ? 'sent' : 'failed',
      error: sent.sent ? null : (sent.reason ?? 'send_failed'),
      whatsapp_message_id: sent.whatsappMessageId ?? null,
    })
    .eq('id', messageId as string);
  return { messageId: messageId as string, sent: sent.sent };
}

/**
 * Approve or reject a proposed action. The decision runs as the signed-in user (assistant_action_decide checks
 * manager role and property access). An approved action is then executed through the same service code the
 * assistant would have used, re-deriving the tenant's CURRENT lease rather than trusting ids stored in the proposal.
 */
export async function decideAction(
  userClient: SupabaseClient,
  svc: SupabaseClient,
  input: { actionId: string; approve: boolean; userId: string; scheduledAt?: string | null },
): Promise<{ status: string; result?: Record<string, unknown> }> {
  const { data: action, error } = await userClient.rpc('assistant_action_decide', {
    p_action_id: input.actionId,
    p_approve: input.approve,
  });
  if (error) throw mapDbError(error);
  const a = action as {
    id: string;
    org_id: string;
    tenant_id: string | null;
    conversation_id: string | null;
    kind: string;
    payload: Record<string, unknown>;
  };
  if (!input.approve) {
    await notifyTenantOfDecision(svc, a, 'rejected', {});
    return { status: 'rejected' };
  }

  try {
    let result: Record<string, unknown>;
    if (a.kind === 'create_maintenance_ticket') {
      if (!a.tenant_id) throw new Error('action has no tenant');
      const ctx = await loadTenantContext(svc, a.org_id, a.tenant_id);
      if (!ctx?.activeLease) throw new Error('tenant has no active lease');
      const summary =
        String(a.payload.summary ?? '').slice(0, 200) || 'Maintenance request (WhatsApp)';
      const ticketId = await insertTicket(svc, ctx, ctx.activeLease, summary, false);
      result = { ticketId };
    } else if (a.kind === 'inspection_request') {
      // Without a date, approval means "a person will arrange it". With a date, the inspection is
      // created and the tenant is told when.
      if (input.scheduledAt && a.tenant_id) {
        const { executeInspectionSchedule } = await import('@/lib/managerCopilot');
        result = {
          acknowledged: true,
          ...(await executeInspectionSchedule(svc, a.org_id, {
            tenantId: a.tenant_id,
            scheduledAt: input.scheduledAt,
          })),
        };
      } else {
        result = { acknowledged: true };
      }
    } else if (a.kind === 'send_overdue_reminders') {
      const { sendOverdueRemindersBatch } = await import('@/lib/managerCopilot');
      result = await sendOverdueRemindersBatch(svc, a.org_id, a.payload, input.userId);
    } else if (a.kind === 'send_tenant_update') {
      const { executeTenantUpdate } = await import('@/lib/managerCopilot');
      result = await executeTenantUpdate(svc, a.org_id, a.payload, input.userId);
    } else if (a.kind === 'inspection_schedule') {
      const { executeInspectionSchedule } = await import('@/lib/managerCopilot');
      result = await executeInspectionSchedule(svc, a.org_id, a.payload);
    } else {
      throw new Error(`no executor for ${a.kind}`);
    }
    await svc
      .from('assistant_actions')
      .update({ status: 'executed', result, executed_at: new Date().toISOString() })
      .eq('id', a.id);
    await writeAuditEvent(svc, {
      orgId: a.org_id,
      actorUserId: input.userId,
      actorType: 'user',
      action: 'assistant_action_executed',
      entityType: 'assistant_actions',
      entityId: a.id,
      after: { kind: a.kind, ...result },
    });
    await notifyTenantOfDecision(svc, a, 'executed', result);
    return { status: 'executed', result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await svc
      .from('assistant_actions')
      .update({ status: 'failed', result: { error: message.slice(0, 300) } })
      .eq('id', a.id);
    return { status: 'failed', result: { error: 'The approved action could not be completed.' } };
  }
}

/**
 * Tell the tenant what happened to a request they made on WhatsApp (2026-11-22,
 * tenant_messaging_settings.notify_tenant_on_action_completion). Free text is sent only inside
 * Meta's 24-hour window (measured from the tenant's last message); outside it the notice is
 * recorded in the conversation as skipped and, when the tenant has a portal account, delivered as
 * an in-app notification instead. Never throws: the approval itself has already succeeded.
 */
export async function notifyTenantOfDecision(
  svc: SupabaseClient,
  action: {
    org_id: string;
    tenant_id: string | null;
    conversation_id: string | null;
    kind: string;
  },
  outcome: 'executed' | 'rejected',
  result: Record<string, unknown>,
): Promise<'sent' | 'skipped' | 'not_applicable'> {
  try {
    const text = decisionMessage(action.kind, outcome, result);
    if (!text || !action.tenant_id || !action.conversation_id) return 'not_applicable';
    const { data: settings } = await svc
      .from('tenant_messaging_settings')
      .select('notify_tenant_on_action_completion')
      .eq('org_id', action.org_id)
      .maybeSingle();
    if (
      (settings as { notify_tenant_on_action_completion?: boolean } | null)
        ?.notify_tenant_on_action_completion === false
    ) {
      return 'not_applicable';
    }
    const { data: conv } = await svc
      .from('tenant_conversations')
      .select('id, phone_e164, last_inbound_at')
      .eq('id', action.conversation_id)
      .eq('org_id', action.org_id)
      .eq('tenant_id', action.tenant_id)
      .maybeSingle();
    if (!conv) return 'not_applicable';
    const c = conv as { id: string; phone_e164: string; last_inbound_at: string | null };
    const { resolveOrgWhatsAppBranding } = await import('@/lib/whatsappDispatch');
    const { organizationName } = await resolveOrgWhatsAppBranding(svc, action.org_id);
    const body = `${text}\n\n— ${organizationName}`;
    const windowOpen =
      !!c.last_inbound_at &&
      Date.now() - new Date(c.last_inbound_at).getTime() < WHATSAPP_SERVICE_WINDOW_MS;
    if (windowOpen) {
      const sent = await sendWhatsAppReply(svc, {
        orgId: action.org_id,
        toPhone: c.phone_e164,
        body,
        relatedEntityType: 'tenant_conversation',
        relatedEntityId: c.id,
        actorUserId: null,
      });
      await svc.from('tenant_conversation_messages').insert({
        org_id: action.org_id,
        conversation_id: c.id,
        direction: 'outbound',
        sender: 'system',
        body,
        intent: `action_${outcome}`,
        status: sent.sent ? 'sent' : 'failed',
        error: sent.sent ? null : (sent.reason ?? 'send_failed'),
        whatsapp_message_id: sent.whatsappMessageId ?? null,
      });
      return sent.sent ? 'sent' : 'skipped';
    }
    await svc.from('tenant_conversation_messages').insert({
      org_id: action.org_id,
      conversation_id: c.id,
      direction: 'outbound',
      sender: 'system',
      body,
      intent: `action_${outcome}`,
      status: 'skipped',
      error: 'window_closed',
    });
    const { data: tenant } = await svc
      .from('tenants')
      .select('user_id')
      .eq('id', action.tenant_id)
      .maybeSingle();
    const userId = (tenant as { user_id: string | null } | null)?.user_id;
    if (userId) {
      const { notifyUser } = await import('@/lib/notify');
      await notifyUser(svc, {
        userId,
        type: 'tenant_request_update',
        title: outcome === 'executed' ? 'Your request was approved' : 'Your request was reviewed',
        body: text,
        relatedEntityType: 'tenant_conversation',
        relatedEntityId: c.id,
      });
    }
    return 'skipped';
  } catch (err) {
    console.error('[tenantConversations] tenant notice failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return 'skipped';
  }
}

/** Fixed wording per action kind; no model output and no staff free text. */
export function decisionMessage(
  kind: string,
  outcome: 'executed' | 'rejected',
  result: Record<string, unknown>,
): string | null {
  if (outcome === 'rejected') {
    if (kind === 'create_maintenance_ticket' || kind === 'inspection_request') {
      return 'Your request has been reviewed by your property manager, who will contact you about it. Reply "person" if you have questions.';
    }
    return null;
  }
  if (kind === 'create_maintenance_ticket' && result.ticketId) {
    return 'Your repair request has been approved and logged. You can ask me for an update at any time.';
  }
  if (
    (kind === 'inspection_request' || kind === 'inspection_schedule') &&
    typeof result.scheduledAt === 'string'
  ) {
    const when = new Date(result.scheduledAt).toLocaleString('en-ZA', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: 'Africa/Johannesburg',
    });
    return `An inspection of your home has been scheduled for ${when}. Reply "person" if this time does not suit you.`;
  }
  if (kind === 'inspection_request') {
    return 'Your inspection request has been approved. Your property manager will contact you to agree on a date and time.';
  }
  return null;
}
