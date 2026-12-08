import { NextResponse, type NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { RATE_LIMITS } from '@propvault/config';
import { rateLimitOrRespond } from '@/lib/rateLimit';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';
import { requireImportAccess } from '@/lib/rentalScheduleImport/http';
import { PARSER_VERSION, suggestPeriodMonth } from '@/lib/rentalScheduleImport/staging';
import { workbookImportAllowedFor } from '@/lib/rentalScheduleImport/rollout';
import {
  WorkbookBusyError,
  acquireUploadReadSlot,
  acquireWorkbookSlot,
  processWorkbookIsolated,
  readBodyWithin,
} from '@/lib/rentalScheduleImport/workbookIsolation';

const MAX_BYTES = 5 * 1024 * 1024;
type RouteParams = { params: Promise<{ orgId: string }> };

/** GET /api/v1/organizations/:orgId/rental-schedule-imports -- import history (newest first). */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { orgId } = await params;
  const ctx = await requireImportAccess(orgId);
  if ('response' in ctx) return ctx.response;
  const { data, error } = await ctx.supabase
    .from('rental_schedule_imports')
    .select(
      'id, file_name, sheet_name, schedule_title, period_month, status, summary, created_at, committed_at, reverted_at, commit_result',
    )
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) return apiError(500, 'imports_fetch_failed', 'Could not load import history.');
  return NextResponse.json({ imports: data ?? [] });
}

/**
 * POST /api/v1/organizations/:orgId/rental-schedule-imports (multipart: file, sheet?, periodMonth?)
 *
 * Parses and reconciles an Excel rental schedule on the server, then STAGES it (dry run): nothing
 * is created in the portfolio until the import is committed with an explicit plan. The file itself
 * is not stored; its SHA-256 makes staging idempotent.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { orgId } = await params;
  const ctx = await requireImportAccess(orgId);
  if ('response' in ctx) return ctx.response;
  // Production-safety rollout (lib/rentalScheduleImport/rollout.ts): checked before the body is read.
  if (!workbookImportAllowedFor(orgId))
    return apiError(
      403,
      'import_not_enabled',
      'Spreadsheet import is not enabled for this organisation yet. Contact Proplyst support.',
    );
  // TD-103: bounded per user before the body is read or parsed.
  const limited = await rateLimitOrRespond(
    `rental-schedule-stage:${ctx.user.id}`,
    RATE_LIMITS.rentalScheduleStagesPerHourPerUser,
    3600,
  );
  if (limited) return limited;
  // Third review: refuse an oversized body before it is buffered (multipart overhead allowed for).
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (declaredLength > MAX_BYTES + 256 * 1024)
    return apiError(413, 'file_too_large', 'Workbooks must be smaller than 5 MB.');

  // TD-107 stage 1: receive the body under its own bound -- at most a few at once per server process,
  // one per user, each within a deadline (eleventh review F2: a body that never finished held the
  // worker slot). Content-Length can be absent (chunked upload), so the body is also counted while it
  // streams and refused as soon as it passes the limit, before multipart parsing buffers it.
  const busy = () => {
    const response = apiError(
      503,
      'import_busy',
      'Another workbook is being read. Try again in a minute.',
    );
    response.headers.set('Retry-After', '30');
    return response;
  };
  let releaseRead: () => void;
  try {
    releaseRead = await acquireUploadReadSlot(ctx.user.id);
  } catch (e) {
    if (e instanceof WorkbookBusyError) return busy();
    throw e;
  }
  let received;
  try {
    received = await readBodyWithin(request.body, MAX_BYTES + 256 * 1024);
  } finally {
    releaseRead();
  }
  if (!received.ok) {
    if (received.reason === 'too_large')
      return apiError(413, 'file_too_large', 'Workbooks must be smaller than 5 MB.');
    if (received.reason === 'too_slow')
      return apiError(408, 'upload_timeout', 'The upload took too long. Try again.');
    return apiError(400, 'invalid_form', 'Send the workbook as multipart form data.');
  }
  let form: FormData;
  try {
    form = await new Request(request.url, {
      method: 'POST',
      headers: { 'content-type': request.headers.get('content-type') ?? '' },
      body: received.bytes,
    }).formData();
  } catch {
    return apiError(400, 'invalid_form', 'Send the workbook as multipart form data.');
  }
  const file = form.get('file');
  if (!(file instanceof File))
    return apiError(400, 'file_required', 'Choose the Excel workbook (.xlsx).');
  if (file.size === 0 || file.size > MAX_BYTES)
    return apiError(400, 'file_too_large', 'Workbooks must be smaller than 5 MB.');
  if (!/\.xlsx$/i.test(file.name))
    return apiError(400, 'unsupported_file', 'Upload an .xlsx workbook (Excel 2007 or later).');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const fileSha256 = createHash('sha256').update(bytes).digest('hex');

  // TD-107 stage 2: read, choose the worksheet, parse and reconcile -- all inside the isolated worker,
  // one at a time per server process with a short queue. The bytes are transferred to it; nothing is
  // staged unless it returns a complete result.
  const requested = String(form.get('sheet') ?? '').trim();
  let releaseSlot: () => void;
  try {
    releaseSlot = await acquireWorkbookSlot();
  } catch (e) {
    if (e instanceof WorkbookBusyError) return busy();
    throw e;
  }
  let outcome;
  try {
    outcome = await processWorkbookIsolated(bytes, requested);
  } finally {
    releaseSlot();
  }
  if (!outcome.ok) {
    if (outcome.status === 503) return apiError(503, outcome.code, outcome.message);
    if (outcome.status === 500) {
      // Server log only (never returned): the failure class, so an operator can tell a crashed or
      // misbuilt worker from a hostile file. Contains no workbook content.
      console.error('[rental-schedule-imports] worker failed:', outcome.diagnostic ?? 'unknown');
      return apiError(500, outcome.code, outcome.message);
    }
    return apiError(422, outcome.code, outcome.message, outcome.details);
  }
  const periodInput = String(form.get('periodMonth') ?? '').trim();
  const periodMonth = /^\d{4}-\d{2}$/.test(periodInput)
    ? `${periodInput}-01`
    : suggestPeriodMonth(outcome.title);
  if (!periodMonth) {
    return apiError(
      422,
      'period_required',
      'Which month does this schedule relate to? Enter it as YYYY-MM.',
      { title: outcome.title },
    );
  }

  const payload = outcome.payload;
  const { data, error } = await ctx.supabase.rpc('stage_rental_schedule_import', {
    p_org_id: orgId,
    p_file_name: file.name.slice(0, 255),
    p_file_sha256: fileSha256,
    p_sheet_name: outcome.sheetName,
    p_schedule_title: outcome.title,
    p_period_month: periodMonth,
    p_parser_version: PARSER_VERSION,
    p_summary: payload.summary,
    p_issues: payload.issues,
    p_rows: payload.rows,
  });
  if (error)
    return rpcErrorResponse(
      error,
      'Could not stage this rental schedule.',
      'rental-schedule-imports.stage',
    );
  const result = data as { id: string; duplicate: boolean; status: string };
  return NextResponse.json(
    {
      importId: result.id,
      duplicate: result.duplicate,
      status: result.status,
      periodMonth,
      summary: payload.summary,
      issues: payload.issues,
    },
    { status: result.duplicate ? 200 : 201 },
  );
}
