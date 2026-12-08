import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { loadTenantMessagingSettings, mapSettingsRow } from '@/lib/tenantMessagingSettings';
import { requireOrgRole } from '@/lib/portfolio';
import { errorResponse, readJson, requireUser } from '@/lib/tenantMessagingRoutes';

type RouteParams = { params: Promise<{ orgId: string }> };

/** GET /api/v1/organizations/:orgId/tenant-messaging-settings -- any org member (defaults when none saved). */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { orgId } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  if (!(await requireOrgRole(auth.supabase, orgId, 'viewer'))) {
    return NextResponse.json(
      { error: { code: 'not_found', message: 'Organisation not found.' } },
      { status: 404 },
    );
  }
  try {
    return NextResponse.json({
      settings: await loadTenantMessagingSettings(auth.supabase, orgId),
    });
  } catch (err) {
    return errorResponse(err, 'tenantMessagingSettings.get');
  }
}

const mode = z.enum(['off', 'rules', 'ai']);
const tenantMessagingSettingsSchema = z
  .object({
    assistantMode: mode,
    copilotMode: mode,
    aiModel: z.enum(['claude-haiku-5-5', 'claude-sonnet-5-5']),
    rentDueRemindersEnabled: z.boolean(),
    rentDueDaysBefore: z.number().int().min(1).max(14),
    overdueNoticesEnabled: z.boolean(),
    overdueNoticeMaxDays: z.number().int().min(1).max(90),
    leaseExpiryRemindersEnabled: z.boolean(),
    leaseExpiryDaysBefore: z.number().int().min(7).max(90),
    maintenanceRequiresApproval: z.boolean(),
    inspectionRequiresApproval: z.boolean(),
    documentLinksEnabled: z.boolean(),
    inboundMessagesPerHour: z.number().int().min(5).max(200),
    handoverMessage: z.string().trim().max(500).nullable(),
    requireRecordedConsent: z.boolean(),
    notifyTenantOnActionCompletion: z.boolean(),
    autoOverdueReminders: z.boolean(),
    // Optional (migration 228): null keeps conversation content indefinitely, which is the default.
    conversationRetentionDays: z.number().int().min(30).max(3650).nullable(),
  })
  .partial()
  .strict();

const COLUMN: Record<string, string> = {
  assistantMode: 'assistant_mode',
  copilotMode: 'copilot_mode',
  aiModel: 'ai_model',
  rentDueRemindersEnabled: 'rent_due_reminders_enabled',
  rentDueDaysBefore: 'rent_due_days_before',
  overdueNoticesEnabled: 'overdue_notices_enabled',
  overdueNoticeMaxDays: 'overdue_notice_max_days',
  leaseExpiryRemindersEnabled: 'lease_expiry_reminders_enabled',
  leaseExpiryDaysBefore: 'lease_expiry_days_before',
  maintenanceRequiresApproval: 'maintenance_requires_approval',
  inspectionRequiresApproval: 'inspection_requires_approval',
  documentLinksEnabled: 'document_links_enabled',
  inboundMessagesPerHour: 'inbound_messages_per_hour',
  handoverMessage: 'handover_message',
  requireRecordedConsent: 'require_recorded_consent',
  notifyTenantOnActionCompletion: 'notify_tenant_on_action_completion',
  autoOverdueReminders: 'auto_overdue_reminders',
  conversationRetentionDays: 'conversation_retention_days',
};

/** PUT /api/v1/organizations/:orgId/tenant-messaging-settings -- manager+ (checked again in the database). */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  const { orgId } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const parsed = tenantMessagingSettingsSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'validation_failed',
          message: 'Check the settings values.',
          field_errors: parsed.error.flatten().fieldErrors,
        },
      },
      { status: 400 },
    );
  }
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    // null handover message = clear it ('' is turned into null by the database function).
    payload[COLUMN[key]!] = value ?? '';
  }
  const { data, error } = await auth.supabase.rpc('upsert_tenant_messaging_settings', {
    p_org_id: orgId,
    p_settings: payload,
  });
  if (error) {
    if (error.code === '42501') {
      return NextResponse.json(
        { error: { code: 'forbidden', message: 'Only managers can change these settings.' } },
        { status: 403 },
      );
    }
    return errorResponse(new Error(error.message), 'tenantMessagingSettings.put');
  }
  return NextResponse.json({ settings: mapSettingsRow(data) });
}
