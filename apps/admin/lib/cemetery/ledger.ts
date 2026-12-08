import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';

// Cemetery ledger (migration 193): request schemas and read helpers. Every write is a database function that checks
// the caller's role and the ledger rules (evidence, allocation limits, idempotency, no edits of issued invoices).

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date (YYYY-MM-DD)');
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));
const idempotencyKey = z.string().trim().min(8).max(120).optional().nullable();
const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{0,29}$/);

export const EVIDENCE_TYPES = [
  'bank_statement_line',
  'proof_of_payment',
  'cash_receipt',
  'card_slip',
  'provider_reference',
] as const;
export const EVIDENCE_LABEL: Record<(typeof EVIDENCE_TYPES)[number], string> = {
  bank_statement_line: 'Bank statement line',
  proof_of_payment: 'Proof of payment',
  cash_receipt: 'Cash receipt / cash book',
  card_slip: 'Card machine slip',
  provider_reference: 'Payment provider reference',
};

export const invoiceCreateSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('quote'),
    purchaserId: z.guid(),
    priceBookId: z.guid(),
    selection: z.object({
      items: z
        .array(z.object({ code, quantity: z.number().gt(0).max(10_000).default(1) }))
        .default([]),
      packages: z.array(z.object({ code, optional: z.array(code).default([]) })).default([]),
    }),
    issueDate: isoDate.optional().nullable(),
    dueDate: isoDate.optional().nullable(),
    saleId: z.guid().optional().nullable(),
    notes: optionalText(2000),
    idempotencyKey,
  }),
  z.object({
    mode: z.literal('manual'),
    purchaserId: z.guid(),
    lines: z
      .array(
        z.object({
          description: z.string().trim().min(1).max(300),
          amount: z.number().gt(0).max(100_000_000),
          quantity: z.number().gt(0).max(10_000).default(1),
          taxTreatment: z.enum(['standard', 'zero_rated', 'exempt']).default('standard'),
        }),
      )
      .min(1)
      .max(50),
    reason: z.string().trim().min(3, 'Give the reason for this charge').max(1000),
    issueDate: isoDate.optional().nullable(),
    dueDate: isoDate.optional().nullable(),
    saleId: z.guid().optional().nullable(),
    idempotencyKey,
  }),
]);

export const invoiceActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('void'), reason: z.string().trim().min(3).max(1000) }),
  z.object({
    action: z.literal('credit'),
    amount: z.number().gt(0).max(100_000_000),
    reason: z.string().trim().min(3).max(1000),
    idempotencyKey,
  }),
  z.object({
    action: z.literal('plan'),
    deposit: z.number().min(0).default(0),
    instalments: z.number().int().min(1).max(120),
    frequency: z.enum(['weekly', 'monthly']).default('monthly'),
    firstDue: isoDate,
    feeTotal: z.number().min(0).default(0),
  }),
]);

export const paymentCreateSchema = z.object({
  purchaserId: z.guid(),
  amount: z.number().gt(0).max(100_000_000),
  receivedOn: isoDate,
  method: z.enum(['eft', 'bank_transfer', 'card', 'cash', 'other']),
  evidenceType: z.enum(EVIDENCE_TYPES),
  evidenceRef: z.string().trim().min(3, 'Describe the evidence').max(300),
  reference: optionalText(120),
  allocations: z
    .array(z.object({ invoiceId: z.guid(), amount: z.number().gt(0) }))
    .max(50)
    .optional()
    .nullable(),
  notes: optionalText(2000),
  idempotencyKey,
});

export const allocationSchema = z.object({ invoiceId: z.guid(), amount: z.number().gt(0) });

export const maintenancePlanSchema = z.object({
  purchaserId: z.guid(),
  // Since migration 205 every maintenance charge names the plot (sale) it maintains and starts pending.
  saleId: z.guid(),
  description: z.string().trim().min(1).max(200),
  amount: z.number().gt(0).max(1_000_000),
  frequency: z.enum(['monthly', 'quarterly', 'annually']),
  startDate: isoDate,
  endDate: isoDate.optional().nullable(),
  taxTreatment: z.enum(['standard', 'zero_rated', 'exempt']).default('standard'),
});

export const billingRunSchema = z.object({ period: isoDate });

export interface InvoiceBalanceRow {
  invoice_id: string;
  purchaser_id: string;
  number: string;
  kind: 'invoice' | 'credit_note';
  status: 'issued' | 'void';
  issue_date: string;
  due_date: string;
  gross_total: number;
  paid: number;
  credited: number;
  outstanding: number;
}

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

export async function loadInvoiceBalances(
  supabase: SupabaseClient,
  opts: { purchaserId?: string; openOnly?: boolean; limit?: number } = {},
) {
  let q = supabase
    .from('cemetery_invoice_balances')
    .select(
      'invoice_id, purchaser_id, number, kind, status, issue_date, due_date, gross_total, paid, credited, outstanding',
    )
    .order('issue_date', { ascending: false })
    .order('number', { ascending: false })
    .limit(opts.limit ?? 500);
  if (opts.purchaserId) q = q.eq('purchaser_id', opts.purchaserId);
  if (opts.openOnly) q = q.gt('outstanding', 0);
  const { data, error } = await q;
  if (error) throw new Error(`invoice balances: ${error.message}`);
  return (data ?? []).map((r) => ({
    ...r,
    gross_total: num(r.gross_total),
    paid: num(r.paid),
    credited: num(r.credited),
    outstanding: num(r.outstanding),
  })) as InvoiceBalanceRow[];
}

export async function loadInvoice(supabase: SupabaseClient, id: string) {
  const { data: invoice, error } = await supabase
    .from('cemetery_invoices')
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`invoice: ${error.message}`);
  if (!invoice) return null;
  const [lines, allocations, balance, plan, purchaser] = await Promise.all([
    supabase.from('cemetery_invoice_lines').select('*').eq('invoice_id', id).order('position'),
    supabase
      .from('cemetery_payment_allocations')
      .select(
        'id, amount, created_at, cemetery_ledger_payments(receipt_number, received_on, method)',
      )
      .eq('invoice_id', id)
      .order('created_at'),
    supabase
      .from('cemetery_invoice_balances')
      .select('outstanding, paid, credited')
      .eq('invoice_id', id)
      .maybeSingle(),
    supabase
      .from('cemetery_payment_plans')
      .select(
        'id, deposit, instalments, frequency, first_due, fee_total, status, cemetery_plan_schedule(seq, due_date, amount)',
      )
      .eq('invoice_id', id)
      .eq('status', 'active')
      .maybeSingle(),
    supabase
      .from('cemetery_purchasers')
      .select('id, full_name, address, email, phone')
      .eq('id', invoice.purchaser_id)
      .maybeSingle(),
  ]);
  return {
    invoice,
    lines: lines.data ?? [],
    allocations: allocations.data ?? [],
    balance: {
      outstanding: num(balance.data?.outstanding),
      paid: num(balance.data?.paid),
      credited: num(balance.data?.credited),
    },
    plan: plan.data,
    purchaser: purchaser.data,
  };
}
