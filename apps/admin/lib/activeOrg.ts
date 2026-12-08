import 'server-only';
import { resolvePortalSession } from '@/lib/orgSession';
import { getServerSupabaseClient } from '@/lib/supabase/server';

/** Matches no organisation: what RLS returns for a caller with no organisation access at all. */
export const NO_ORG = '00000000-0000-0000-0000-000000000000';

/**
 * Every organisation in which RLS can show the caller ANY row, for scoping list queries explicitly:
 * `.in('org_id', await visibleOrgIds())`. That is: active memberships, open platform-support sessions,
 * organisations where the caller is a property owner (owners.user_id) and organisations where the caller
 * is a tenant (tenants.user_id) -- the three self-access paths the policies grant besides membership.
 *
 * Why (2026-11-23): a list query relying on RLS alone makes Postgres evaluate the per-row policy for
 * every row of the table across ALL organisations -- rent_schedules took 2.6 s for 0 visible rows on
 * a 5 000-row local table, leases 1.2 s, and dashboard/accounting/reports hit the 8 s statement timeout
 * under load. The cost grew with the whole platform's data, not the caller's. This filter lets the org
 * index do the narrowing; RLS still applies on top. Because the set covers every organisation RLS could
 * show a row from, the filter never changes a result -- it is a performance hint only, never a widening
 * and never a narrowing. (2026-11-24: owner and tenant organisations added; before, a member of one
 * organisation who also rents or owns in another would have lost those rows from consolidated lists.)
 */
export async function visibleOrgIds(): Promise<string[]> {
  const session = await resolvePortalSession();
  if (!session) return [NO_ORG];
  const ids = new Set<string>();
  for (const m of session.organizations) if (m.status === 'active') ids.add(m.orgId);
  for (const s of session.supportSessions) ids.add(s.orgId);
  for (const o of session.ownerIdentities) ids.add(o.orgId);
  const supabase = await getServerSupabaseClient();
  const { data: tenantRows, error } = await supabase
    .from('tenants')
    .select('org_id')
    .eq('user_id', session.userId);
  // Fail closed on the hint only: without the tenant organisations a caller could miss their own tenancy
  // rows, so an error here is raised rather than silently narrowing a list.
  if (error) throw new Error(`visible organisations (tenancies): ${error.message}`);
  for (const t of tenantRows ?? []) ids.add(t.org_id as string);
  return ids.size ? [...ids] : [NO_ORG];
}
