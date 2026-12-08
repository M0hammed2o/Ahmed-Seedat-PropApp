import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { storeWhatsAppMediaOnTicket, type TicketForMedia } from './media';
import { loadInvoicesWithBalances } from '@/lib/invoicing';
import { notifyPropertyStaff } from '@/lib/notify';
import { writeAuditEvent } from '@/lib/audit';
import { createProtectedSignedUrl } from '@/lib/protectedStorage';

// The tenant assistant's data tools. Every function takes a TenantContext built by loadTenantContext() from the
// tenant id that resolve_whatsapp_sender() matched to the sender's OTP-verified phone number -- never from message
// text -- and every query is filtered by that tenant id AND organisation. The service-role client is used because a
// WhatsApp sender has no Supabase session; these filters reproduce the tenant's own RLS rules (invoices: issued only,
// 162; documents: tagged to the tenant's lease, 049; utility statements: approved/sent for this tenant) and are
// covered by the isolation tests in __tests__/tools.test.ts.
//
// The figures returned are the same ones the tenant portal shows: the balance comes from loadInvoicesWithBalances()
// (the ledger, 158/159) -- not from rent_schedules status and not from lib/ai.ts's older calculation (AI-01).

export interface ActiveLease {
  id: string;
  unitId: string;
  propertyId: string;
  unitLabel: string | null;
  propertyName: string | null;
  startDate: string | null;
  endDate: string | null;
  rentAmount: number | null;
}

export interface TenantContext {
  orgId: string;
  tenantId: string;
  tenantName: string;
  userId: string | null;
  leaseIds: string[];
  activeLease: ActiveLease | null;
}

