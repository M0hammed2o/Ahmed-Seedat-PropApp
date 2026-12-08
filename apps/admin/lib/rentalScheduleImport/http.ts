import 'server-only';

import { z } from 'zod';
import { PROPERTY_TYPES } from '@propvault/types';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError } from '@/lib/occupancy';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Signed-in caller who may import for this organisation (principal, or manager with access to
 *  all properties). Returns a session client; the database re-checks every call. */
export async function requireImportAccess(orgId: string) {
  if (!UUID_RE.test(orgId))
    return { response: apiError(404, 'not_found', 'Organisation not found.') } as const;
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { response: apiError(401, 'unauthenticated', 'Sign in required.') } as const;
  const { data: allowed, error } = await supabase.rpc('caller_can_import_portfolio', {
    p_org_id: orgId,
  });
  if (error || allowed !== true) {
    return {
      response: apiError(
        403,
        'insufficient_permission',
        'Only a principal or a manager with access to every property can import a rental schedule.',
      ),
    } as const;
  }
  return { supabase, user } as const;
}

const sectionKey = z.string().min(1).max(20);
export const commitPlanSchema = z
  .object({
    sections: z
      .array(
        z.discriminatedUnion('action', [
          z.object({
            key: sectionKey,
            action: z.literal('create'),
            nickname: z.string().trim().min(1, 'Name every property you create').max(80),
            address_line1: z
              .string()
              .trim()
              .min(1, 'Give every new property an address line')
              .max(200),
            address_line2: z.string().trim().max(200).nullish(),
            city: z.string().trim().min(1, 'Give every new property a town or city').max(120),
            country: z.string().length(2).default('ZA'),
            property_type: z.enum(PROPERTY_TYPES).default('commercial'),
          }),
          z.object({ key: sectionKey, action: z.literal('link'), property_id: z.string().uuid() }),
          z.object({ key: sectionKey, action: z.literal('skip') }),
        ]),
      )
      .max(500),
    include_ambiguous_rows: z.array(z.number().int().positive()).max(5000).default([]),
  })
  .strict();
export type CommitPlan = z.infer<typeof commitPlanSchema>;
