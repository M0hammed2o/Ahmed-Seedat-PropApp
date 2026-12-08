import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID, cemeteryNotFound } from '@/lib/cemetery/http';
import { cemeteryDbError, registerCemeteryErrorCodes } from '@/lib/cemetery/errors';
import { handleEnquirySchema } from '@/lib/cemetery/publicSite';

registerCemeteryErrorCodes({
  cemetery_enquiry_finished: 409,
  cemetery_enquiry_invalid: 400,
});

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/enquiries/:id — move a website enquiry or reservation request on (manager+; audited). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Enquiry');
  const parsed = await parseJson(request, handleEnquirySchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_handle_enquiry', {
    p_enquiry_id: id,
    p_status: parsed.data.status,
    p_note: parsed.data.note ?? null,
    p_purchaser_id: parsed.data.purchaserId ?? null,
  });
  if (error) return cemeteryDbError(error, 'Could not update the enquiry.', 'enquiries.handle');
  return NextResponse.json({ enquiry: { id: data.id, status: data.status } });
}
