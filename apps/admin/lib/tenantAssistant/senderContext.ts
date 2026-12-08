import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveOrgWhatsAppBranding, sendWhatsAppReply } from '@/lib/whatsappDispatch';
import { loadTenantContext } from './tools';
import { replies } from './replies';

// One phone number can be OTP-verified for more than one tenancy (two rentals, possibly with two
// different agencies). The assistant never guesses which one a message is about: it asks, and the
// tenant picks by number (whatsapp_sender_contexts, migration 221). Only tenancies verified for
// this exact number are offered. The choice lasts SELECTION_TTL_HOURS or until "switch".
//
// The options message names rentals that may belong to DIFFERENT organisations. It is sent to the
// verified tenant, but its stored copy is filed under one organisation's message history, so the
// stored body is redacted (sendWhatsAppReply redactBody): no organisation's staff can read which
// other agencies their tenant rents from.

export const SELECTION_TTL_HOURS = 12;
const PENDING_TTL_MINUTES = 30;

export interface TenantMatch {
  orgId: string;
  entityId: string;
}

export type SenderResolution =
  { kind: 'selected'; orgId: string; tenantId: string } | { kind: 'handled' };

interface Option {
  orgId: string;
  tenantId: string;
}

async function optionLabel(svc: SupabaseClient, m: TenantMatch): Promise<string> {
  const [ctx, branding] = await Promise.all([
    loadTenantContext(svc, m.orgId, m.entityId),
    resolveOrgWhatsAppBranding(svc, m.orgId),
  ]);
  const place = ctx?.activeLease
    ? [ctx.activeLease.unitLabel, ctx.activeLease.propertyName].filter(Boolean).join(', ')
    : 'no active lease';
  return `${place || 'your rental'} (${branding.organizationName})`;
}

export async function resolveTenancy(
  svc: SupabaseClient,
  phoneE164: string,
  matches: TenantMatch[],
  body: string | null,
  now: Date = new Date(),
): Promise<SenderResolution> {
  // Stable order so "1" means the same rental every time.
  const sorted = [...matches].sort((a, b) =>
    `${a.orgId}:${a.entityId}`.localeCompare(`${b.orgId}:${b.entityId}`),
  );
  const text = (body ?? '').trim().toLowerCase();
  const { data: row } = await svc
    .from('whatsapp_sender_contexts')
    .select('selected_tenant_id, pending_options, expires_at')
    .eq('phone_e164', phoneE164)
    .maybeSingle();
  const live = row && new Date(row.expires_at as string).getTime() > now.getTime();
  const wantsSwitch = /^(switch|change|change property|shintsha)$/.test(text);

  if (live && row.selected_tenant_id && !wantsSwitch) {
    const chosen = sorted.find((m) => m.entityId === row.selected_tenant_id);
    if (chosen) return { kind: 'selected', orgId: chosen.orgId, tenantId: chosen.entityId };
  }

  if (live && Array.isArray(row.pending_options) && /^[0-9]{1,2}$/.test(text) && !wantsSwitch) {
    const options = row.pending_options as Option[];
    const pick = options[Number(text) - 1];
    // The pick must still be one of the number's verified tenancies.
    const valid =
      pick && sorted.find((m) => m.entityId === pick.tenantId && m.orgId === pick.orgId);
    if (valid) {
      await svc.from('whatsapp_sender_contexts').upsert(
        {
          phone_e164: phoneE164,
          selected_tenant_id: valid.entityId,
          pending_options: null,
          expires_at: new Date(now.getTime() + SELECTION_TTL_HOURS * 3_600_000).toISOString(),
          updated_at: now.toISOString(),
        },
        { onConflict: 'phone_e164' },
      );
      const { organizationName } = await resolveOrgWhatsAppBranding(svc, valid.orgId);
      await sendWhatsAppReply(svc, {
        orgId: valid.orgId,
        toPhone: phoneE164,
        body: replies.tenancySelected(organizationName, await optionLabel(svc, valid)),
        relatedEntityType: 'whatsapp_sender_context',
        relatedEntityId: valid.entityId,
        actorUserId: null,
      });
      return { kind: 'handled' };
    }
  }

  // Ask. The labels come from the database for this number's verified tenancies only.
  const labels = await Promise.all(sorted.map((m) => optionLabel(svc, m)));
  await svc.from('whatsapp_sender_contexts').upsert(
    {
      phone_e164: phoneE164,
      selected_tenant_id: null,
      pending_options: sorted.map((m) => ({ orgId: m.orgId, tenantId: m.entityId })),
      expires_at: new Date(now.getTime() + PENDING_TTL_MINUTES * 60_000).toISOString(),
      updated_at: now.toISOString(),
    },
    { onConflict: 'phone_e164' },
  );
  await sendWhatsAppReply(svc, {
    orgId: sorted[0]!.orgId,
    toPhone: phoneE164,
    body: replies.tenancyOptions(labels.map((label) => ({ label }))),
    redactBody: "[rental selection menu: lists the tenant's verified rentals, not stored]",
    relatedEntityType: 'whatsapp_sender_context',
    relatedEntityId: sorted[0]!.entityId,
    actorUserId: null,
  });
  return { kind: 'handled' };
}
