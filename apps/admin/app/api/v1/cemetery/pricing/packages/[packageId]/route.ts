import { NextResponse, type NextRequest } from 'next/server';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

type RouteParams = { params: Promise<{ packageId: string }> };

/** DELETE /api/v1/cemetery/pricing/packages/:packageId — remove a package (and its lines) from a draft (manager+). */
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  const { packageId } = await params;
  if (!UUID.test(packageId)) return cemeteryNotFound('Package');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { data, error } = await auth.supabase
    .from('cemetery_packages')
    .delete()
    .eq('id', packageId)
    .select('id')
    .maybeSingle();
  if (error)
    return cemeteryDbError(error, 'Could not remove the package.', 'pricing.packages.delete');
  if (!data) return cemeteryNotFound('Package');
  return new NextResponse(null, { status: 204 });
}
