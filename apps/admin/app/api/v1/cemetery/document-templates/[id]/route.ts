import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { approveTemplateSchema, templateUpdateSchema } from '@/lib/cemetery/documents';

type RouteParams = { params: Promise<{ id: string }> };

/** PATCH /api/v1/cemetery/document-templates/:id — edit a DRAFT template's wording (manager+). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Template');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, templateUpdateSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase
    .from('cemetery_document_templates')
    .update({ title: parsed.data.title, body: parsed.data.body })
    .eq('id', id)
    .select('id')
    .maybeSingle();
  if (error) return cemeteryDbError(error, 'Could not save the template.', 'templates.update');
  if (!data) return cemeteryNotFound('Draft template');
  return NextResponse.json({ template: data });
}

/** POST /api/v1/cemetery/document-templates/:id — approve a draft, recording who approved the wording (manager+). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Template');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, approveTemplateSchema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_approve_template', {
    p_template_id: id,
    p_approval_reference: parsed.data.approvalReference,
  });
  if (error) return cemeteryDbError(error, 'Could not approve the template.', 'templates.approve');
  return NextResponse.json({ approved: true });
}
