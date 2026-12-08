import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { consentSchema } from '@/lib/cemetery/customers';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/purchasers/:id/consents — record a consent decision for the holder or one of their family
 * members (manager+). The ledger is append-only; the latest decision per channel and purpose applies. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Rights holder');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, consentSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { supabase, ctx, user } = auth;

  if (d.personId) {
    // The person must belong to this holder (RLS already limits it to the caller's organisation).
    const { data: person } = await supabase
      .from('cemetery_people')
      .select('id')
      .eq('id', d.personId)
      .eq('purchaser_id', id)
      .maybeSingle();
    if (!person) return cemeteryNotFound('Person');
  }
  const { data, error } = await supabase
    .from('cemetery_consents')
    .insert({
      org_id: ctx.orgId,
      purchaser_id: d.personId ? null : id,
      person_id: d.personId ?? null,
      channel: d.channel,
      purpose: d.purpose,
      granted: d.granted,
      source: d.source,
      evidence: d.evidence,
      recorded_by: user.id,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23503') return cemeteryNotFound('Rights holder');
    return cemeteryDbError(error, 'Could not record the consent.', 'consents.create');
  }
  return NextResponse.json({ consent: data }, { status: 201 });
}
