import { NextResponse, type NextRequest } from 'next/server';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { priceItemRow, priceItemSchema } from '@/lib/cemetery/pricing';

type RouteParams = { params: Promise<{ itemId: string }> };

/** PUT /api/v1/cemetery/pricing/items/:itemId — replace a draft item's fields (manager+). */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  const { itemId } = await params;
  if (!UUID.test(itemId)) return cemeteryNotFound('Item');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, priceItemSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase
    .from('cemetery_price_items')
    .update(priceItemRow(parsed.data))
    .eq('id', itemId)
    .select('id')
    .maybeSingle();
  if (error) {
    if (error.code === '23505')
      return jsonError(
        409,
        'duplicate_code',
        'This price book already has an item with that code.',
      );
    return cemeteryDbError(error, 'Could not update the item.', 'pricing.items.update');
  }
  if (!data) return cemeteryNotFound('Item');
  return NextResponse.json({ item: data });
}

/** DELETE /api/v1/cemetery/pricing/items/:itemId — remove an item from a draft (manager+). Refused while a package
 * uses it, and for active or retired books. */
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  const { itemId } = await params;
  if (!UUID.test(itemId)) return cemeteryNotFound('Item');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { data, error } = await auth.supabase
    .from('cemetery_price_items')
    .delete()
    .eq('id', itemId)
    .select('id')
    .maybeSingle();
  if (error) {
    if (error.code === '23503')
      return jsonError(
        409,
        'in_use',
        'A package uses this item. Remove it from the package first.',
      );
    return cemeteryDbError(error, 'Could not remove the item.', 'pricing.items.delete');
  }
  if (!data) return cemeteryNotFound('Item');
  return new NextResponse(null, { status: 204 });
}
