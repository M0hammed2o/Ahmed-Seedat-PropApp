import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getMetaWhatsAppConfig } from '@/lib/providers/whatsapp';
import { WHATSAPP_TEMPLATE_REGISTRY, isWhatsAppTemplateApproved } from '@/lib/whatsappTemplates';

// Accurate WhatsApp configuration status for the settings and Conversations screens (WA-08,
// 2026-11-22). Reports what the server will actually do -- never secrets, only whether each
// required value is present.

export interface WhatsAppStatus {
  provider: 'meta' | 'mock';
  /** False = MockWhatsAppProvider: nothing leaves the server. */
  liveDelivery: boolean;
  config: {
    accessToken: boolean;
    phoneNumberId: boolean;
    webhookSecret: boolean;
    webhookVerifyToken: boolean;
    templateLanguage: string;
  };
  uatRedirectActive: boolean;
  templates: { name: string; approved: boolean }[];
  delivery7d: {
    queued: number;
    sent: number;
    delivered: number;
    read: number;
    failed: number;
    deadLettered: number;
  };
  jobs: { name: string; lastStatus: string | null; lastRunAt: string | null }[];
}

export async function loadWhatsAppStatus(
  svc: SupabaseClient,
  orgId: string,
): Promise<WhatsAppStatus> {
  const meta = getMetaWhatsAppConfig();
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const { data: msgs } = await svc
    .from('whatsapp_messages')
    .select('status, dead_lettered_at')
    .eq('org_id', orgId)
    .eq('direction', 'outbound')
    .gte('created_at', since)
    .limit(5000);
  const rows = (msgs ?? []) as { status: string; dead_lettered_at: string | null }[];
  const n = (st: string) => rows.filter((r) => r.status === st).length;
  const jobs: WhatsAppStatus['jobs'] = [];
  for (const name of ['daily-jobs', 'whatsapp-outbox']) {
    const { data } = await svc
      .from('system_job_runs')
      .select('status, started_at')
      .eq('job_name', name)
      .order('started_at', { ascending: false })
      .limit(1);
    const last = (data as { status: string; started_at: string }[] | null)?.[0];
    jobs.push({ name, lastStatus: last?.status ?? null, lastRunAt: last?.started_at ?? null });
  }
  return {
    provider: meta ? 'meta' : 'mock',
    liveDelivery: meta !== null,
    config: {
      accessToken: Boolean(process.env.WHATSAPP_ACCESS_TOKEN),
      phoneNumberId: Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID),
      webhookSecret: Boolean(process.env.WHATSAPP_WEBHOOK_SECRET),
      webhookVerifyToken: Boolean(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN),
      templateLanguage: process.env.WHATSAPP_TEMPLATE_LANGUAGE ?? 'en_US',
    },
    uatRedirectActive: Boolean(process.env.WHATSAPP_UAT_OVERRIDE_NUMBER?.trim()),
    templates: Object.keys(WHATSAPP_TEMPLATE_REGISTRY).map((name) => ({
      name,
      approved: isWhatsAppTemplateApproved(name),
    })),
    delivery7d: {
      queued: n('queued'),
      sent: n('sent'),
      delivered: n('delivered'),
      read: n('read'),
      failed: n('failed'),
      deadLettered: rows.filter((r) => r.dead_lettered_at).length,
    },
    jobs,
  };
}

/** Last 4 digits only: enough to recognise a tenant's number, not enough to message it elsewhere. */
export function maskNumber(e164: string): string {
  return e164.length > 4 ? `••• ${e164.slice(-4)}` : '•••';
}
