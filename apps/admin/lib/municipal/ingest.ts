import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { scanUpload } from '@/lib/uploadScan';
import {
  createProtectedSignedUrl,
  removeProtectedObjects,
  requireCleanScanBeforeProcessing,
  storeScannedUpload,
} from '@/lib/protectedStorage';
import { resolveDocumentIntelligence } from '@/lib/providers/documentIntelligence';
import { centsToDecimal } from './engine';
import { parseStatementText, type CsvStatement, type ParsedStatement } from './parse';

// Statement ingestion (migration 223). Every path ends in the same place: a municipal_statements
// row in 'needs_review', with the original document (if any), what was extracted, how confident
// the extraction is and why a reviewer should look. Nothing becomes financial evidence until a
// person confirms it (municipal_statement_confirm). Imports are idempotent on the content hash.

// TD-116: uploads pass through proxy.ts, which delivers at most 10 MiB of a body (lib/uploadLimits.ts).
export const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;
export const STATEMENT_MIME_TYPES: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
};

export interface MunicipalAccountRef {
  id: string;
  org_id: string;
  property_id: string;
  account_number: string;
  services: string[];
}

export type IngestOutcome =
  | { ok: true; statementId: string; duplicate: boolean; issues: string[] }
  | {
      ok: false;
      reason: IngestFailureReason;
      detail?: string;
    };

export {
  contentMatchesType,
  isTransientIngestFailure,
  type IngestFailureReason,
} from './ingest-rules';
import { contentMatchesType, type IngestFailureReason } from './ingest-rules';

export const sha256Hex = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

function extractionJson(p: ParsedStatement | null, note: string | null) {
  const f = <T>(x: { value: T; confidence: number; evidence: string } | null) =>
    x
      ? {
          value: typeof x.value === 'bigint' ? centsToDecimal(x.value) : x.value,
          confidence: x.confidence,
          evidence: x.evidence,
        }
      : null;
  if (!p) return { note };
  return {
    note,
    fields: {
      // Never store the full account number in readable evidence (column-protected on accounts).
      accountNumber: p.accountNumber
        ? {
            value: `…${p.accountNumber.value.replace(/[^A-Za-z0-9]/g, '').slice(-4)}`,
            confidence: p.accountNumber.confidence,
            evidence: 'account number found (masked)',
          }
        : null,
      statementDate: f(p.statementDate),
      dueDate: f(p.dueDate),
      periodStart: f(p.periodStart),
      periodEnd: f(p.periodEnd),
      openingBalance: f(p.openingBalanceCents),
      closingBalance: f(p.closingBalanceCents),
      payments: f(p.paymentsCents),
      creditBroughtForward: f(p.creditBroughtForwardCents),
      creditCarriedForward: f(p.creditCarriedForwardCents),
    },
    linesFound: p.lines.length,
  };
}

async function existingByHash(svc: SupabaseClient, accountId: string, hash: string) {
  const { data } = await svc
    .from('municipal_statements')
    .select('id, review_issues')
    .eq('account_id', accountId)
    .eq('content_sha256', hash)
    .maybeSingle();
  return data as { id: string; review_issues: string[] } | null;
}

/**
 * Store an uploaded or e-mailed statement file and create a statement awaiting review.
 * `svc` is the service-role client: the caller has already authorised the user (upload) or
 * authenticated the inbound mail (per-account token + signature).
 */