export async function loadTenantContext(
  svc: SupabaseClient,
  orgId: string,
  tenantId: string,
): Promise<TenantContext | null> {
  const { data: tenant, error } = await svc
    .from('tenants')
    .select('id, org_id, full_name, user_id')
    .eq('id', tenantId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (error) throw new Error(`tenant read failed: ${error.message}`);
  if (!tenant) return null;

  const { data: links, error: linkError } = await svc
    .from('lease_tenants')
    .select(
      'lease_id, leases(id, org_id, status, unit_id, start_date, end_date, rent_amount, units(unit_label, property_id, properties(nickname)))',
    )
    .eq('tenant_id', tenantId);
  if (linkError) throw new Error(`tenancy read failed: ${linkError.message}`);

  type Row = {
    lease_id: string;
    leases: {
      id: string;
      org_id: string;
      status: string;
      unit_id: string;
      start_date: string | null;
      end_date: string | null;
      rent_amount: number | string | null;
      units: {
        unit_label: string | null;
        property_id: string;
        properties: { nickname: string | null } | null;
      } | null;
    } | null;
  };
  const rows = ((links ?? []) as unknown as Row[]).filter((r) => r.leases?.org_id === orgId);
  const active = rows.find((r) => r.leases?.status === 'active')?.leases ?? null;
  return {
    orgId,
    tenantId,
    tenantName: tenant.full_name as string,
    userId: (tenant.user_id as string | null) ?? null,
    leaseIds: rows.map((r) => r.lease_id),
    activeLease:
      active && active.units
        ? {
            id: active.id,
            unitId: active.unit_id,
            propertyId: active.units.property_id,
            unitLabel: active.units.unit_label,
            propertyName: active.units.properties?.nickname ?? null,
            startDate: active.start_date,
            endDate: active.end_date,
            rentAmount: active.rent_amount == null ? null : Number(active.rent_amount),
          }
        : null,
  };
}

export interface BalanceFacts {
  outstanding: number;
  unpaidInvoices: number;
  oldestUnpaidPeriod: string | null;
}

/** Outstanding balance exactly as /my-payments shows it: issued, non-voided invoices, ledger payments only. */
export async function getBalance(svc: SupabaseClient, ctx: TenantContext): Promise<BalanceFacts> {
  const invoices = (await loadInvoicesWithBalances(svc, { tenantId: ctx.tenantId })).filter(
    (inv) => inv.tenantId === ctx.tenantId && !inv.voidedAt && inv.displayStatus !== 'Draft',
  );
  const unpaid = invoices.filter((inv) => inv.balance > 0);
  const outstanding = Math.round(unpaid.reduce((s, inv) => s + inv.balance, 0) * 100) / 100;
  const oldest = unpaid.map((inv) => inv.period).sort()[0] ?? null;
  return { outstanding, unpaidInvoices: unpaid.length, oldestUnpaidPeriod: oldest };
}

export interface NextPaymentFacts {
  nextDueDate: string | null;
  nextAmount: number | null;
  overdueCount: number;
}

export async function getNextPayment(
  svc: SupabaseClient,
  ctx: TenantContext,
): Promise<NextPaymentFacts> {
  if (ctx.leaseIds.length === 0) return { nextDueDate: null, nextAmount: null, overdueCount: 0 };
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await svc
    .from('rent_schedules')
    .select('due_date, amount, status')
    .eq('org_id', ctx.orgId)
    .in('lease_id', ctx.leaseIds)
    .in('status', ['pending', 'invoiced', 'partial', 'overdue'])
    .order('due_date', { ascending: true })
    .limit(24);
  if (error) throw new Error(`rent schedule read failed: ${error.message}`);
  const rows = (data ?? []) as { due_date: string; amount: number | string; status: string }[];
  const next = rows.find((r) => r.due_date >= today) ?? null;
  const overdueCount = rows.filter((r) => r.due_date < today).length;
  return {
    nextDueDate: next?.due_date ?? null,
    nextAmount: next ? Number(next.amount) : null,
    overdueCount,
  };
}

export interface TicketFacts {
  id: string;
  summary: string;
  status: string;
  createdAt: string;
}

export async function listOpenTickets(
  svc: SupabaseClient,
  ctx: TenantContext,
): Promise<TicketFacts[]> {
  const { data, error } = await svc
    .from('maintenance_tickets')
    .select('id, summary, status, created_at')
    .eq('org_id', ctx.orgId)
    .eq('tenant_id', ctx.tenantId)
    .neq('status', 'completed')
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) throw new Error(`maintenance read failed: ${error.message}`);
  return (
    (data ?? []) as { id: string; summary: string; status: string; created_at: string }[]
  ).map((r) => ({
    id: r.id,
    summary: r.summary,
    status: r.status,
    createdAt: r.created_at,
  }));
}

