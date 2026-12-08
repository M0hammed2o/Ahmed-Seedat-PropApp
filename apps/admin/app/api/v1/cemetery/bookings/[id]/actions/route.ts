import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { bookingActionSchema, sastToIso } from '@/lib/cemetery/scheduling';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/bookings/:id/actions — approve, decline, reschedule, cancel or complete (manager+). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Booking');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, bookingActionSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { supabase } = auth;
  let error: { message: string; code?: string } | null = null;
  let result: unknown = d.action;
  if (d.action === 'approve' || d.action === 'decline') {
    const r = await supabase.rpc('cemetery_decide_booking', {
      p_booking_id: id,
      p_approve: d.action === 'approve',
      p_reason: d.reason ?? null,
    });
    error = r.error;
    result = r.data;
  } else if (d.action === 'reschedule') {
    ({ error } = await supabase.rpc('cemetery_reschedule_booking', {
      p_booking_id: id,
      p_new_start: sastToIso(d.date, d.time),
      p_reason: d.reason,
    }));
  } else if (d.action === 'cancel') {
    ({ error } = await supabase.rpc('cemetery_cancel_booking', {
      p_booking_id: id,
      p_reason: d.reason,
    }));
  } else {
    ({ error } = await supabase.rpc('cemetery_complete_booking', {
      p_booking_id: id,
      p_burial_id: d.burialId ?? null,
    }));
  }
  if (error) return cemeteryDbError(error, 'Could not update the booking.', `bookings.${d.action}`);
  return NextResponse.json({ result });
}
