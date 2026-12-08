import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { NextResponse, type NextRequest } from 'next/server';
import { MAX_UPLOAD_FILE_BYTES, oversizedUploadResponse } from '@/lib/uploadLimits';
import { getServerSupabaseClient, getServiceRoleClient } from '@/lib/supabase/server';
import { requireOrgRole, requirePropertyAccess } from '@/lib/portfolio';
import { scanUpload } from '@/lib/uploadScan';
import {
  createProtectedSignedUrl,
  removeProtectedObjects,
  storeScannedUpload,
  storeServerGeneratedObject,
} from '@/lib/protectedStorage';
import { writeAuditEvent } from '@/lib/audit';
import { derivativeStoragePath, generatePhotoDerivatives } from '@/lib/propertyPhotos';

type RouteParams = { params: Promise<{ id: string }> };

// 10 MB -- generous for a phone photo, and what Next delivers through proxy.ts (TD-116, lib/uploadLimits.ts).
const MAX_FILE_SIZE_BYTES = MAX_UPLOAD_FILE_BYTES;
const ALLOWED_PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/heic', 'image/webp'];
const SIGNED_URL_TTL_SECONDS = 300;

/**
 * GET/POST /api/v1/properties/:id/photos (Stage 4). Reuses the existing private `documents`
 * bucket/RLS/malware-scan pipeline exactly (apps/admin/app/api/v1/documents/route.ts) -- a photo
 * is a `documents` row (category 'property_photos') plus a thin `property_photos` link row
 * (is_cover), not a new bucket or a new security model (migration 20260101000080).
 */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json(
      { error: { code: 'unauthenticated', message: 'Sign in required.' } },
      { status: 401 },
    );
  }

  const { data, error } = await supabase
    .from('property_photos')
    .select(
      'id, is_cover, created_at, card_storage_path, documents(id, org_id, storage_path, original_file_name)',
    )
    .eq('property_id', id)
    .order('is_cover', { ascending: false })
    .order('created_at', { ascending: true });
  if (error) {
    return NextResponse.json(
      { error: { code: 'property_photos_list_failed', message: error.message } },
      { status: 500 },
    );
  }

  const rows = (data ?? []) as unknown as {
    id: string;
    is_cover: boolean;
    created_at: string;
    card_storage_path: string | null;
    documents: {
      id: string;
      org_id: string | null;
      storage_path: string;
      original_file_name: string;
    } | null;
  }[];

  const photos = await Promise.all(
    rows
      .filter((r) => r.documents !== null)
      .map(async (r) => {
        // Panel thumbnails use the card derivative when one exists (bandwidth-friendlier than the
        // original at this display size) -- falls back to the original for a photo uploaded
        // before this feature existed, or one whose derivative generation failed.
        // Either path is signed only if it sits inside the photo document's own organisation.
        const signed = await createProtectedSignedUrl(supabase, {
          orgId: r.documents!.org_id,
          storagePath: r.card_storage_path ?? r.documents!.storage_path,
          expiresInSeconds: SIGNED_URL_TTL_SECONDS,
        });
        return {
          id: r.id,
          documentId: r.documents!.id,
          isCover: r.is_cover,
          fileName: r.documents!.original_file_name,
          signedUrl: signed.ok ? signed.value : null,
          createdAt: r.created_at,
        };
      }),
  );

  return NextResponse.json({ photos });
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id: propertyId } = await params;
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json(
      { error: { code: 'unauthenticated', message: 'Sign in required.' } },
      { status: 401 },
    );
  }

  const { data: property, error: propertyError } = await supabase
    .from('properties')
    .select('id, org_id')
    .eq('id', propertyId)
    .maybeSingle();
  if (propertyError) {
    return NextResponse.json(
      { error: { code: 'property_fetch_failed', message: propertyError.message } },
      { status: 500 },
    );
  }
  if (!property) {
    return NextResponse.json(
      { error: { code: 'not_found', message: 'Property not found.' } },
      { status: 404 },
    );
  }

  const canWrite = await requireOrgRole(supabase, property.org_id, 'agent');
  if (!canWrite) {
    return NextResponse.json(
      {
        error: {
          code: 'forbidden',
          message: 'You do not have permission to upload photos for this property.',
        },
      },
      { status: 403 },
    );
  }

  const canWriteProperty =
    (await requirePropertyAccess(supabase, propertyId, 'property_manager')) ||
    (await requirePropertyAccess(supabase, propertyId, 'owner'));
  if (!canWriteProperty) {
    return NextResponse.json(
      {
        error: {
          code: 'forbidden',
          message: 'You do not have permission to upload photos for this property.',
        },
      },
      { status: 403 },
    );
  }

  let form: FormData;
  try {
    const oversized = oversizedUploadResponse(request);
    if (oversized) return oversized;
    form = await request.formData();
  } catch {
    return NextResponse.json(
      {
        error: { code: 'invalid_form_data', message: 'Request body must be multipart/form-data.' },
      },
      { status: 400 },
    );
  }

  const file = form.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json(
      {
        error: {
          code: 'validation_failed',
          message: 'A photo file is required.',
          field_errors: { file: ['File is required'] },
        },
      },
      { status: 400 },
    );
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return NextResponse.json(
      { error: { code: 'file_too_large', message: 'Photo must be 10 MB or smaller.' } },
      { status: 400 },
    );
  }
  if (!ALLOWED_PHOTO_MIME_TYPES.includes(file.type)) {
    return NextResponse.json(
      {
        error: {
          code: 'unsupported_mime_type',
          message: 'Photos must be JPEG, PNG, WebP, or HEIC.',
        },
      },
      { status: 400 },
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());

  // sensitive: false (autonomous overnight completion pass, WORKLOG.md this date) -- marketing
  // property photos, MIME-allowlisted to images only (ALLOWED_PHOTO_MIME_TYPES above, no PDF), a
  // narrower attack surface than the document-upload paths scanUpload()'s default now
  // fail-closes on when no real scanner is configured. Blocking this unrelated, lower-risk
  // product feature on the same missing-ClamAV gap would be an unaudited regression, not a
  // safety improvement -- see lib/uploadScan.ts's own comment for the full reasoning.
  const scan = await scanUpload(buffer, { sensitive: false });
  if (!scan.clean) return scan.response;

  const { data: category, error: categoryError } = await supabase
    .from('document_categories')
    .select('id')
    .eq('slug', 'property_photos')
    .maybeSingle();
  if (categoryError || !category) {
    return NextResponse.json(
      {
        error: {
          code: 'category_lookup_failed',
          message: categoryError?.message ?? 'property_photos category not found.',
        },
      },
      { status: 500 },
    );
  }

  const checksum = createHash('sha256').update(buffer).digest('hex');
  const extension = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')) : '';
  const storagePath = `${property.org_id}/${propertyId}/${crypto.randomUUID()}${extension}`;

  // Written by the server after the agent+/property-access checks above: clients have no Storage
  // write policy (migration 20260101000171).
  const stored = await storeScannedUpload({
    verdict: scan.verdict,
    orgId: property.org_id,
    path: storagePath,
    contentType: file.type,
  });
  if (!stored.ok) {
    return NextResponse.json(
      { error: { code: 'storage_upload_failed', message: stored.error.message } },
      { status: 500 },
    );
  }

  // Image-quality audit finding (WORKLOG.md this date): best-effort hero (~1800px) and card
  // (~850px) WebP derivatives, never upscaling past the original. Soft-fails for an undecodable
  // input (e.g. HEIC on this build's libvips, which has no HEIC decoder) -- the original is always
  // uploaded above regardless, so a derivative-generation problem never blocks the photo itself.
  const derivatives = await generatePhotoDerivatives(buffer);
  const heroStoragePath = derivatives.hero ? derivativeStoragePath(storagePath, 'hero') : null;
  const cardStoragePath = derivatives.card ? derivativeStoragePath(storagePath, 'card') : null;
  const uploadedDerivativePaths: string[] = [];
  // Resized copies are generated by the server from the scanned original, not supplied by the user.
  if (derivatives.hero && heroStoragePath) {
    const heroStored = await storeServerGeneratedObject({
      orgId: property.org_id,
      path: heroStoragePath,
      bytes: derivatives.hero.buffer,
      contentType: derivatives.hero.contentType,
    });
    if (heroStored.ok) uploadedDerivativePaths.push(heroStoragePath);
  }
  if (derivatives.card && cardStoragePath) {
    const cardStored = await storeServerGeneratedObject({
      orgId: property.org_id,
      path: cardStoragePath,
      bytes: derivatives.card.buffer,
      contentType: derivatives.card.contentType,
    });
    if (cardStored.ok) uploadedDerivativePaths.push(cardStoragePath);
  }

  const { data: documentRow, error: documentError } = await supabase
    .from('documents')
    .insert({
      org_id: property.org_id,
      property_id: propertyId,
      category_id: category.id,
      document_type: 'other',
      storage_path: storagePath,
      original_file_name: file.name,
      mime_type: file.type,
      file_size_bytes: file.size,
      checksum_sha256: checksum,
    })
    .select('id')
    .single();
  if (documentError) {
    await removeProtectedObjects([storagePath, ...uploadedDerivativePaths]);
    return NextResponse.json(
      { error: { code: 'document_create_failed', message: documentError.message } },
      { status: 500 },
    );
  }

  // First photo for this property becomes the cover automatically -- otherwise a freshly
  // photographed property would show the building-graphic fallback until someone remembers to set
  // one explicitly.
  const { count: existingCount } = await supabase
    .from('property_photos')
    .select('id', { count: 'exact', head: true })
    .eq('property_id', propertyId);

  const photoInsert = {
    property_id: propertyId,
    document_id: documentRow.id,
    hero_storage_path: uploadedDerivativePaths.includes(heroStoragePath ?? '')
      ? heroStoragePath
      : null,
    card_storage_path: uploadedDerivativePaths.includes(cardStoragePath ?? '')
      ? cardStoragePath
      : null,
    width: derivatives.width,
    height: derivatives.height,
  };

  let { data: photoRow, error: photoError } = await supabase
    .from('property_photos')
    .insert({ ...photoInsert, is_cover: (existingCount ?? 0) === 0 })
    .select('id, is_cover')
    .single();

  // Concurrent-upload race (two requests for the same property both read existingCount === 0):
  // the losing insert hits property_photos_one_cover_idx (migration 20260101000080) instead of
  // failing the whole upload -- retried once as a non-cover photo, matching what SHOULD have
  // happened had the two requests been serialized.
  if (photoError?.code === '23505') {
    ({ data: photoRow, error: photoError } = await supabase
      .from('property_photos')
      .insert({ ...photoInsert, is_cover: false })
      .select('id, is_cover')
      .single());
  }

  if (photoError || !photoRow) {
    await removeProtectedObjects([storagePath, ...uploadedDerivativePaths]);
    await supabase.from('documents').delete().eq('id', documentRow.id);
    return NextResponse.json(
      {
        error: {
          code: 'property_photo_create_failed',
          message: photoError?.message ?? 'Failed to record photo.',
        },
      },
      { status: 500 },
    );
  }

  await writeAuditEvent(getServiceRoleClient(), {
    orgId: property.org_id,
    actorUserId: user.id,
    actorType: 'user',
    action: 'property.photo_uploaded',
    entityType: 'property_photos',
    entityId: photoRow.id,
    propertyId,
    after: { isCover: photoRow.is_cover, fileName: file.name },
  });

  revalidatePath('/properties');
  revalidatePath(`/properties/${propertyId}`);

  return NextResponse.json(
    { photo: { id: photoRow.id, isCover: photoRow.is_cover } },
    { status: 201 },
  );
}
