import 'server-only';

import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError } from '@/lib/occupancy';
import { UUID_RE } from '@/lib/rentalScheduleImport/http';

/** Signed-in caller who may manage accounting cutovers for this organisation (principal, or a
 *  manager/accountant with access to every property). The database re-checks every call. */
export async function requireCutoverAccess(orgId: string) {
  if (!UUID_RE.test(orgId))
    return { response: apiError(404, 'not_found', 'Organisation not found.') } as const;
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { response: apiError(401, 'unauthenticated', 'Sign in required.') } as const;
  const { data: allowed, error } = await supabase.rpc('caller_can_manage_accounting_cutover', {
    p_org_id: orgId,
  });
  if (error || allowed !== true) {
    return {
      response: apiError(
        403,
        'insufficient_permission',
        'Only a principal, or a manager or accountant with access to every property, can manage opening balances.',
      ),
    } as const;
  }
  return { supabase, user } as const;
}
