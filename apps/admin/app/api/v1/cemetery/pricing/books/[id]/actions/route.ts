import { NextResponse, type NextRequest } from 'next/server';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { priceBookActionSchema } from '@/lib/cemetery/pricing';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/pricing/books/:id/actions — activate, retire, withdraw (a not-yet-started active book back to
 * draft) or copy into a new draft (manager+). All lifecycle rules are enforced by migration 191. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Price book');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, priceBookActionSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { supabase } = auth;

  if (d.action === 'activate' || d.action === 'retire') {
    const fn =
      d.action === 'activate' ? 'cemetery_activate_price_book' : 'cemetery_retire_price_book';
    const { data, error } = await supabase.rpc(fn, { p_book_id: id });
    if (error)
      return cemeteryDbError(error, `Could not ${d.action} the price book.`, `pricing.${d.action}`);
    return NextResponse.json({ result: data });
  }
  if (d.action === 'withdraw') {
    const { data, error } = await supabase
      .from('cemetery_price_books')
      .update({ status: 'draft' })
      .eq('id', id)
      .select('id, status')
      .maybeSingle();
    if (error)
      return cemeteryDbError(error, 'Could not withdraw the price book.', 'pricing.withdraw');
    if (!data) return cemeteryNotFound('Price book');
    return NextResponse.json({ result: data });
  }
  const { data, error } = await supabase.rpc('cemetery_copy_price_book', {
    p_book_id: id,
    p_name: d.name,
    p_valid_from: d.validFrom,
  });
  if (error) {
    if (error.code === '23505')
      return jsonError(
        409,
        'duplicate_name',
        'This cemetery already has a price book with that name.',
      );
    return cemeteryDbError(error, 'Could not copy the price book.', 'pricing.copy');
  }
  return NextResponse.json({ book: { id: data } }, { status: 201 });
}
