import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const hhmm = z.string().regex(/^\d{2}:\d{2}$/);
const secretRef = z
  .string()
  .regex(
    /^[A-Z0-9_]{3,80}$/,
    'The NAME of a server-side secret (capitals, digits, _), never the secret itself',
  )
  .optional()
  .nullable();
const schema = z.object({
  smsProvider: z.enum(['mock', 'smsportal', 'clickatell', 'bulksms']),
  smsSenderId: z.string().trim().max(20).optional().nullable(),
  smsSecretRef: secretRef,
  whatsappProvider: z.enum(['mock', 'meta_cloud']),
  whatsappPhoneNumberId: z
    .string()
    .regex(/^\d{5,30}$/)
    .optional()
    .nullable(),
  whatsappDisplayNumber: z
    .string()
    .regex(/^\+[1-9]\d{7,14}$/)
    .optional()
    .nullable(),
  whatsappSecretRef: secretRef,
  quietHoursStart: hhmm,
  quietHoursEnd: hhmm,
  assistantEnabled: z.boolean(),
  handoverMessage: z.string().trim().max(500).optional().nullable(),
});

/** PUT /api/v1/cemetery/messaging/settings — channel providers (by reference; no credentials are stored), quiet hours
 * and the assistant switch (manager+). */
export async function PUT(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { error } = await auth.supabase.from('cemetery_messaging_settings').upsert(
    {
      org_id: auth.ctx.orgId,
      sms_provider: d.smsProvider,
      sms_sender_id: d.smsSenderId || null,
      sms_secret_ref: d.smsSecretRef || null,
      whatsapp_provider: d.whatsappProvider,
      whatsapp_phone_number_id: d.whatsappPhoneNumberId || null,
      whatsapp_display_number: d.whatsappDisplayNumber || null,
      whatsapp_secret_ref: d.whatsappSecretRef || null,
      quiet_hours_start: d.quietHoursStart,
      quiet_hours_end: d.quietHoursEnd,
      assistant_enabled: d.assistantEnabled,
      handover_message: d.handoverMessage || null,
      updated_by: auth.user.id,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'org_id' },
  );
  if (error) return cemeteryDbError(error, 'Could not save the settings.', 'messaging.settings');
  return NextResponse.json({ saved: true });
}
