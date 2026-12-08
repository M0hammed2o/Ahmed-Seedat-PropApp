import { NextResponse, type NextRequest } from 'next/server';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { createProtectedSignedUrl } from '@/lib/protectedStorage';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError } from '@/lib/smartUtility/http';

type RouteParams = { params: Promise<{ id: string }> };

/** GET /api/v1/cemetery/documents/:id — redirect to a short-lived signed URL (accountant+). The row is read with the
 * caller's own session first (RLS decides visibility); the path must sit inside the row's organisation folder. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Document');
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const { data: doc } = await auth.supabase
    .from('cemetery_documents')
    .select('org_id, storage_path')
    .eq('id', id)
    .maybeSingle();
  if (!doc) return cemeteryNotFound('Document');
  const signed = await createProtectedSignedUrl(getServiceRoleClient(), {
    orgId: doc.org_id,
    storagePath: doc.storage_path,
    expiresInSeconds: 120,
  });
  if (!signed.ok) return jsonError(500, 'document_unavailable', 'The file could not be opened.');
  return NextResponse.redirect(signed.value, 302);
}
