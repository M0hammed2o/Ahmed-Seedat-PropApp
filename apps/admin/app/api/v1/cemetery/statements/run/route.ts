import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { runStatementsSchema } from '@/lib/cemetery/statements';

/** POST /api/v1/cemetery/statements/run — produce and queue the monthly statements for an ended month (manager+).
 * `dryRun` (default true) only counts who would get one and on which channel. Re-running never duplicates. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, runStatementsSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_run_statements', {
    p_org_id: auth.ctx.orgId,
    p_period: `${parsed.data.month}-01`,
    p_dry_run: parsed.data.dryRun,
  });
  if (error) return cemeteryDbError(error, 'Could not produce the statements.', 'statements.run');
  return NextResponse.json({ summary: data });
}