export async function ingestStatementFile(
  svc: SupabaseClient,
  account: MunicipalAccountRef,
  file: { bytes: Uint8Array; mimeType: string; filename: string },
  meta: {
    source: 'pdf_upload' | 'email';
    sourceRef?: string | null;
    actorUserId: string | null;
    /** Extra reasons for the reviewer to look (e.g. the sender could not be verified). */
    reviewNotes?: string[];
  },
): Promise<IngestOutcome> {
  const mimeType = (file.mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const ext = STATEMENT_MIME_TYPES[mimeType];
  if (!ext) return { ok: false, reason: 'unsupported_type' };
  if (file.bytes.byteLength > MAX_STATEMENT_BYTES) return { ok: false, reason: 'too_large' };
  if (!contentMatchesType(file.bytes, mimeType)) return { ok: false, reason: 'content_mismatch' };
  const hash = sha256Hex(file.bytes);
  const dup = await existingByHash(svc, account.id, hash);
  if (dup) return { ok: true, statementId: dup.id, duplicate: true, issues: dup.review_issues };

  const scan = await scanUpload(file.bytes, { sensitive: true });
  // 503 = no scanner configured or the scanner is down: nothing is stored, and a sender may retry.
  if (!scan.clean)
    return {
      ok: false,
      reason: scan.response.status === 503 ? 'scan_unavailable' : 'scan_refused',
    };
  const storagePath = `${account.org_id}/${account.property_id}/${randomUUID()}${ext}`;
  const stored = await storeScannedUpload({
    verdict: scan.verdict,
    orgId: account.org_id,
    path: storagePath,
    contentType: mimeType,
  });
  if (!stored.ok) return { ok: false, reason: 'storage_failed', detail: stored.error.message };

  const slug =
    account.services.includes('electricity') && !account.services.includes('water')
      ? 'electricity'
      : 'water';
  const { data: category } = await svc
    .from('document_categories')
    .select('id')
    .eq('slug', slug)
    .eq('is_default', true)
    .maybeSingle();
  const { data: doc, error: docErr } = await svc
    .from('documents')
    .insert({
      org_id: account.org_id,
      property_id: account.property_id,
      category_id: (category as { id: string } | null)?.id,
      document_type: 'bill',
      uploaded_by: meta.actorUserId,
      storage_path: storagePath,
      original_file_name: file.filename.slice(0, 200) || `municipal-statement${ext}`,
      mime_type: mimeType,
      file_size_bytes: file.bytes.byteLength,
      checksum_sha256: hash,
    })
    .select('id')
    .single();
  if (docErr || !doc) {
    await removeProtectedObjects([storagePath]);
    return { ok: false, reason: 'storage_failed', detail: docErr?.message };
  }

  // Read the text only with a REAL provider. The mock returns placeholder text that must never be
  // parsed into financial figures.
  let parsed: ParsedStatement | null = null;
  let note: string | null = null;
  const ocr = resolveDocumentIntelligence();
  // Defence in depth (same rule as every OCR route): the exact stored object must have a recorded
  // clean scan before it is signed for or sent to Document AI.
  const clearance =
    ocr.status === 'real'
      ? await requireCleanScanBeforeProcessing({ orgId: account.org_id, storagePath })
      : null;
  if (clearance && !clearance.ok) {
    note = 'The stored file could not be verified as scanned, so it was not read automatically.';
  } else if (ocr.status === 'real') {
    try {
      const signed = await createProtectedSignedUrl(svc, {
        orgId: account.org_id,
        storagePath,
        expiresInSeconds: 300,
      });
      if (signed.ok) {
        const text = await ocr.provider.extractText({
          documentId: doc.id,
          storagePath,
          mimeType,
          signedUrl: signed.value,
        });
        parsed = parseStatementText(text.rawText, {
          expectedAccountNumber: account.account_number,
        });
      } else note = 'Could not prepare the file for automatic reading.';
    } catch (err) {
      note = 'Automatic reading failed; enter the figures from the document.';
      console.error('[municipal/ingest] OCR failed', {
        documentId: doc.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    note = 'Automatic reading is not configured; enter the figures from the document.';
  }

  const issues = [
    ...(meta.reviewNotes ?? []),
    ...(parsed ? parsed.issues : [note ?? 'Enter the figures from the document.']),
  ];
  const row = {
    org_id: account.org_id,
    property_id: account.property_id,
    account_id: account.id,
    document_id: doc.id,
    source: meta.source,
    source_ref: meta.sourceRef ?? null,
    content_sha256: hash,
    statement_date: parsed?.statementDate?.value ?? null,
    period_start: parsed?.periodStart?.value ?? null,
    period_end: parsed?.periodEnd?.value ?? null,
    due_date: parsed?.dueDate?.value ?? null,
    opening_balance: parsed?.openingBalanceCents
      ? centsToDecimal(parsed.openingBalanceCents.value)
      : null,
    closing_balance: parsed?.closingBalanceCents
      ? centsToDecimal(parsed.closingBalanceCents.value)
      : null,
    credit_brought_forward: parsed?.creditBroughtForwardCents
      ? centsToDecimal(parsed.creditBroughtForwardCents.value)
      : null,
    credit_carried_forward: parsed?.creditCarriedForwardCents
      ? centsToDecimal(parsed.creditCarriedForwardCents.value)
      : null,
    extraction_confidence: parsed ? parsed.confidence : null,
    extraction: extractionJson(parsed, note),
    review_issues: issues.slice(0, 20),
    status: 'needs_review',
    created_by: meta.actorUserId,
  };
  const { data: st, error: stErr } = await svc
    .from('municipal_statements')
    .insert(row)
    .select('id')
    .single();
  if (stErr || !st) {
    // A concurrent identical upload won the race: return that one.
    const again = await existingByHash(svc, account.id, hash);
    if (again)
      return { ok: true, statementId: again.id, duplicate: true, issues: again.review_issues };
    return { ok: false, reason: 'insert_failed', detail: stErr?.message };
  }
  if (parsed && parsed.lines.length) {
    const { error: lErr } = await svc.from('municipal_statement_lines').insert(
      parsed.lines.map((l, i) => ({
        statement_id: st.id,
        org_id: account.org_id,
        property_id: account.property_id,
        line_no: i + 1,
        line_type: l.lineType,
        service: l.service,
        description: l.description,
        amount: centsToDecimal(l.amountCents),
        quantity: l.quantity,
        unit: l.unit,
        rate: l.rate,
        reading_previous: l.readingPrevious,
        reading_current: l.readingCurrent,
        meter_multiplier: l.multiplier,
        reading_type: l.readingType,
        evidence: l.evidence,
        confidence: l.confidence,
      })),
    );
    if (lErr) issues.push('Some lines could not be saved; enter them from the document.');
  }
  return { ok: true, statementId: st.id, duplicate: false, issues };
}

/**
 * CSV import through the CALLER's client (RLS decides whether they may write this property).
 * Statements must belong to the given account; duplicates (same rows) are skipped by hash.
 */
export async function importCsvStatements(
  client: SupabaseClient,
  account: MunicipalAccountRef,
  statements: CsvStatement[],
  actorUserId: string,
): Promise<{ created: string[]; duplicates: string[]; errors: string[] }> {
  const created: string[] = [];
  const duplicates: string[] = [];
  const errors: string[] = [];
  const norm = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  for (const s of statements) {
    if (norm(s.accountNumber) !== norm(account.account_number)) {
      errors.push(
        `Statement ${s.statementDate}: account number does not match this account; skipped.`,
      );
      continue;
    }
    const hash = sha256Hex(
      JSON.stringify({ ...s, lines: s.lines }, (_k, v) =>
        typeof v === 'bigint' ? v.toString() : v,
      ),
    );
    const { data: dup } = await client
      .from('municipal_statements')
      .select('id')
      .eq('account_id', account.id)
      .eq('content_sha256', hash)
      .maybeSingle();
    if (dup) {
      duplicates.push((dup as { id: string }).id);
      continue;
    }
    const sum = s.lines.reduce((a, l) => a + l.amountCents, 0n);
    const issues =
      s.openingCents + sum !== s.closingCents
        ? ['The lines do not add up to the closing balance.']
        : [];
    const { data: st, error } = await client
      .from('municipal_statements')
      .insert({
        org_id: account.org_id,
        property_id: account.property_id,
        account_id: account.id,
        source: 'csv',
        content_sha256: hash,
        statement_date: s.statementDate,
        period_start: s.periodStart,
        period_end: s.periodEnd,
        opening_balance: centsToDecimal(s.openingCents),
        closing_balance: centsToDecimal(s.closingCents),
        extraction_confidence: 1,
        extraction: { note: 'Imported from CSV.' },
        review_issues: issues,
        status: 'needs_review',
        created_by: actorUserId,
      })
      .select('id')
      .single();
    if (error || !st) {
      errors.push(`Statement ${s.statementDate}: could not be saved (${error?.code ?? 'error'}).`);
      continue;
    }
    const { error: lErr } = await client.from('municipal_statement_lines').insert(
      s.lines.map((l, i) => ({
        statement_id: st.id,
        org_id: account.org_id,
        property_id: account.property_id,
        line_no: i + 1,
        line_type: l.lineType,
        service: l.service,
        description: l.description,
        amount: centsToDecimal(l.amountCents),
        quantity: l.quantity,
        unit: l.unit,
        rate: l.rate,
        meter_number: l.meterNumber,
        reading_previous: l.readingPrevious,
        reading_current: l.readingCurrent,
        reading_type: l.readingType,
        line_date: l.lineDate,
        reference: l.reference,
        confidence: 1,
      })),
    );
    if (lErr)
      errors.push(
        `Statement ${s.statementDate}: lines could not be saved (${lErr.code ?? 'error'}).`,
      );
    created.push(st.id);
  }
  return { created, duplicates, errors };
}
