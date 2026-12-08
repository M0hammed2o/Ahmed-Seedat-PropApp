import { NextResponse, type NextRequest } from 'next/server';
import { MAX_UPLOAD_FILE_BYTES, oversizedUploadResponse } from '@/lib/uploadLimits';
import { ALLOWED_MIME_TYPES } from '@propvault/types';
import { jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { scanUpload } from '@/lib/uploadScan';
import { removeProtectedObjects, storeScannedUpload } from '@/lib/protectedStorage';
import { documentLinksSchema } from '@/lib/cemetery/documents';

const MAX_FILE_SIZE_BYTES = MAX_UPLOAD_FILE_BYTES; // TD-116: what Next delivers through proxy.ts

/** POST /api/v1/cemetery/documents — upload a document (multipart: file + JSON fields) linked to a holder, sale,
 * booking or burial. Order: auth → validation → malware scan → private storage under {org}/cemetery/ → register.
 * Managers upload everything; accountants may upload proofs of payment (enforced in the database). */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('read');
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
  if (!(file instanceof File)) return jsonError(400, 'file_required', 'Choose a file to upload.');
  if (file.size === 0 || file.size > MAX_FILE_SIZE_BYTES)
    return jsonError(400, 'file_too_large', 'Files must be between 1 byte and 10 MB.');
  if (!(ALLOWED_MIME_TYPES as readonly string[]).includes(file.type))
    return jsonError(400, 'unsupported_mime_type', 'Upload a PDF, JPEG, PNG or HEIC file.');
  const parsed = documentLinksSchema.safeParse({
    docType: form.get('docType'),
    title: form.get('title'),
    purchaserId: form.get('purchaserId') || null,
    saleId: form.get('saleId') || null,
    bookingId: form.get('bookingId') || null,
    burialId: form.get('burialId') || null,
    supersedesId: form.get('supersedesId') || null,
  });
  if (!parsed.success)
    return jsonError(400, 'validation_failed', 'Check the highlighted fields.', {
      field_errors: parsed.error.flatten().fieldErrors,
    });
  const d = parsed.data;
  if (d.docType !== 'proof_of_payment' && !auth.ctx.canManage)
    return jsonError(
      403,
      'forbidden',
      'Only a manager or principal can upload this kind of document.',
    );

  const buffer = Buffer.from(await file.arrayBuffer());
  const scan = await scanUpload(buffer, { sensitive: true });
  if (!scan.clean) return scan.response;
  const extension = file.name.includes('.')
    ? file.name.slice(file.name.lastIndexOf('.')).toLowerCase().slice(0, 10)
    : '';
  const storagePath = `${auth.ctx.orgId}/cemetery/${crypto.randomUUID()}${extension}`;
  const stored = await storeScannedUpload({
    verdict: scan.verdict,
    orgId: auth.ctx.orgId,
    path: storagePath,
    contentType: file.type,
  });
  if (!stored.ok)
    return jsonError(500, 'storage_upload_failed', 'Could not store the file. Please try again.');

  const { data, error } = await auth.supabase.rpc('cemetery_register_document', {
    p_doc_type: d.docType,
    p_title: d.title,
    p_storage_path: storagePath,
    p_file_name: file.name.slice(0, 255),
    p_mime_type: file.type,
    p_size_bytes: file.size,
    p_sha256: scan.verdict.sha256,
    p_purchaser_id: d.purchaserId ?? null,
    p_sale_id: d.saleId ?? null,
    p_booking_id: d.bookingId ?? null,
    p_burial_id: d.burialId ?? null,
    p_supersedes_id: d.supersedesId ?? null,
  });
  if (error) {
    await removeProtectedObjects([storagePath]);
    return cemeteryDbError(error, 'Could not register the document.', 'documents.register');
  }
  return NextResponse.json({ document: { id: data } }, { status: 201 });
}
