import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { rightsRulesSchema } from '@/lib/cemetery/documents';

/** PUT /api/v1/cemetery/rights-rules — the organisation's own rules for FINAL rights documents (manager+). Confirming
 * them requires a reference to their source; no final document is issued before they are confirmed. */
export async function PUT(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, rightsRulesSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { error } = await auth.supabase.rpc('cemetery_set_rights_rules', {
    p_org_id: auth.ctx.orgId,
    p_final_requires_full_payment: d.finalRequiresFullPayment,
    p_final_required_documents: d.finalRequiredDocuments,
    p_final_requires_burial: d.finalRequiresBurial,
    p_confirm: d.confirm,
    p_rules_reference: d.rulesReference,
  });
  if (error) return cemeteryDbError(error, 'Could not save the rules.', 'rights.rules');
  return NextResponse.json({ saved: true });
}