function normalise(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export type CreateTicketOutcome =
  | { kind: 'created'; ticketId: string; actionId: string | null }
  | { kind: 'duplicate'; ticketId: string; summary: string }
  | { kind: 'proposed'; actionId: string }
  | { kind: 'no_active_lease' };

/**
 * Creates a maintenance ticket exactly as the tenant portal's POST does (same columns, derived from the tenant's own
 * active lease), with three additions: a duplicate guard (an open ticket from this tenant in the last 24 hours with
 * the same or overlapping text is reused, not doubled), the organisation's approval rule (a non-urgent request can be
 * held for a manager), and an assistant_actions record of what was done.
 */
export async function createMaintenanceTicket(
  svc: SupabaseClient,
  ctx: TenantContext,
  input: {
    summary: string;
    urgent: boolean;
    conversationId: string;
    requiresApproval: boolean;
    sourceMessageId: string;
  },
): Promise<CreateTicketOutcome> {
  const lease = ctx.activeLease;
  if (!lease) return { kind: 'no_active_lease' };
  const summary = input.summary.slice(0, 200);

  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const { data: recent, error: recentError } = await svc
    .from('maintenance_tickets')
    .select('id, summary')
    .eq('org_id', ctx.orgId)
    .eq('tenant_id', ctx.tenantId)
    .neq('status', 'completed')
    .gte('created_at', since)
    .limit(20);
  if (recentError) throw new Error(`maintenance read failed: ${recentError.message}`);
  const wanted = normalise(summary);
  const dup = ((recent ?? []) as { id: string; summary: string }[]).find((t) => {
    const have = normalise(t.summary);
    return (
      have === wanted || (wanted.length >= 12 && (have.includes(wanted) || wanted.includes(have)))
    );
  });
  if (dup) return { kind: 'duplicate', ticketId: dup.id, summary: dup.summary };

  if (input.requiresApproval && !input.urgent) {
    const { data: action, error: actionError } = await svc
      .from('assistant_actions')
      .insert({
        org_id: ctx.orgId,
        conversation_id: input.conversationId,
        tenant_id: ctx.tenantId,
        source: 'tenant_assistant',
        kind: 'create_maintenance_ticket',
        status: 'proposed',
        payload: {
          summary,
          urgent: false,
          leaseId: lease.id,
          unitId: lease.unitId,
          propertyId: lease.propertyId,
        },
        idempotency_key: `ticket:${input.sourceMessageId}`,
      })
      .select('id')
      .single();
    if (actionError) {
      if (actionError.code === '23505') {
        const { data: existing } = await svc
          .from('assistant_actions')
          .select('id')
          .eq('org_id', ctx.orgId)
          .eq('idempotency_key', `ticket:${input.sourceMessageId}`)
          .maybeSingle();
        if (existing) return { kind: 'proposed', actionId: existing.id as string };
      }
      throw new Error(`action insert failed: ${actionError.message}`);
    }
    await notifyPropertyStaff(svc, {
      orgId: ctx.orgId,
      propertyId: lease.propertyId,
      type: 'assistant_action_proposed',
      title: 'Maintenance request awaiting approval',
      body: `${ctx.tenantName} reported via WhatsApp: ${summary}`,
      relatedEntityType: 'assistant_action',
      relatedEntityId: action.id as string,
    });
    return { kind: 'proposed', actionId: action.id as string };
  }

  const ticketId = await insertTicket(svc, ctx, lease, summary, input.urgent);
  const { data: action } = await svc
    .from('assistant_actions')
    .insert({
      org_id: ctx.orgId,
      conversation_id: input.conversationId,
      tenant_id: ctx.tenantId,
      source: 'tenant_assistant',
      kind: 'create_maintenance_ticket',
      status: 'executed',
      payload: { summary, urgent: input.urgent },
      result: { ticketId },
      idempotency_key: `ticket:${input.sourceMessageId}`,
      executed_at: new Date().toISOString(),
    })
    .select('id')
    .single();
  return { kind: 'created', ticketId, actionId: (action?.id as string | undefined) ?? null };
}

/** The tenant portal's insert, made on the tenant's behalf. Also used when a manager approves a held request. */
export async function insertTicket(
  svc: SupabaseClient,
  ctx: Pick<TenantContext, 'orgId' | 'tenantId' | 'tenantName'>,
  lease: Pick<ActiveLease, 'id' | 'unitId' | 'propertyId'>,
  summary: string,
  urgent: boolean,
): Promise<string> {
  const { data, error } = await svc
    .from('maintenance_tickets')
    .insert({
      org_id: ctx.orgId,
      property_id: lease.propertyId,
      unit_id: lease.unitId,
      lease_id: lease.id,
      tenant_id: ctx.tenantId,
      submitted_by_tenant_id: ctx.tenantId,
      summary,
      description: 'Reported by the tenant on WhatsApp (Proplyst assistant).',
      priority: urgent ? 'urgent' : 'medium',
    })
    .select('id')
    .single();
  if (error) throw new Error(`maintenance insert failed: ${error.message}`);
  await writeAuditEvent(svc, {
    orgId: ctx.orgId,
    actorUserId: null,
    actorType: 'ai_assisted',
    action: 'maintenance_ticket_created',
    entityType: 'maintenance_tickets',
    entityId: data.id as string,
    after: {
      propertyId: lease.propertyId,
      unitId: lease.unitId,
      priority: urgent ? 'urgent' : 'medium',
      channel: 'whatsapp',
    },
  });
  await notifyPropertyStaff(svc, {
    orgId: ctx.orgId,
    propertyId: lease.propertyId,
    type: urgent ? 'maintenance_urgent' : 'maintenance_ticket_created',
    title: urgent ? 'URGENT maintenance request' : 'New maintenance request',
    body: `${ctx.tenantName} reported via WhatsApp: ${summary}`,
    relatedEntityType: 'maintenance_ticket',
    relatedEntityId: data.id as string,
  });
  return data.id as string;
}

/** A photo the tenant sent. The bytes are NOT downloaded (that needs Meta's authenticated media endpoint plus the
 * malware scanner); the Meta media id is recorded against the tenant's most recent open ticket so staff can see that
 * a photo arrived and ask for it in the portal if needed. */
export async function recordMaintenancePhoto(
  svc: SupabaseClient,
  ctx: TenantContext,
  input: {
    mediaId: string | null;
    mimeType: string | null;
    caption: string | null;
    conversationId: string;
    sourceMessageId: string;
    /** Attach to this ticket (e.g. the one just created in this conversation) instead of the latest. */
    ticketId?: string | null;
  },
): Promise<{ ticketId: string | null; stored: boolean; reason: string | null }> {
  const since = new Date(Date.now() - 7 * 24 * 3_600_000).toISOString();
  let query = svc
    .from('maintenance_tickets')
    .select('id, org_id, property_id, lease_id, tenant_id')
    .eq('org_id', ctx.orgId)
    .eq('tenant_id', ctx.tenantId)
    .neq('status', 'completed');
  query = input.ticketId ? query.eq('id', input.ticketId) : query.gte('created_at', since);
  const { data, error } = await query.order('created_at', { ascending: false }).limit(1);
  if (error) throw new Error(`maintenance read failed: ${error.message}`);
  const ticket = ((data ?? [])[0] as TicketForMedia | undefined) ?? null;
  // Only this tenant's own open ticket can receive the file (tenant_id and org_id filters above).
  const outcome =
    ticket && input.mediaId ? await storeWhatsAppMediaOnTicket(svc, ticket, input.mediaId) : null;
  await svc.from('assistant_actions').insert({
    org_id: ctx.orgId,
    conversation_id: input.conversationId,
    tenant_id: ctx.tenantId,
    source: 'tenant_assistant',
    kind: 'add_maintenance_photo',
    status: outcome?.stored ? 'executed' : ticket ? 'failed' : 'executed',
    payload: {
      mediaId: input.mediaId,
      mimeType: input.mimeType,
      caption: input.caption?.slice(0, 300) ?? null,
    },
    result: {
      ticketId: ticket?.id ?? null,
      downloaded: outcome?.stored ?? false,
      documentId: outcome?.stored ? outcome.documentId : null,
      reason: outcome && !outcome.stored ? outcome.reason : ticket ? null : 'no_open_ticket',
    },
    idempotency_key: `photo:${input.sourceMessageId}`,
    executed_at: new Date().toISOString(),
  });
  return {
    ticketId: ticket?.id ?? null,
    stored: outcome?.stored ?? false,
    reason: outcome && !outcome.stored ? outcome.reason : ticket ? null : 'no_open_ticket',
  };
}

/** Tenants cannot book inspections themselves; the request goes to staff (held for approval by default). */
export async function requestInspection(
  svc: SupabaseClient,
  ctx: TenantContext,
  input: {
    conversationId: string;
    requiresApproval: boolean;
    text: string;
    sourceMessageId: string;
  },
): Promise<{ actionId: string | null }> {
  const lease = ctx.activeLease;
  const { data: action, error } = await svc
    .from('assistant_actions')
    .insert({
      org_id: ctx.orgId,
      conversation_id: input.conversationId,
      tenant_id: ctx.tenantId,
      source: 'tenant_assistant',
      kind: 'inspection_request',
      status: input.requiresApproval ? 'proposed' : 'executed',
      payload: {
        message: input.text.slice(0, 500),
        leaseId: lease?.id ?? null,
        unitId: lease?.unitId ?? null,
      },
      idempotency_key: `inspection:${input.sourceMessageId}`,
      executed_at: input.requiresApproval ? null : new Date().toISOString(),
    })
    .select('id')
    .single();
  if (error && error.code !== '23505') throw new Error(`action insert failed: ${error.message}`);
  await notifyPropertyStaff(svc, {
    orgId: ctx.orgId,
    propertyId: lease?.propertyId ?? null,
    type: 'inspection_requested',
    title: 'Inspection requested',
    body: `${ctx.tenantName} asked on WhatsApp to arrange an inspection.`,
    relatedEntityType: 'assistant_action',
    relatedEntityId: (action?.id as string | undefined) ?? null,
    onceOnly: true,
  });
  return { actionId: (action?.id as string | undefined) ?? null };
}

export interface DocumentFacts {
  id: string;
  name: string;
  storagePath: string;
  createdAt: string;
}

/** Documents the tenant can already see in the portal: tagged to one of their leases (049), same organisation. */
export async function listTenantDocuments(
  svc: SupabaseClient,
  ctx: TenantContext,
): Promise<DocumentFacts[]> {
  if (ctx.leaseIds.length === 0) return [];
  const { data, error } = await svc
    .from('documents')
    .select('id, original_file_name, storage_path, created_at')
    .eq('org_id', ctx.orgId)
    .in('lease_id', ctx.leaseIds)
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) throw new Error(`documents read failed: ${error.message}`);
  return (
    (data ?? []) as {
      id: string;
      original_file_name: string;
      storage_path: string;
      created_at: string;
    }[]
  ).map((d) => ({
    id: d.id,
    name: d.original_file_name,
    storagePath: d.storage_path,
    createdAt: d.created_at,
  }));
}

