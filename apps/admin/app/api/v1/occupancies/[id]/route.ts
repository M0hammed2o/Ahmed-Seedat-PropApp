import { NextResponse, type NextRequest } from 'next/server';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import {
  apiError,
  occupancyUpdateSchema,
  rpcErrorResponse,
  toOccupancyChanges,
} from '@/lib/occupancy';

type RouteParams = { params: Promise<{ id: string }> };

async function visibleOccupancy(id: string) {
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { response: apiError(401, 'unauthenticated', 'Sign in required.') } as const;
  const { data } = await supabase.from('unit_occupancies').select('id').eq('id', id).maybeSingle();
  if (!data) return { response: apiError(404, 'not_found', 'Occupancy not found.') } as const;
  return { supabase } as const;
}

/** PATCH /api/v1/occupancies/:id -- changes rent, VAT treatment, dates, paperwork status, declared
 *  deposit/balance or notes (update_unit_occupancy, migration 233). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const ctx = await visibleOccupancy(id);
  if ('response' in ctx) return ctx.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, 'invalid_json', 'Send a JSON body.');
  }
  const parsed = occupancyUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(
      422,
      'validation_failed',
      parsed.error.issues[0]?.message ?? 'Check the occupancy details.',
      parsed.error.issues,
    );
  }
  const { error } = await ctx.supabase.rpc('update_unit_occupancy', {
    p_occupancy_id: id,
    p_changes: toOccupancyChanges(parsed.data),
  });
  if (error)
    return rpcErrorResponse(error, 'Could not update this occupancy.', 'occupancies.update');
  return NextResponse.json({ updated: true });
}
