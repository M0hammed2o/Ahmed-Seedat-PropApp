import { z } from 'zod';

// Plot-level maintenance and collections (migration 202): request schemas and row types. Every write is a database
// function that checks the caller's role and the billing rules (sold plot, current holder, one plan per plot,
// confirmation before billing, append-only contact log).

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date (YYYY-MM-DD)');

export const enrolSchema = z.object({
  cemeteryId: z.guid(),
  amount: z.number().gt(0).max(100_000),
  startDate: isoDate,
  description: z.string().trim().min(1).max(200).default('Grave maintenance'),
  dryRun: z.boolean().default(true),
});

export const confirmPlansSchema = z.object({
  planIds: z.array(z.guid()).min(1).max(2000),
  note: z.string().trim().min(1, 'Give a note').max(500),
});

export const setPayerSchema = z.object({
  purchaserId: z.guid(),
  note: z.string().trim().min(1, 'Give a note').max(500),
});

export const maintenanceStandardSchema = z.object({
  cemeteryId: z.guid(),
  amount: z.number().gt(0).max(100_000).nullable(),
});

export const designationSchema = z.object({
  kind: z.enum(['internal', 'exempt']).nullable(),
  reason: z.string().trim().min(1, 'Give a reason').max(500),
});

export type RegisterCategory =
  | 'customer_billable'
  | 'awaiting_confirmation'
  | 'suspended'
  | 'exempt'
  | 'internal'
  | 'unassigned';

export const CATEGORY_LABEL: Record<RegisterCategory, string> = {
  customer_billable: 'Customer-billable',
  awaiting_confirmation: 'Awaiting payer confirmation',
  suspended: 'Charge suspended',
  exempt: 'Exempt',
  internal: 'Park-maintained (internal)',
  unassigned: 'Sold, no charge or decision',
};

export interface RegisterRow {
  site_id: string;
  reference: string;
  section_code: string;
  sale_status: string;
  burial_status: string;
  holder_id: string | null;
  holder_name: string | null;
  plan_id: string | null;
  plan_status: string | null;
  plan_amount: number | null;
  payer_id: string | null;
  payer_name: string | null;
  responsible_basis: string | null;
  designation: 'internal' | 'exempt' | null;
  designation_reason: string | null;
  category: RegisterCategory;
}

export interface SummaryRow {
  category: RegisterCategory;
  plots: number;
  reserved: number;
  occupied: number;
  billed_monthly: number;
  value_at_standard: number | null;
}

export const CONTACT_CHANNELS = [
  'phone',
  'sms',
  'whatsapp',
  'email',
  'in_person',
  'letter',
] as const;
export const CONTACT_OUTCOMES = [
  'reached',
  'no_answer',
  'wrong_number',
  'promise_to_pay',
  'dispute',
  'arrangement_requested',
  'paid_already',
  'do_not_call',
] as const;

export const OUTCOME_LABEL: Record<(typeof CONTACT_OUTCOMES)[number], string> = {
  reached: 'Reached',
  no_answer: 'No answer',
  wrong_number: 'Wrong number',
  promise_to_pay: 'Promise to pay',
  dispute: 'Disputes the debt',
  arrangement_requested: 'Wants an arrangement',
  paid_already: 'Says already paid',
  do_not_call: 'Do not call',
};

export const contactSchema = z
  .object({
    purchaserId: z.guid(),
    channel: z.enum(CONTACT_CHANNELS),
    outcome: z.enum(CONTACT_OUTCOMES),
    promiseDate: isoDate.optional().nullable(),
    promiseAmount: z.number().gt(0).max(1_000_000).optional().nullable(),
    notes: z.string().trim().max(1000).optional().nullable(),
  })
  .refine((d) => (d.outcome === 'promise_to_pay') === Boolean(d.promiseDate), {
    message: 'A promise to pay needs a date (and only a promise has one)',
    path: ['promiseDate'],
  })
  .refine(
    (d) =>
      !d.promiseDate ||
      (d.promiseDate >= sastToday() && d.promiseDate <= sastToday(Date.now() + 90 * 86_400_000)),
    { message: 'A promise date must be between today and 90 days from now', path: ['promiseDate'] },
  );

/** Today's date in South Africa (UTC+2, no daylight saving), as YYYY-MM-DD. */
function sastToday(now: number = Date.now()): string {
  return new Date(now + 2 * 3_600_000).toISOString().slice(0, 10);
}

export interface EnrolSummary {
  dry_run: boolean;
  sites: number;
  to_enrol: number;
  skipped_not_sold: number;
  skipped_already_enrolled: number;
  skipped_holder_archived: number;
  monthly_value_when_confirmed: number;
}

export interface ReconciliationRow {
  site_id: string;
  reference: string;
  sold: boolean;
  occupied: boolean;
  holder_id: string | null;
  holder_name: string | null;
  plan_id: string | null;
  plan_status: string | null;
  payer_id: string | null;
  payer_name: string | null;
  responsible_basis: string | null;
  issue:
    | 'ok'
    | 'unsold'
    | 'not_enrolled'
    | 'pending_confirmation'
    | 'holder_changed'
    | 'suspended'
    | 'plan_on_unsold_plot';
}

export const ISSUE_LABEL: Record<ReconciliationRow['issue'], string> = {
  ok: 'Billing correctly',
  unsold: 'Unsold — not billed',
  not_enrolled: 'Sold, no maintenance plan',
  pending_confirmation: 'Awaiting payer confirmation',
  holder_changed: 'Rights holder changed — re-confirm payer',
  suspended: 'Suspended',
  plan_on_unsold_plot: 'Plan on an unsold plot — review',
};

export interface ArrearsRow {
  purchaser_id: string;
  full_name: string;
  phone_e164: string | null;
  overdue_total: number;
  outstanding_total: number;
  maintenance_overdue: number;
  overdue_invoices: number;
  oldest_due: string;
  days_overdue: number;
  bucket_0_30: number;
  bucket_31_60: number;
  bucket_61_90: number;
  bucket_90_plus: number;
  has_arrangement: boolean;
  last_contact_at: string | null;
  last_outcome: string | null;
  promise_date: string | null;
  promise_status: 'pending' | 'kept' | 'broken' | null;
  priority: number;
}
