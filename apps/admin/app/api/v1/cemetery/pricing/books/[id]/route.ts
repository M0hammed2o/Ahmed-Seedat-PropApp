import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { loadPriceBook, priceBookUpdateSchema } from '@/lib/cemetery/pricing';

type RouteParams = { params: Promise<{ id: string }> };

/** GET /api/v1/cemetery/pricing/books/:id — a price book with its items and packages (accountant+). */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Price book');
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const detail = await loadPriceBook(auth.supabase, id);
  if (!detail) return cemeteryNotFound('Price book');
  return NextResponse.json(detail);
}

/** PATCH /api/v1/cemetery/pricing/books/:id — edit a draft's name, dates and notes, or close an active book by moving
 * its end date earlier (manager+). The database refuses anything else. */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Price book');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, priceBookUpdateSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const patch: Record<string, unknown> = {};
  if (d.name !== undefined) patch.name = d.name;
  if (d.validFrom !== undefined) patch.valid_from = d.validFrom;
  if (d.validTo !== undefined) patch.valid_to = d.validTo;
  if (d.notes) patch.notes = d.notes;
  const { data, error } = await auth.supabase
    .from('cemetery_price_books')
    .update(patch)
    .eq('id', id)
    .select('id')
    .maybeSingle();
  if (error)
    return cemeteryDbError(error, 'Could not update the price book.', 'pricing.books.update');
  if (!data) return cemeteryNotFound('Price book');
  return NextResponse.json({ book: data });
}
