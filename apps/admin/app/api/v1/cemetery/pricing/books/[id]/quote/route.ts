import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { quoteSchema } from '@/lib/cemetery/pricing';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/pricing/books/:id/quote — price a selection from a book (accountant+). Computes only:
 * nothing is recorded or charged. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Price book');
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, quoteSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_price_quote', {
    p_price_book_id: id,
    p_selection: parsed.data,
  });
  if (error) return cemeteryDbError(error, 'Could not price this selection.', 'pricing.quote');
  return NextResponse.json({ quote: data });
}
