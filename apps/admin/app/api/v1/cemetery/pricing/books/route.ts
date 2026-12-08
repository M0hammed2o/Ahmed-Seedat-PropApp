import { NextResponse, type NextRequest } from 'next/server';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { loadPriceBooks, priceBookCreateSchema } from '@/lib/cemetery/pricing';

/** GET /api/v1/cemetery/pricing/books?cemeteryId= — price books, newest first (accountant+). */
export async function GET(request: NextRequest) {
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const cemeteryId = request.nextUrl.searchParams.get('cemeteryId') ?? undefined;
  if (cemeteryId && !UUID.test(cemeteryId)) return NextResponse.json({ books: [] });
  return NextResponse.json({ books: await loadPriceBooks(auth.supabase, cemeteryId) });
}

/** POST /api/v1/cemetery/pricing/books — create a draft price book for a cemetery (manager+). */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, priceBookCreateSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } = await auth.supabase
    .from('cemetery_price_books')
    .insert({
      org_id: auth.ctx.orgId,
      cemetery_id: d.cemeteryId,
      name: d.name,
      valid_from: d.validFrom,
      notes: d.notes,
      created_by: auth.user.id,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505')
      return jsonError(
        409,
        'duplicate_name',
        'This cemetery already has a price book with that name.',
      );
    if (error.code === '23503') return jsonError(404, 'not_found', 'Cemetery not found.');
    return cemeteryDbError(error, 'Could not create the price book.', 'pricing.books.create');
  }
  return NextResponse.json({ book: data }, { status: 201 });
}
