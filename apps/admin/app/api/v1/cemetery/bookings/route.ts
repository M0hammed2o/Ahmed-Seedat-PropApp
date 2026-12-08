import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { normalizePhoneToE164 } from '@/lib/phone';
import { bookingCreateSchema, loadBookings, sastToIso } from '@/lib/cemetery/scheduling';

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** GET /api/v1/cemetery/bookings?cemeteryId=&from=&to= — bookings starting in [from, to) (SAST dates; accountant+). */
export async function GET(request: NextRequest) {
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const sp = request.nextUrl.searchParams;
  const cemeteryId = sp.get('cemeteryId') ?? '';
  const from = sp.get('from') ?? '';
  const to = sp.get('to') ?? '';
  if (!UUID.test(cemeteryId) || !ISO.test(from) || !ISO.test(to))
    return NextResponse.json({ bookings: [] });
  const bookings = await loadBookings(
    auth.supabase,
    cemeteryId,
    sastToIso(from, '00:00'),
    sastToIso(to, '00:00'),
  );
  return NextResponse.json({ bookings });
}

/** POST /api/v1/cemetery/bookings — staff booking (manager+): confirmed at once; urgent bookings may fall outside the
 * normal hours and notice. The database refuses full slots, closed days and grave / crew clashes. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, bookingCreateSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const hasSelection = Boolean(
    d.selection && d.selection.items.length + d.selection.packages.length > 0,
  );
  const { data, error } = await auth.supabase.rpc('cemetery_create_booking', {
    p_cemetery_id: d.cemeteryId,
    p_starts_at: sastToIso(d.date, d.time),
    p_deceased_name: d.deceasedName,
    p_contact_name: d.contactName,
    p_source: 'staff',
    p_contact_phone: d.contactPhone ? normalizePhoneToE164(d.contactPhone) : null,
    p_site_id: d.siteId ?? null,
    p_sale_id: d.saleId ?? null,
    p_purchaser_id: d.purchaserId ?? null,
    p_date_of_death: d.dateOfDeath ?? null,
    p_funeral_undertaker: d.funeralUndertaker,
    p_urgent: d.urgent,
    p_urgent_reason: d.urgentReason,
    p_price_book_id: hasSelection ? (d.priceBookId ?? null) : null,
    p_price_selection: hasSelection ? d.selection : null,
    p_notes: d.notes,
    p_resource_ids: d.resourceIds?.length ? d.resourceIds : null,
    p_idempotency_key: d.idempotencyKey ?? null,
    p_duration_minutes: d.durationMinutes ?? null,
  });
  if (error) return cemeteryDbError(error, 'Could not create the booking.', 'bookings.create');
  return NextResponse.json({ booking: data }, { status: 201 });
}
