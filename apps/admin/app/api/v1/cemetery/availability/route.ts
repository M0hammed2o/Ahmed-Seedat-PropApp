import { NextResponse, type NextRequest } from 'next/server';
import { requireCemeteryApi, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

/** GET /api/v1/cemetery/availability?cemeteryId=&date= — open start times with remaining places (accountant+). */
export async function GET(request: NextRequest) {
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const sp = request.nextUrl.searchParams;
  const cemeteryId = sp.get('cemeteryId') ?? '';
  const date = sp.get('date') ?? '';
  if (!UUID.test(cemeteryId) || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return NextResponse.json({ slots: [] });
  // Only the caller's own cemetery: the function is definer-rights, so check visibility first (RLS).
  const { data: cem } = await auth.supabase
    .from('cemeteries')
    .select('id')
    .eq('id', cemeteryId)
    .maybeSingle();
  if (!cem) return NextResponse.json({ slots: [] });
  const { data, error } = await auth.supabase.rpc('cemetery_available_slots', {
    p_cemetery_id: cemeteryId,
    p_date: date,
  });
  if (error) return cemeteryDbError(error, 'Could not load availability.', 'availability');
  return NextResponse.json({ slots: data ?? [] });
}
