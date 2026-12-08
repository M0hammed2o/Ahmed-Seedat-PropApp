import { z } from 'zod';

// Accounting cutover (TD-100, migration 239): shared schemas and the import prefill.
//
// A cutover brings a landlord's financial position into Proplyst at an agreed date as OPENING
// BALANCES (never alongside historical transactions for the same amounts). The database does every
// check that matters (permissions, never-both, duplicates, approval hash); this module only shapes
// requests and turns an imported rental schedule into a starting point for review.

export const CUTOVER_LINE_KINDS = [
  'tenant_debit',
  'tenant_credit',
  'deposit_held',
  'unallocated_receipt',
  'historical_receipt',
] as const;
export type CutoverLineKind = (typeof CUTOVER_LINE_KINDS)[number];

export const CUTOVER_KIND_LABELS: Record<CutoverLineKind, string> = {
  tenant_debit: 'Owed by tenant',
  tenant_credit: 'Tenant in credit',
  deposit_held: 'Deposit held',
  unallocated_receipt: 'Unallocated receipt',
  historical_receipt: 'Historical receipt (evidence only)',
};

export const CUTOVER_STATUS_LABELS: Record<string, string> = {
  draft: 'Draft',
  approved: 'Approved — not yet posted',
  posted: 'Posted',
  reversed: 'Reversed',
  cancelled: 'Cancelled',
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const money = z
  .number()
  .positive()
  .max(99_999_999.99)
  .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'At most two decimals');

export const cutoverCreateSchema = z
  .object({
    cutoverDate: isoDate,
    label: z.string().trim().min(1).max(200),
    sourceDescription: z.string().trim().max(500).nullish(),
    sourceReference: z.string().trim().max(200).nullish(),
    importId: z.string().uuid().nullish(),
  })
  .strict();

export const cutoverLineSchema = z
  .object({
    kind: z.enum(CUTOVER_LINE_KINDS),
    category: z.enum(['rent', 'utilities', 'other']).optional(),
    tenantId: z.string().uuid().nullish(),
    leaseId: z.string().uuid().nullish(),
    propertyId: z.string().uuid().nullish(),
    amount: money,
    description: z.string().trim().min(1).max(300),
    sourceReference: z.string().trim().max(200).nullish(),
    evidenceDate: isoDate.nullish(),
    status: z.enum(['included', 'excluded']).optional(),
    exclusionReason: z.string().trim().max(300).nullish(),
  })
  .strict()
  .refine((l) => l.status !== 'excluded' || Boolean(l.exclusionReason), {
    message: 'Say why the line is excluded.',
    path: ['exclusionReason'],
  });

export const cutoverLinesSchema = z
  .object({ lines: z.array(cutoverLineSchema).max(2000) })
  .strict();

export const cutoverActionSchema = z
  .object({
    note: z.string().trim().max(500).nullish(),
    reason: z.string().trim().max(500).nullish(),
  })
  .strict();

export const applyCreditSchema = z.object({ invoiceId: z.string().uuid(), amount: money }).strict();

export type CutoverLineInput = z.infer<typeof cutoverLineSchema>;

/** One staged row of a committed rental-schedule import (only the fields the prefill needs). */
export interface ImportRowForPrefill {
  sourceKey: string;
  sourceRow: number;
  recordClass: string;
  tenantId: string | null;
  tenantName: string | null;
  propertyId: string | null;
  amounts: Record<string, { displayed?: string | null; calculated?: string | null } | undefined>;
}

export interface PrefillResult {
  lines: CutoverLineInput[];
  skipped: Array<{ sourceKey: string; reason: string }>;
}

function amountOf(row: ImportRowForPrefill, field: string): number | null {
  const a = row.amounts[field];
  const text = a?.displayed ?? a?.calculated ?? null;
  if (text === null || text === undefined || text === '') return null;
  const n = Number(text);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/**
 * Turns a committed rental-schedule import into DRAFT cutover lines for review. Every line starts
 * EXCLUDED with the reason "unverified figure from the imported schedule": nothing from a
 * spreadsheet becomes an opening balance until a person has checked and included it, and the batch
 * is approved. Tenants without a lease or rental agreement are skipped (an opening balance needs
 * one to be collectable). Suspense columns are never guessed into a line.
 */
export function prefillCutoverLinesFromImport(
  rows: ImportRowForPrefill[],
  leaseByTenant: Map<string, string>,
): PrefillResult {
  const lines: CutoverLineInput[] = [];
  const skipped: PrefillResult['skipped'] = [];
  for (const row of rows) {
    if (row.recordClass !== 'tenant' || !row.tenantId) continue;
    const outstanding = amountOf(row, 'outstandingBalance');
    const deposit = amountOf(row, 'deposit');
    const receipt = amountOf(row, 'receipt');
    const suspense = amountOf(row, 'suspense');
    const lease = leaseByTenant.get(row.tenantId) ?? null;
    const reason = `Unverified figure from the imported schedule (${row.sourceKey}); include it only after checking.`;
    const who = row.tenantName ?? 'Tenant';
    const needsLease =
      (outstanding !== null && outstanding !== 0) || (deposit !== null && deposit > 0);
    if (needsLease && !lease) {
      skipped.push({
        sourceKey: row.sourceKey,
        reason: `${who} has no lease or rental agreement yet; set up billing first.`,
      });
    }
    if (lease && outstanding !== null && outstanding !== 0) {
      lines.push({
        kind: outstanding > 0 ? 'tenant_debit' : 'tenant_credit',
        category: 'other',
        tenantId: row.tenantId,
        leaseId: lease,
        propertyId: row.propertyId,
        amount: Math.abs(outstanding),
        description:
          outstanding > 0
            ? `${who}: balance owing per schedule`
            : `${who}: balance in credit per schedule`,
        sourceReference: row.sourceKey,
        status: 'excluded',
        exclusionReason: reason,
      });
    }
    if (lease && deposit !== null && deposit > 0) {
      lines.push({
        kind: 'deposit_held',
        tenantId: row.tenantId,
        leaseId: lease,
        propertyId: row.propertyId,
        amount: deposit,
        description: `${who}: deposit held per schedule`,
        sourceReference: row.sourceKey,
        status: 'excluded',
        exclusionReason: reason,
      });
    }
    if (receipt !== null && receipt !== 0) {
      lines.push({
        kind: 'historical_receipt',
        tenantId: row.tenantId,
        propertyId: row.propertyId,
        amount: Math.abs(receipt),
        description: `${who}: receipt per schedule`,
        sourceReference: row.sourceKey,
        status: 'excluded',
        exclusionReason: reason,
      });
    }
    if (suspense !== null && suspense !== 0) {
      skipped.push({
        sourceKey: row.sourceKey,
        reason: `${who}: a suspense amount is not brought in automatically; add it by hand if it is real.`,
      });
    }
  }
  return { lines, skipped };
}
