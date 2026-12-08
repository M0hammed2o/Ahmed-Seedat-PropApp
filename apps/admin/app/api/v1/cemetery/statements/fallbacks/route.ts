import { NextResponse } from 'next/server';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

/** POST /api/v1/cemetery/statements/fallbacks — give every statement whose message ended failed or blocked one
 * alternative channel now (manager+; the daily job does the same). */
export async function POST() {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { data, error } = await auth.supabase.rpc('cemetery_queue_statement_fallbacks', {
    p_org_id: auth.ctx.orgId,
  });
  if (error)
    return cemeteryDbError(error, 'Could not queue the fallbacks.', 'statements.fallbacks');
  return NextResponse.json({ result: data });
}
