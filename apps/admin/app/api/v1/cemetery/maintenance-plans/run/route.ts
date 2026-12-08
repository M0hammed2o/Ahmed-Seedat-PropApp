import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { billingRunSchema } from '@/lib/cemetery/ledger';

/** POST /api/v1/cemetery/maintenance-plans/run — bill all due maintenance plans for a month (manager+). Safe to repeat:
 * a plan is billed at most once per period. The daily job runs the current month automatically. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, billingRunSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_run_maintenance_billing', {
    p_org_id: auth.ctx.orgId,
    p_period: parsed.data.period,
  });
  if (error) return cemeteryDbError(error, 'Could not run maintenance billing.', 'maintenance.run');
  return NextResponse.json({ invoicesCreated: data });
}
