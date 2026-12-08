import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { canWriteUtilities, utilitiesEnabledForOrg } from '@/lib/smartUtility/http';
import type { MunicipalAccountRef } from './ingest';

// Every municipal route resolves the account through the CALLER's client first, so RLS
// (utility_read_property_ids) decides visibility; invisible accounts are a plain 404. The full
// account number is not client-readable (column grant, migration 223): it is fetched with the
// service role only for callers who may write utilities on that property.

export const ACCOUNT_COLUMNS =
  'id, org_id, property_id, municipality_code, municipality_name, account_number_last4, account_holder, service_address, services, responsibility, balance_tolerance, consumption_tolerance_pct, high_usage_ratio, payment_lag_days, statement_sender_domains, active, created_at, updated_at';

export interface VisibleAccount {
  id: string;
  org_id: string;
  property_id: string;
  municipality_code: string;
  municipality_name: string | null;
  account_number_last4: string;
  account_holder: string | null;
  service_address: string | null;
  services: string[];
  responsibility: 'landlord' | 'tenant' | 'shared';
  balance_tolerance: string;
  consumption_tolerance_pct: string;
  high_usage_ratio: string;
  payment_lag_days: number;
  statement_sender_domains: string[];
  active: boolean;
  created_at: string;
  updated_at: string;
}

export const isUuid = (v: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export async function loadVisibleAccount(supabase: SupabaseClient, accountId: string) {
  if (!isUuid(accountId)) return null;
  const { data } = await supabase
    .from('municipal_accounts')
    .select(ACCOUNT_COLUMNS)
    .eq('id', accountId)
    .maybeSingle();
  return (data as VisibleAccount | null) ?? null;
}

export type AccountAccess =
  | { ok: true; account: VisibleAccount; canWrite: boolean }
  | { ok: false; status: 404 | 403; code: string; message: string };

/** Visible account + Smart Utilities enabled for the org (+ write permission when required). */
export async function accountAccess(
  supabase: SupabaseClient,
  accountId: string,
  opts: { write: boolean },
): Promise<AccountAccess> {
  const account = await loadVisibleAccount(supabase, accountId);
  if (!account)
    return { ok: false, status: 404, code: 'not_found', message: 'Municipal account not found.' };
  if (!(await utilitiesEnabledForOrg(account.org_id)))
    return {
      ok: false,
      status: 403,
      code: 'utilities_disabled',
      message: 'Smart Utilities is not enabled for this organisation.',
    };
  const canWrite = await canWriteUtilities(supabase, account.org_id, account.property_id);
  if (opts.write && !canWrite)
    return {
      ok: false,
      status: 403,
      code: 'forbidden',
      message: 'You do not have permission to manage utilities for this property.',
    };
  return { ok: true, account, canWrite };
}

/** Full account reference (incl. the account number) -- call only after a write check. */
export async function loadAccountRef(accountId: string): Promise<
  MunicipalAccountRef & {
    municipality_code: string;
    municipality_name: string | null;
    account_holder: string | null;
    service_address: string | null;
  }
> {
  const { data, error } = await getServiceRoleClient()
    .from('municipal_accounts')
    .select(
      'id, org_id, property_id, account_number, services, municipality_code, municipality_name, account_holder, service_address',
    )
    .eq('id', accountId)
    .single();
  if (error || !data) throw new Error(`municipal account lookup failed: ${error?.message}`);
  return data as never;
}

export const maskAccount = (last4: string) => `•••• ${last4}`;