/** A 15-minute link to one of the tenant's own documents (only when the organisation enabled document links). */
export async function documentLink(
  svc: SupabaseClient,
  ctx: TenantContext,
  doc: DocumentFacts,
  conversationId: string,
): Promise<string | null> {
  const signed = await createProtectedSignedUrl(svc, {
    orgId: ctx.orgId,
    storagePath: doc.storagePath,
    expiresInSeconds: 900,
  });
  await svc.from('assistant_actions').insert({
    org_id: ctx.orgId,
    conversation_id: conversationId,
    tenant_id: ctx.tenantId,
    source: 'tenant_assistant',
    kind: 'send_document',
    status: signed.ok ? 'executed' : 'failed',
    payload: { documentId: doc.id },
    result: signed.ok ? { expiresInSeconds: 900 } : { error: signed.reason },
    executed_at: new Date().toISOString(),
  });
  return signed.ok ? signed.value : null;
}

export interface UtilityFacts {
  periodStart: string;
  periodEnd: string;
  total: number | null;
}

/** The tenant's latest approved or sent utility statement (the same filter as the tenant portal's route). */
export async function getLatestUtilityStatement(
  svc: SupabaseClient,
  ctx: TenantContext,
): Promise<UtilityFacts | null> {
  const { data, error } = await svc
    .from('utility_statements')
    .select('period_start, period_end, snapshot')
    .eq('org_id', ctx.orgId)
    .eq('audience', 'tenant')
    .eq('tenant_id', ctx.tenantId)
    .in('status', ['approved', 'sent'])
    .order('period_end', { ascending: false })
    .limit(1);
  if (error) throw new Error(`utility statements read failed: ${error.message}`);
  const row = (data ?? [])[0] as
    | { period_start: string; period_end: string; snapshot: { totals?: { total?: number } } | null }
    | undefined;
  if (!row) return null;
  const total = row.snapshot?.totals?.total;
  return {
    periodStart: row.period_start,
    periodEnd: row.period_end,
    total: typeof total === 'number' ? total : null,
  };
}
