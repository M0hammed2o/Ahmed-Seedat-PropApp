import { NextResponse, type NextRequest } from 'next/server';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { agreementPaperworkSchema, apiError, rpcErrorResponse } from '@/lib/occupancy';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/leases/:id/paperwork (TD-99, migration 238) -- records that the signed lease for a
 *  rental agreement is now on file: a lease document of the agreement, or a note saying where the
 *  signed copy is kept. Covers every unit of the agreement; billing is unaffected. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError(401, 'unauthenticated', 'Sign in required.');
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
  const parsed = agreementPaperworkSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(
      400,
      'validation_failed',
      'Check the highlighted fields.',
      parsed.error.flatten().fieldErrors,
    );
  }
  const { data: lease } = await supabase.from('leases').select('id').eq('id', id).maybeSingle();
  if (!lease) return apiError(404, 'not_found', 'Agreement not found.');
  const { error } = await supabase.rpc('record_rental_agreement_paperwork', {
    p_lease_id: id,
    p_lease_document_id: parsed.data.leaseDocumentId ?? null,
    p_note: parsed.data.note ?? null,
  });
  if (error) return rpcErrorResponse(error, 'Could not record the paperwork.', 'leases.paperwork');
  return NextResponse.json({ recorded: true });
}
