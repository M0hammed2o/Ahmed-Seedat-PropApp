import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const schema = z.object({
  cleared: z.boolean(),
  reference: z
    .string()
    .trim()
    .max(300)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null)),
});

/** PUT /api/v1/cemetery/pricing/credit-clearance — record (or withdraw) the organisation's legal clearance to charge
 * fees or interest on instalment plans (manager+; reference required; who and when are recorded). */
export async function PUT(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_set_credit_fee_clearance', {
    p_org_id: auth.ctx.orgId,
    p_cleared: parsed.data.cleared,
    p_reference: parsed.data.reference,
  });
  if (error)
    return cemeteryDbError(error, 'Could not record the clearance.', 'pricing.credit-clearance');
  return NextResponse.json({ saved: true });
}
