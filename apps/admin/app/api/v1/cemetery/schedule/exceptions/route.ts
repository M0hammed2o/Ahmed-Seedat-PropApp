import { NextResponse, type NextRequest } from 'next/server';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { exceptionSchema } from '@/lib/cemetery/scheduling';

/** POST /api/v1/cemetery/schedule/exceptions — close a day or change its hours (manager+). Existing bookings on that
 * day are not moved automatically; staff reschedule them. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, exceptionSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { error } = await auth.supabase.from('cemetery_schedule_exceptions').upsert(
    {
      org_id: auth.ctx.orgId,
      cemetery_id: d.cemeteryId,
      on_date: d.onDate,
      closed: d.closed,
      opens: d.closed ? null : d.opens,
      closes: d.closed ? null : d.closes,
      capacity_per_slot: d.closed ? null : (d.capacity ?? null),
      reason: d.reason,
    },
    { onConflict: 'cemetery_id,on_date' },
  );
  if (error) {
    if (error.code === '23503') return jsonError(404, 'not_found', 'Cemetery not found.');
    return cemeteryDbError(error, 'Could not save the exception.', 'schedule.exceptions');
  }
  return NextResponse.json({ saved: true }, { status: 201 });
}

/** DELETE /api/v1/cemetery/schedule/exceptions?id= — remove an exception (manager+). */
export async function DELETE(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const id = request.nextUrl.searchParams.get('id') ?? '';
  if (!UUID.test(id)) return jsonError(404, 'not_found', 'Exception not found.');
  const { error } = await auth.supabase.from('cemetery_schedule_exceptions').delete().eq('id', id);
  if (error)
    return cemeteryDbError(error, 'Could not remove the exception.', 'schedule.exceptions.delete');
  return new NextResponse(null, { status: 204 });
}
