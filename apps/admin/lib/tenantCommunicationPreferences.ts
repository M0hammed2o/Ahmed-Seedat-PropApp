import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';

// Tenant communication preferences and WhatsApp consent (migration 221), shared by the staff route
// (/api/v1/tenants/:id/communication-preferences) and the tenant-portal route. All writes go
// through the permission-checked database functions; reads go through the caller's RLS client.

export const CONSENT_TEXT_VERSION = 'whatsapp-v1-2026-11';

export const preferencesUpdateSchema = z
  .object({
    preferredLanguage: z.enum(['en', 'zu']).optional(),
    remindersEnabled: z.boolean().optional(),
    assistantEnabled: z.boolean().optional(),
    consent: z
      .object({
        event: z.enum(['granted', 'withdrawn']),
        /** Staff only: how the tenant gave or withdrew consent (required by the database for staff). */
        evidence: z.string().trim().max(500).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type PreferencesUpdate = z.infer<typeof preferencesUpdateSchema>;

export async function readPreferences(client: SupabaseClient, tenantId: string) {
  const [{ data: prefs, error }, { data: events }] = await Promise.all([
    client
      .from('tenant_communication_preferences')
      .select(
        'whatsapp_consent, whatsapp_consent_at, preferred_language, reminders_enabled, assistant_enabled, updated_at',
      )
      .eq('tenant_id', tenantId)
      .maybeSingle(),
    client
      .from('tenant_consent_events')
      .select('event, source, consent_text_version, evidence, created_at')
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false })
      .limit(20),
  ]);
  if (error) throw new Error(error.message);
  const p = prefs as Record<string, unknown> | null;
  return {
    whatsappConsent: (p?.whatsapp_consent as string | undefined) ?? 'unknown',
    whatsappConsentAt: (p?.whatsapp_consent_at as string | null | undefined) ?? null,
    preferredLanguage: (p?.preferred_language as string | undefined) ?? 'en',
    remindersEnabled: (p?.reminders_enabled as boolean | undefined) ?? true,
    assistantEnabled: (p?.assistant_enabled as boolean | undefined) ?? true,
    consentHistory: (events ?? []) as Record<string, unknown>[],
  };
}

export async function writePreferences(
  client: SupabaseClient,
  tenantId: string,
  update: PreferencesUpdate,
  source: 'staff_recorded' | 'tenant_portal',
): Promise<{ error: { code: string; message: string } | null }> {
  const prefs: Record<string, unknown> = {};
  if (update.preferredLanguage) prefs.preferred_language = update.preferredLanguage;
  if (update.remindersEnabled !== undefined) prefs.reminders_enabled = update.remindersEnabled;
  if (update.assistantEnabled !== undefined) prefs.assistant_enabled = update.assistantEnabled;
  if (Object.keys(prefs).length > 0) {
    const { error } = await client.rpc('set_tenant_communication_preferences', {
      p_tenant_id: tenantId,
      p_prefs: prefs,
    });
    if (error) return { error: mapError(error) };
  }
  if (update.consent) {
    const { error } = await client.rpc('record_tenant_consent', {
      p_tenant_id: tenantId,
      p_event: update.consent.event,
      p_source: source,
      p_consent_text_version: CONSENT_TEXT_VERSION,
      p_evidence: update.consent.evidence ?? null,
    });
    if (error) return { error: mapError(error) };
  }
  return { error: null };
}

function mapError(error: { code?: string; message: string }): { code: string; message: string } {
  if (error.code === 'P0002') return { code: 'not_found', message: 'Tenant not found.' };
  if (error.message.includes('evidence_required')) {
    return {
      code: 'evidence_required',
      message: 'Describe how the tenant gave or withdrew consent.',
    };
  }
  if (error.code === '22023') return { code: 'validation_failed', message: 'Invalid value.' };
  return { code: 'server_error', message: 'The preferences could not be saved.' };
}
