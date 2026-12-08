import { NextResponse, type NextRequest } from 'next/server';
import { isOversizedUpload } from '@/lib/uploadLimits';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError, requireUser, serverError } from '@/lib/smartUtility/http';
import { accountAccess, loadAccountRef } from '@/lib/municipal/access';
import {
  importCsvStatements,
  ingestStatementFile,
  MAX_STATEMENT_BYTES,
  sha256Hex,
} from '@/lib/municipal/ingest';
import { parseStatementCsv } from '@/lib/municipal/parse';
import { statementCsvSchema, statementManualSchema } from '@/lib/municipal/schemas';
import { randToCentsExact } from '@/lib/municipal/engine';

type RouteParams = { params: Promise<{ accountId: string }> };

const REASONS: Record<string, [number, string]> = {
  unsupported_type: [415, 'Upload a PDF, JPEG or PNG statement.'],
  content_mismatch: [
    415,
    'The file is not a valid PDF, JPEG or PNG (its contents do not match its type).',
  ],
  scan_unavailable: [
    503,
    'Statement uploads are unavailable until malware scanning is working. Nothing was stored; try again later.',
  ],
  too_large: [413, 'The file is larger than 10 MB.'],
  scan_refused: [
    422,
    'The file could not be cleared by the malware scanner, so it was not stored.',
  ],
  storage_failed: [500, 'The file could not be stored. Please try again.'],
  insert_failed: [500, 'The statement could not be saved. Please try again.'],
};

/**
 * POST — add a statement. Every statement starts 'needs_review'; nothing is used as evidence until
 * a person confirms it.
 *   multipart/form-data  file=<pdf|jpg|png>       stored, malware-scanned, read by OCR when configured
 *   application/json     {format:'manual', ...}  typed in from the document
 *   application/json     {format:'csv', csv}     the documented CSV format (idempotent)
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { accountId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const access = await accountAccess(auth.supabase, accountId, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const ref = await loadAccountRef(accountId);
  const type = request.headers.get('content-type') ?? '';

  if (type.startsWith('multipart/form-data')) {
    let form: FormData;
    try {
      if (isOversizedUpload(request)) return jsonError(413, 'too_large', REASONS.too_large![1]);
      form = await request.formData();
    } catch {
      return jsonError(400, 'invalid_form', 'Could not read the upload.');
    }
    const file = form.get('file');
    if (!(file instanceof File))
      return jsonError(400, 'file_required', 'Choose a statement file to upload.');
    if (file.size > MAX_STATEMENT_BYTES) return jsonError(413, 'too_large', REASONS.too_large![1]);
    const out = await ingestStatementFile(
      getServiceRoleClient(),
      ref,
      { bytes: new Uint8Array(await file.arrayBuffer()), mimeType: file.type, filename: file.name },
      { source: 'pdf_upload', actorUserId: auth.user.id },
    );
    if (!out.ok) {
      const [status, message] = REASONS[out.reason] ?? [500, 'The statement could not be saved.'];
      return jsonError(status, out.reason, message);
    }
    return NextResponse.json(out, { status: out.duplicate ? 200 : 201 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
  const format = (body as { format?: string } | null)?.format;

  if (format === 'csv') {
    const parsed = statementCsvSchema.safeParse(body);
    if (!parsed.success)
      return jsonError(400, 'validation_failed', 'Paste or upload the CSV text.');
    const { statements, errors } = parseStatementCsv(parsed.data.csv);
    if (statements.length === 0)
      return jsonError(400, 'csv_invalid', 'No statements could be read from the CSV.', { errors });
    const res = await importCsvStatements(auth.supabase, ref, statements, auth.user.id);
    return NextResponse.json(
      { ...res, errors: [...errors, ...res.errors] },
      { status: res.created.length ? 201 : 200 },
    );
  }

  const parsed = statementManualSchema.safeParse(body);
  if (!parsed.success)
    return jsonError(400, 'validation_failed', 'Check the highlighted fields.', {
      field_errors: parsed.error.flatten().fieldErrors,
    });
  const d = parsed.data;
  const lines = d.lines ?? [];
  const sum = lines.reduce((a, l) => a + randToCentsExact(l.amount), 0n);
  const issues: string[] = [];
  if (
    lines.length &&
    randToCentsExact(d.openingBalance) + sum !== randToCentsExact(d.closingBalance)
  )
    issues.push('The lines do not add up to the closing balance.');
  if (lines.length === 0)
    issues.push('No individual lines were entered: only balance checks can run.');
  const hash = sha256Hex(JSON.stringify({ manual: d }));
  const { data: st, error } = await auth.supabase
    .from('municipal_statements')
    .insert({
      org_id: ref.org_id,
      property_id: ref.property_id,
      account_id: ref.id,
      source: 'manual',
      content_sha256: hash,
      statement_date: d.statementDate,
      period_start: d.periodStart ?? null,
      period_end: d.periodEnd,
      due_date: d.dueDate ?? null,
      opening_balance: d.openingBalance,
      closing_balance: d.closingBalance,
      amount_due: d.amountDue ?? null,
      credit_brought_forward: d.creditBroughtForward ?? null,
      credit_carried_forward: d.creditCarriedForward ?? null,
      extraction_confidence: 1,
      extraction: { note: 'Entered manually.' },
      review_issues: issues,
      status: 'needs_review',
      created_by: auth.user.id,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505')
      return jsonError(409, 'duplicate_statement', 'This statement has already been entered.');
    return serverError(
      'statement_create_failed',
      'Could not save the statement.',
      'municipal_statements.insert',
      error,
    );
  }
  if (lines.length) {
    const { error: lErr } = await auth.supabase.from('municipal_statement_lines').insert(
      lines.map((l, i) => ({
        statement_id: st.id,
        org_id: ref.org_id,
        property_id: ref.property_id,
        line_no: i + 1,
        line_type: l.lineType,
        service: l.service,
        description: l.description,
        amount: l.amount,
        tariff_code: l.tariffCode ?? null,
        quantity: l.quantity ?? null,
        unit: l.unit ?? null,
        rate: l.rate ?? null,
        meter_number: l.meterNumber ?? null,
        meter_multiplier: l.meterMultiplier ?? null,
        reading_previous: l.readingPrevious ?? null,
        reading_current: l.readingCurrent ?? null,
        reading_type: l.readingType ?? null,
        line_date: l.lineDate ?? null,
        reference: l.reference ?? null,
        confidence: 1,
      })),
    );
    if (lErr)
      return serverError(
        'statement_lines_failed',
        'The statement was saved but its lines were not.',
        'municipal_statement_lines.insert',
        lErr,
      );
  }
  return NextResponse.json(
    { ok: true, statementId: st.id, duplicate: false, issues },
    { status: 201 },
  );
}
