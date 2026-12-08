import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

// Per-organisation tenant messaging and assistant settings (migration 219, tenant_messaging_settings). An org with no
// row gets DEFAULT_TENANT_MESSAGING_SETTINGS, which reproduce the behaviour before 219: rent reminders 3 days ahead,
// overdue notices, lease-expiry reminders 30 days ahead, assistant off.

export type AssistantMode = 'off' | 'rules' | 'ai';

export interface TenantMessagingSettings {
  assistantMode: AssistantMode;
  copilotMode: AssistantMode;
  aiModel: string;
  rentDueRemindersEnabled: boolean;
  rentDueDaysBefore: number;
  overdueNoticesEnabled: boolean;
  /** Overdue notices go out automatically only while the rent is at most this many days late; older arrears are left
   * to staff (so switching on date-based overdue detection, DATA-01, never mass-messages old arrears). */
  overdueNoticeMaxDays: number;
  leaseExpiryRemindersEnabled: boolean;
  leaseExpiryDaysBefore: number;
  maintenanceRequiresApproval: boolean;
  inspectionRequiresApproval: boolean;
  documentLinksEnabled: boolean;
  inboundMessagesPerHour: number;
  handoverMessage: string | null;
  /** Migration 221. */
  requireRecordedConsent: boolean;
  notifyTenantOnActionCompletion: boolean;
  autoOverdueReminders: boolean;
  /** Days after which conversation CONTENT is redacted (migration 228); null = keep (default). */
  conversationRetentionDays: number | null;
}

export const DEFAULT_TENANT_MESSAGING_SETTINGS: TenantMessagingSettings = {
  assistantMode: 'off',
  copilotMode: 'rules',
  aiModel: 'claude-haiku-5-5',
  rentDueRemindersEnabled: true,
  rentDueDaysBefore: 3,
  overdueNoticesEnabled: true,
  overdueNoticeMaxDays: 14,
  leaseExpiryRemindersEnabled: true,
  leaseExpiryDaysBefore: 30,
  maintenanceRequiresApproval: false,
  inspectionRequiresApproval: true,
  documentLinksEnabled: false,
  inboundMessagesPerHour: 30,
  handoverMessage: null,
  requireRecordedConsent: false,
  notifyTenantOnActionCompletion: true,
  autoOverdueReminders: false,
  conversationRetentionDays: null,
};

/** The widest windows the settings allow; the daily job fetches these and filters per organisation. */
export const MAX_RENT_DUE_DAYS_BEFORE = 14;
export const MAX_LEASE_EXPIRY_DAYS_BEFORE = 90;

interface SettingsRow {
  org_id: string;
  assistant_mode: AssistantMode;
  copilot_mode: AssistantMode;
  ai_model: string;
  rent_due_reminders_enabled: boolean;
  rent_due_days_before: number;
  overdue_notices_enabled: boolean;
  overdue_notice_max_days: number;
  lease_expiry_reminders_enabled: boolean;
  lease_expiry_days_before: number;
  maintenance_requires_approval: boolean;
  inspection_requires_approval: boolean;
  document_links_enabled: boolean;
  inbound_messages_per_hour: number;
  handover_message: string | null;
  require_recorded_consent?: boolean;
  notify_tenant_on_action_completion?: boolean;
  auto_overdue_reminders?: boolean;
  conversation_retention_days?: number | null;
}

export function mapSettingsRow(row: SettingsRow | null | undefined): TenantMessagingSettings {
  if (!row) return { ...DEFAULT_TENANT_MESSAGING_SETTINGS };
  return {
    assistantMode: row.assistant_mode,
    copilotMode: row.copilot_mode,
    aiModel: row.ai_model,
    rentDueRemindersEnabled: row.rent_due_reminders_enabled,
    rentDueDaysBefore: row.rent_due_days_before,
    overdueNoticesEnabled: row.overdue_notices_enabled,
    overdueNoticeMaxDays: row.overdue_notice_max_days,
    leaseExpiryRemindersEnabled: row.lease_expiry_reminders_enabled,
    leaseExpiryDaysBefore: row.lease_expiry_days_before,
    maintenanceRequiresApproval: row.maintenance_requires_approval,
    inspectionRequiresApproval: row.inspection_requires_approval,
    documentLinksEnabled: row.document_links_enabled,
    inboundMessagesPerHour: row.inbound_messages_per_hour,
    handoverMessage: row.handover_message,
    requireRecordedConsent: row.require_recorded_consent ?? false,
    notifyTenantOnActionCompletion: row.notify_tenant_on_action_completion ?? true,
    autoOverdueReminders: row.auto_overdue_reminders ?? false,
    conversationRetentionDays: row.conversation_retention_days ?? null,
  };
}

/** Settings for one organisation. A read error throws: callers must not guess (e.g. assume the assistant is on). */
export async function loadTenantMessagingSettings(
  client: SupabaseClient,
  orgId: string,
): Promise<TenantMessagingSettings> {
  const { data, error } = await client
    .from('tenant_messaging_settings')
    .select('*')
    .eq('org_id', orgId)
    .maybeSingle();
  if (error) throw new Error(`tenant_messaging_settings read failed: ${error.message}`);
  return mapSettingsRow(data as SettingsRow | null);
}

/** Settings for many organisations at once (daily job). Orgs without a row get the defaults. */
export async function loadTenantMessagingSettingsMap(
  client: SupabaseClient,
  orgIds: string[],
): Promise<Map<string, TenantMessagingSettings>> {
  const map = new Map<string, TenantMessagingSettings>();
  const unique = [...new Set(orgIds)];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const { data, error } = await client
      .from('tenant_messaging_settings')
      .select('*')
      .in('org_id', chunk);
    if (error) throw new Error(`tenant_messaging_settings read failed: ${error.message}`);
    for (const row of (data ?? []) as SettingsRow[]) map.set(row.org_id, mapSettingsRow(row));
  }
  for (const id of unique) if (!map.has(id)) map.set(id, { ...DEFAULT_TENANT_MESSAGING_SETTINGS });
  return map;
}

/** Whole days from `fromIso` (YYYY-MM-DD) to `toIso` (YYYY-MM-DD), both read as UTC calendar dates -- the same
 * calendar the database's current_date uses for the reminder functions. */
export function daysBetween(fromIso: string, toIso: string): number {
  const from = Date.UTC(+fromIso.slice(0, 4), +fromIso.slice(5, 7) - 1, +fromIso.slice(8, 10));
  const to = Date.UTC(+toIso.slice(0, 4), +toIso.slice(5, 7) - 1, +toIso.slice(8, 10));
  return Math.round((to - from) / 86_400_000);
}
