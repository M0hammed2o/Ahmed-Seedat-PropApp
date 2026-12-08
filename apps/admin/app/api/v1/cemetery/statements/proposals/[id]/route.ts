import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const schema = z.object({ approve: z.boolean(), note: z.string().trim().min(1).max(500) });

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/statements/proposals/:id — approve (produce and send) or reject a scheduled statement run
 * (manager+; migration 214). A reason is required; the decision is final and audited. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) {
    return NextResponse.json(
      { error: { code: 'not_found', message: 'Not found.' } },
      { status: 404 },
    );
  }
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_decide_statement_proposal', {
    p_proposal_id: id,
    p_approve: parsed.data.approve,
    p_note: parsed.data.note,
  });
  if (error) return cemeteryDbError(error, 'Could not record the decision.', 'statements.proposal');
  return NextResponse.json({ result: data });
}
