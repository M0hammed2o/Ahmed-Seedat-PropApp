import { NextResponse, type NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { jsonError } from '@/lib/smartUtility/http';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { requireCemeteryApi, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { parseBankStatement } from '@/lib/cemetery/bankStatement';

const MAX_BYTES = 5 * 1024 * 1024;

/** POST /api/v1/cemetery/bank-imports — import a statement file exported from online banking (multipart: file +
 * bankAccountId; accountant+). The file is parsed here and only its transaction lines are kept; the file itself is
 * not stored. Duplicate files and lines are skipped by the database. No payment is recorded until staff confirm a
 * match. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('payments');
  if ('response' in auth) return auth.response;
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonError(400, 'invalid_form', 'Send the statement as multipart form data.');
  }
  const file = form.get('file');
  const bankAccountId = String(form.get('bankAccountId') ?? '');
  if (!(file instanceof File)) return jsonError(400, 'file_required', 'Choose the statement file.');
  if (!UUID.test(bankAccountId))
    return jsonError(400, 'account_required', 'Choose the bank account.');
  if (file.size === 0 || file.size > MAX_BYTES)
    return jsonError(400, 'file_too_large', 'Statement files must be smaller than 5 MB.');
  const bytes = Buffer.from(await file.arrayBuffer());
  const text = bytes.toString('utf8');
  if (text.includes('\u0000'))
    return jsonError(400, 'not_text', 'Upload the CSV or OFX export, not a PDF or spreadsheet.');
  const parsed = parseBankStatement(text);
  if (parsed.rows.length === 0)
    return jsonError(
      400,
      'no_transactions',
      parsed.errors[0] ?? 'No transactions were found in the file.',
      {
        parse_errors: parsed.errors.slice(0, 20),
      },
    );
  // Server-only function (migration 196): the server parsed and hashed the file, so it calls as the service role and
  // names the signed-in importer, whom the database checks is accountant+ staff of the account's own organisation.
  const { data, error } = await getServiceRoleClient().rpc('cemetery_import_bank_statement', {
    p_bank_account_id: bankAccountId,
    p_file_sha256: createHash('sha256').update(bytes).digest('hex'),
    p_file_name: file.name.slice(0, 255),
    p_format: parsed.format,
    p_rows: parsed.rows,
    p_imported_by: auth.user.id,
  });
  if (error) return cemeteryDbError(error, 'Could not import the statement.', 'bank.import');
  return NextResponse.json(
    { import: data, parseErrors: parsed.errors.slice(0, 20) },
    { status: 201 },
  );
}
