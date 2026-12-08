import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SendWhatsAppTemplateInput } from '@propvault/types';
import { getWhatsAppProvider, isWhatsAppProviderConfigured } from '@/lib/providers/whatsapp';
import { isWhatsAppTemplateApproved } from '@/lib/whatsappTemplates';
import { isWhatsAppNumberBlocked, settleOutboundSend } from '@/lib/whatsappDispatch';

// WhatsApp outbox processor (migration 221). Retries messages whose inline send failed
// transiently, with the backoff whatsapp_record_send_result() schedules (1, 2, 4, 8 min, then a
// dead letter). Before EVERY attempt it re-checks the rules a send must obey, because they can
// change while a message waits:
//   - STOP: the number opted out after the message was queued -> cancelled ('opted_out');
//   - free-text replies: Meta's 24-hour customer-service window must still be open, measured from
//     the recipient's last inbound message -> otherwise cancelled ('window_closed');
//   - templates: must still be approved when a real provider is configured -> otherwise
//     cancelled ('template_not_approved').
// Claiming uses a database lease (FOR UPDATE SKIP LOCKED), so overlapping runs never send the same
// row twice. The processor never throws for a single message; one bad row cannot stop the batch.

/** Meta's customer-service window, minus a safety margin for clock skew and send latency. */
export const CUSTOMER_SERVICE_WINDOW_MS = 24 * 3_600_000 - 10 * 60_000;

interface OutboxRow {
  id: string;
  org_id: string;
  to_number: string;
  template_name: string | null;
  message_kind: 'template' | 'text' | null;
  payload: { variables?: Record<string, string>; body?: string } | null;
  attempt_count: number;
}

export interface OutboxRunResult {
  claimed: number;
  sent: number;
  retrying: number;
  deadLettered: number;
  cancelled: Record<string, number>;
}

async function cancel(svc: SupabaseClient, id: string, reason: string): Promise<void> {
  const { error } = await svc.rpc('whatsapp_cancel_queued', { p_message_id: id, p_reason: reason });
  if (error)
    console.error('[whatsappOutbox] cancel failed', { id, reason, message: error.message });
}

/** True when the recipient messaged the platform number within the customer-service window. */
export async function customerServiceWindowOpen(
  svc: SupabaseClient,
  phoneE164: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { data, error } = await svc
    .from('whatsapp_messages')
    .select('created_at')
    .eq('direction', 'inbound')
    .eq('from_number', phoneE164)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) return false; // fail closed: never risk a policy-violating send
  const last = (data as { created_at: string }[] | null)?.[0]?.created_at;
  if (!last) return false;
  return now.getTime() - new Date(last).getTime() < CUSTOMER_SERVICE_WINDOW_MS;
}

export async function processWhatsAppOutbox(
  svc: SupabaseClient,
  options: { limit?: number; now?: Date } = {},
): Promise<OutboxRunResult> {
  const result: OutboxRunResult = {
    claimed: 0,
    sent: 0,
    retrying: 0,
    deadLettered: 0,
    cancelled: {},
  };
  const { data, error } = await svc.rpc('whatsapp_claim_outbox', { p_limit: options.limit ?? 50 });
  if (error) throw new Error(`outbox claim failed: ${error.message}`);
  const rows = (data ?? []) as OutboxRow[];
  result.claimed = rows.length;
  const provider = getWhatsAppProvider();
  const configured = isWhatsAppProviderConfigured();
  const bump = (reason: string) => {
    result.cancelled[reason] = (result.cancelled[reason] ?? 0) + 1;
  };

  for (const row of rows) {
    try {
      if (await isWhatsAppNumberBlocked(svc, row.to_number)) {
        await cancel(svc, row.id, 'opted_out');
        bump('opted_out');
        continue;
      }
      let providerMessageId: string;
      if (row.message_kind === 'text') {
        const body = row.payload?.body;
        if (!body) {
          await cancel(svc, row.id, 'missing_payload');
          bump('missing_payload');
          continue;
        }
        if (!(await customerServiceWindowOpen(svc, row.to_number, options.now))) {
          await cancel(svc, row.id, 'window_closed');
          bump('window_closed');
          continue;
        }
        ({ providerMessageId } = await provider.sendFreeformMessage({
          to: row.to_number,
          body,
          orgId: row.org_id,
        }));
      } else {
        const template = row.template_name;
        if (!template || !row.payload?.variables) {
          await cancel(svc, row.id, 'missing_payload');
          bump('missing_payload');
          continue;
        }
        if (configured && !isWhatsAppTemplateApproved(template)) {
          await cancel(svc, row.id, 'template_not_approved');
          bump('template_not_approved');
          continue;
        }
        ({ providerMessageId } = await provider.sendTemplateMessage({
          to: row.to_number,
          templateName: template as SendWhatsAppTemplateInput['templateName'],
          variables: row.payload.variables,
          orgId: row.org_id,
        }));
      }
      const settled = await settleOutboundSend(svc, row.id, { ok: true, providerMessageId });
      if (settled === 'sent') result.sent += 1;
    } catch (err) {
      const settled = await settleOutboundSend(svc, row.id, { ok: false, error: err });
      if (settled === 'retrying') result.retrying += 1;
      else result.deadLettered += 1;
    }
  }
  return result;
}
