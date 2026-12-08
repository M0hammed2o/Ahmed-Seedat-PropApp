import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { issueSchema } from '@/lib/cemetery/documents';

type RouteParams = { params: Promise<{ id: string }> };

/** GET /api/v1/cemetery/sales/:id/rights-documents — what still blocks a final document (accountant+). */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Sale');
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const { data, error } = await auth.supabase.rpc('cemetery_final_document_blockers', {
    p_sale_id: id,
  });
  if (error) return cemeteryDbError(error, 'Could not check the requirements.', 'rights.blockers');
  return NextResponse.json({ finalBlockers: data ?? [] });
}

/** POST /api/v1/cemetery/sales/:id/rights-documents — issue a provisional or final burial-rights document
 * (manager+). Final documents are refused until the organisation's confirmed rules are met. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Sale');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, issueSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_issue_rights_document', {
    p_sale_id: id,
    p_kind: parsed.data.kind,
  });
  if (error) return cemeteryDbError(error, 'Could not issue the document.', 'rights.issue');
  return NextResponse.json({ document: data }, { status: 201 });
}
