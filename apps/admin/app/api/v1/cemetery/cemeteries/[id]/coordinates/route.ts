import { NextResponse, type NextRequest } from 'next/server';
import { jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID, cemeteryNotFound } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { GPS_SOURCES, previewCoordinates, type GpsSource } from '@/lib/cemetery/locations';

const MAX_BYTES = 5 * 1024 * 1024;

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/cemeteries/:id/coordinates — preview or commit a coordinates CSV (multipart: file, source,
 * commit = "true" to write). Commit is all or nothing and refused while the preview shows errors. Manager+. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Cemetery');
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonError(400, 'invalid_form', 'Send the file as multipart form data.');
  }
  const file = form.get('file');
  const source = String(form.get('source') ?? '') as GpsSource;
  const commit = form.get('commit') === 'true';
  if (!(file instanceof File)) return jsonError(400, 'file_required', 'Choose a CSV file.');
  if (!GPS_SOURCES.includes(source))
    return jsonError(400, 'source_required', 'Say where the coordinates came from.');
  if (file.size === 0 || file.size > MAX_BYTES)
    return jsonError(400, 'file_too_large', 'CSV files must be smaller than 5 MB.');
  const text = Buffer.from(await file.arrayBuffer()).toString('utf8');
  if (text.includes('\u0000'))
    return jsonError(400, 'not_text', 'Save the sheet as CSV first (File → Save as → CSV).');
  const preview = previewCoordinates(text);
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
  const { data, error } = await auth.supabase.rpc('cemetery_import_coordinates', {
    p_cemetery_id: id,
    p_source: source,
    p_rows: preview.rows,
  });
  if (error)
    return cemeteryDbError(error, 'The coordinates were not saved.', 'cemeteries.coordinates');
  return NextResponse.json({ updated: data }, { status: 201 });
}
