import { NextResponse, type NextRequest } from 'next/server';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/occupancies/:id/confirm -- an authorised user confirms an occupancy that was staged
 *  for verification (for example from an imported rental schedule). Only then does the unit show
 *  as occupied (confirm_unit_occupancy, migration 233). */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError(401, 'unauthenticated', 'Sign in required.');
  const { data } = await supabase.from('unit_occupancies').select('id').eq('id', id).maybeSingle();
  if (!data) return apiError(404, 'not_found', 'Occupancy not found.');
  const { error } = await supabase.rpc('confirm_unit_occupancy', { p_occupancy_id: id });
  if (error)
    return rpcErrorResponse(error, 'Could not confirm this occupancy.', 'occupancies.confirm');
  return NextResponse.json({ confirmed: true });
}
