import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { transferRequestSchema } from '@/lib/cemetery/customers';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/sales/:id/transfers — request a transfer of the grave's rights to another holder (manager+).
 * It takes effect only when a different manager-level user approves it. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Sale');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, transferRequestSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } = await auth.supabase.rpc('cemetery_request_transfer', {
    p_sale_id: id,
    p_to_purchaser_id: d.toPurchaserId,
    p_reason: d.reason,
    p_effective_date: d.effectiveDate ?? null,
    p_notes: d.notes,
  });
  if (error) return cemeteryDbError(error, 'Could not request the transfer.', 'transfers.request');
  return NextResponse.json({ transfer: { id: data } }, { status: 201 });
}
