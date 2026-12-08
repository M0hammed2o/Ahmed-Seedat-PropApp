import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const schema = z.object({
  enabled: z.boolean(),
  dayOfMonth: z.number().int().min(1).max(28),
  requireApproval: z.boolean(),
});

/** PUT /api/v1/cemetery/statements/schedule — automatic monthly statements: on/off, day of the month, and whether a
 * manager approves each run before anything is sent (manager+; migration 214). */
export async function PUT(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_save_statement_schedule', {
    p_org_id: auth.ctx.orgId,
    p_enabled: parsed.data.enabled,
    p_day: parsed.data.dayOfMonth,
    p_require_approval: parsed.data.requireApproval,
  });
  if (error) return cemeteryDbError(error, 'Could not save the schedule.', 'statements.schedule');
  return NextResponse.json({ ok: true });
}
