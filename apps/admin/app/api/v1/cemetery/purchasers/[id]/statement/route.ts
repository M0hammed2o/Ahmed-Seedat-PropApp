import { NextResponse, type NextRequest } from 'next/server';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

type RouteParams = { params: Promise<{ id: string }> };
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** GET /api/v1/cemetery/purchasers/:id/statement?from=&to= — opening balance, invoices, credit notes and payments,
 * closing balance (accountant+). */
export async function GET(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Rights holder');
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const sp = request.nextUrl.searchParams;
  const to = ISO.test(sp.get('to') ?? '')
    ? (sp.get('to') as string)
    : new Date().toISOString().slice(0, 10);
  const from = ISO.test(sp.get('from') ?? '')
    ? (sp.get('from') as string)
    : `${to.slice(0, 4)}-01-01`;
  const { data, error } = await auth.supabase.rpc('cemetery_statement', {
    p_purchaser_id: id,
    p_from: from,
    p_to: to,
  });
  if (error) return cemeteryDbError(error, 'Could not build the statement.', 'statement');
  return NextResponse.json({ statement: data });
}
