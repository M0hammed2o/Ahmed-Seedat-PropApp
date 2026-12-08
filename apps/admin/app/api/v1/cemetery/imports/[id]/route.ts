import { NextResponse, type NextRequest } from 'next/server';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

type RouteParams = { params: Promise<{ id: string }> };

/** DELETE /api/v1/cemetery/imports/:id — roll back a holders or graves batch while nothing has used its records
 * (manager+). Imported sale history cannot be rolled back. */
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Import');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { data, error } = await auth.supabase.rpc('cemetery_rollback_import', { p_batch_id: id });
  if (error) return cemeteryDbError(error, 'Could not roll back the import.', 'imports.rollback');
  return NextResponse.json({ result: data });
}
