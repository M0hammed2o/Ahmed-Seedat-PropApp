import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';

type RouteParams = { params: Promise<{ id: string }> };
const bodySchema = z.object({ reason: z.string().max(500).nullish() }).strict();

/** POST /api/v1/occupancies/:id/end -- the tenant has left (or the record was withdrawn). Units
 *  revert to vacant unless a lease governs them (end_unit_occupancy, migration 233). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError(401, 'unauthenticated', 'Sign in required.');
  let body: unknown = {};
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : {};
  } catch {
    return apiError(400, 'invalid_json', 'Send a JSON body.');
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success)
    return apiError(422, 'validation_failed', 'The reason must be 500 characters or fewer.');
  const { data } = await supabase.from('unit_occupancies').select('id').eq('id', id).maybeSingle();
  if (!data) return apiError(404, 'not_found', 'Occupancy not found.');
  const { error } = await supabase.rpc('end_unit_occupancy', {
    p_occupancy_id: id,
    p_reason: parsed.data.reason ?? null,
  });
  if (error) return rpcErrorResponse(error, 'Could not end this occupancy.', 'occupancies.end');
  return NextResponse.json({ ended: true });
}
