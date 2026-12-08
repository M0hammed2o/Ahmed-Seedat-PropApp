import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Daily: redact tenant conversation CONTENT older than each organisation's configured retention
 * period (migration 228). Organisations without a period (the default) are untouched -- no legal
 * period is assumed. Metadata, consent records and all business/financial records are kept.
 */
export async function runConversationRetentionJob(
  svc: SupabaseClient,
): Promise<{ organisations: number; detail: unknown }> {
  const { data, error } = await svc.rpc('apply_conversation_retention');
  if (error) throw new Error(`conversation retention failed: ${error.message}`);
  return data as { organisations: number; detail: unknown };
}
