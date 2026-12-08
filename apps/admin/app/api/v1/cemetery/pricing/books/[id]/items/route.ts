import { NextResponse, type NextRequest } from 'next/server';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { priceItemRow, priceItemSchema } from '@/lib/cemetery/pricing';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/pricing/books/:id/items — add an item to a draft price book (manager+). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Price book');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, priceItemSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase
    .from('cemetery_price_items')
    .insert({ org_id: auth.ctx.orgId, price_book_id: id, ...priceItemRow(parsed.data) })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505')
      return jsonError(
        409,
        'duplicate_code',
        'This price book already has an item with that code.',
      );
    if (error.code === '23503') return cemeteryNotFound('Price book');
    return cemeteryDbError(error, 'Could not add the item.', 'pricing.items.create');
  }
  return NextResponse.json({ item: data }, { status: 201 });
}
