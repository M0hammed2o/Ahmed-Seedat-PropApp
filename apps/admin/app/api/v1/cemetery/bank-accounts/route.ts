import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const schema = z.object({
  label: z.string().trim().min(1).max(120),
  bank: z.enum(['fnb', 'absa', 'standard_bank', 'nedbank', 'capitec', 'other']).default('fnb'),
  accountLast4: z
    .string()
    .regex(/^\d{4}$/, 'Only the last 4 digits')
    .optional()
    .nullable(),
});

/** POST /api/v1/cemetery/bank-accounts — register a bank account by label and last 4 digits only (manager+). Full
 * account numbers and banking credentials are never stored. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase
    .from('cemetery_bank_accounts')
    .insert({
      org_id: auth.ctx.orgId,
      label: parsed.data.label,
      bank: parsed.data.bank,
      account_last4: parsed.data.accountLast4 ?? null,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505')
      return jsonError(409, 'duplicate_label', 'That label is already used.');
    return cemeteryDbError(error, 'Could not add the account.', 'bank.accounts.create');
  }
  return NextResponse.json({ account: data }, { status: 201 });
}
