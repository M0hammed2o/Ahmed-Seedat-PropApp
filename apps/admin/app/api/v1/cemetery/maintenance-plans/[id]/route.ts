import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

type RouteParams = { params: Promise<{ id: string }> };
const schema = z.object({ status: z.enum(['active', 'suspended', 'ended']) });

/** PATCH /api/v1/cemetery/maintenance-plans/:id — suspend, resume or end a maintenance plan (manager+). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Plan');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_set_maintenance_plan_status', {
    p_plan_id: id,
    p_status: parsed.data.status,
  });
  if (error) return cemeteryDbError(error, 'Could not update the plan.', 'maintenance.status');
  return NextResponse.json({ result: parsed.data.status });
}
