import { NextResponse, type NextRequest } from 'next/server';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { scheduleSettingsSchema } from '@/lib/cemetery/scheduling';

/** PUT /api/v1/cemetery/schedule/settings — booking settings and weekly operating hours for one cemetery (manager+).
 * Weekdays left out of `hours` take no burials (exceptions handle holidays). */
export async function PUT(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, scheduleSettingsSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { supabase, ctx, user } = auth;
  const { data: cem } = await supabase
    .from('cemeteries')
    .select('id')
    .eq('id', d.cemeteryId)
    .maybeSingle();
  if (!cem) return jsonError(404, 'not_found', 'Cemetery not found.');

  const { error } = await supabase.from('cemetery_schedule_settings').upsert(
    {
      cemetery_id: d.cemeteryId,
      org_id: ctx.orgId,
      scheduling_mode: d.schedulingMode,
      slot_minutes: d.slotMinutes,
      min_notice_hours: d.minNoticeHours,
      max_advance_days: d.maxAdvanceDays,
      auto_tasks: d.autoTasks,
      updated_by: user.id,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'cemetery_id' },
  );
  if (error) return cemeteryDbError(error, 'Could not save the settings.', 'schedule.settings');

  const keep = d.hours.map((h) => h.weekday);
  const del = supabase.from('cemetery_operating_hours').delete().eq('cemetery_id', d.cemeteryId);
  const { error: dErr } = keep.length
    ? await del.not('weekday', 'in', `(${keep.join(',')})`)
    : await del;
  if (dErr) return cemeteryDbError(dErr, 'Could not save the hours.', 'schedule.hours.delete');
  if (d.hours.length) {
    const { error: hErr } = await supabase.from('cemetery_operating_hours').upsert(
      d.hours.map((h) => ({
        org_id: ctx.orgId,
        cemetery_id: d.cemeteryId,
        weekday: h.weekday,
        opens: h.opens,
        closes: h.closes,
        capacity_per_slot: h.capacity,
      })),
      { onConflict: 'cemetery_id,weekday' },
    );
    if (hErr) return cemeteryDbError(hErr, 'Could not save the hours.', 'schedule.hours');
  }
  return NextResponse.json({ saved: true });
}
