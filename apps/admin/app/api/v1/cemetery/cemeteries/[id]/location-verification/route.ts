import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID, cemeteryNotFound } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const schema = z.object({
  references: z.array(z.string().trim().min(1).max(40)).min(1).max(5000),
  note: z.string().trim().min(1).max(500),
});

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/cemeteries/:id/location-verification — a signed-in manager verifies SURVEY coordinates for
 * the named graves (migration 215). All or nothing; a note is required and the batch is recorded. Only verified
 * locations can ever be shown to customers. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Cemetery');
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_verify_site_locations', {
    p_cemetery_id: id,
    p_site_references: parsed.data.references,
    p_note: parsed.data.note,
  });
  if (error)
    return cemeteryDbError(
      error,
      'The locations were not verified.',
      'cemeteries.verify_locations',
    );
  return NextResponse.json({ result: data }, { status: 201 });
}
