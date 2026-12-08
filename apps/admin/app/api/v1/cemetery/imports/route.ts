import { NextResponse, type NextRequest } from 'next/server';
import { MAX_UPLOAD_FILE_BYTES, oversizedUploadResponse } from '@/lib/uploadLimits';
import { createHash } from 'node:crypto';
import { jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { previewImport, type ImportKind } from '@/lib/cemetery/recordImport';

const MAX_BYTES = MAX_UPLOAD_FILE_BYTES; // TD-116: what Next delivers through proxy.ts

/** POST /api/v1/cemetery/imports — preview or commit a CSV import (multipart: file, kind = holders | graves | sales,
 * cemeteryId for graves and sales, commit = "true" to write). Preview writes nothing; commit is all-or-nothing and
 * refused while the preview shows errors. Manager+. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  let form: FormData;
  try {
    const oversized = oversizedUploadResponse(request);
    if (oversized) return oversized;
    form = await request.formData();
  } catch {
    return jsonError(400, 'invalid_form', 'Send the file as multipart form data.');
  }
  const file = form.get('file');
  const kind = String(form.get('kind') ?? '') as ImportKind;
  const cemeteryId = String(form.get('cemeteryId') ?? '');
  const commit = form.get('commit') === 'true';
  if (!(file instanceof File)) return jsonError(400, 'file_required', 'Choose a CSV file.');
  if (!['holders', 'graves', 'sales'].includes(kind))
    return jsonError(400, 'kind_required', 'Choose what the file contains.');
  if (kind !== 'holders' && !UUID.test(cemeteryId))
    return jsonError(400, 'cemetery_required', 'Choose the cemetery.');
  if (file.size === 0 || file.size > MAX_BYTES)
    return jsonError(400, 'file_too_large', 'CSV files must be smaller than 10 MB.');
  const bytes = Buffer.from(await file.arrayBuffer());
  const text = bytes.toString('utf8');
  if (text.includes('\u0000'))
    return jsonError(400, 'not_text', 'Save the sheet as CSV first (File → Save as → CSV).');
  const preview = previewImport(kind, text);
  if (!commit)
    return NextResponse.json({
      preview: { ...preview, rows: preview.rows.slice(0, 50), rowCount: preview.rows.length },
    });
  if (preview.errors.length)
    return jsonError(400, 'preview_has_errors', 'Fix the rows listed in the preview first.', {
      errors: preview.errors.slice(0, 100),
    });
  if (preview.rows.length === 0)
    return jsonError(400, 'no_rows', 'The file has no rows to import.');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const { supabase, ctx } = auth;
  const { data, error } =
    kind === 'holders'
      ? await supabase.rpc('cemetery_import_holders', {
          p_org_id: ctx.orgId,
          p_file_name: file.name.slice(0, 255),
          p_file_sha256: sha,
          p_rows: preview.rows,
        })
      : await supabase.rpc(kind === 'graves' ? 'cemetery_import_graves' : 'cemetery_import_sales', {
          p_cemetery_id: cemeteryId,
          p_file_name: file.name.slice(0, 255),
          p_file_sha256: sha,
          p_rows: preview.rows,
        });
  if (error) return cemeteryDbError(error, 'The import was not committed.', 'imports.commit');
  return NextResponse.json({ batch: data }, { status: 201 });
}
