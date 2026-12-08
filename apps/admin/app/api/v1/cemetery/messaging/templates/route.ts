import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const schema = z.object({
  key: z.enum([
    'payment_reminder',
    'booking_reminder',
    'remembrance',
    'post_burial_survey',
    'birthday',
  ]),
  channel: z.enum(['sms', 'whatsapp']),
  language: z.enum(['en', 'zu']),
  body: z.string().trim().min(1).max(1600),
  whatsappTemplateName: z
    .string()
    .regex(/^[a-z0-9_]{1,512}$/)
    .optional()
    .nullable(),
  active: z.boolean().default(true),
});

const PURPOSE: Record<z.infer<typeof schema>['key'], string> = {
  payment_reminder: 'reminders',
  booking_reminder: 'transactional',
  remembrance: 'remembrance',
  post_burial_survey: 'surveys',
  birthday: 'birthday',
};

/** PUT /api/v1/cemetery/messaging/templates — the organisation's own wording for a scheduled message (manager+). The
 * purpose (and so the consent rule) follows from the message type and cannot be changed. */
export async function PUT(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { error } = await auth.supabase.from('cemetery_message_templates').upsert(
    {
      org_id: auth.ctx.orgId,
      key: d.key,
      channel: d.channel,
      language: d.language,
      purpose: PURPOSE[d.key],
      body: d.body,
      whatsapp_template_name: d.whatsappTemplateName || null,
      active: d.active,
      updated_by: auth.user.id,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'org_id,key,channel,language' },
  );
  if (error) return cemeteryDbError(error, 'Could not save the template.', 'messaging.templates');
  return NextResponse.json({ saved: true });
}
