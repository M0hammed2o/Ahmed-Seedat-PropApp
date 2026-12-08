import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { verifySchema } from '@/lib/cemetery/documents';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/documents/:id/verify — record a verification decision (manager+; not the uploader). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Document');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, verifySchema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_verify_document', {
    p_document_id: id,
    p_verified: parsed.data.verified,
    p_note: parsed.data.note,
  });
  if (error)
    return cemeteryDbError(error, 'Could not record the verification.', 'documents.verify');
  return NextResponse.json({ verified: parsed.data.verified });
}
