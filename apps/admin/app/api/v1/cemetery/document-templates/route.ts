import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { templateSchema } from '@/lib/cemetery/documents';

/** POST /api/v1/cemetery/document-templates — draft a new version of a rights-document template (manager+). */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, templateSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_save_template', {
    p_org_id: auth.ctx.orgId,
    p_kind: parsed.data.kind,
    p_title: parsed.data.title,
    p_body: parsed.data.body,
  });
  if (error) return cemeteryDbError(error, 'Could not save the template.', 'templates.create');
  return NextResponse.json({ template: { id: data } }, { status: 201 });
}
