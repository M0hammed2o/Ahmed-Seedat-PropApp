import { z } from 'zod';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const money = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^-?\d{1,12}(\.\d{1,2})?$/.test(v), 'Enter an amount like 1234.56');
const services = z
  .array(z.enum(['water', 'electricity', 'sanitation', 'refuse', 'rates', 'other']))
  .min(1);

export const accountCreateSchema = z.object({
  municipalityCode: z.string().trim().min(2).max(60),
  municipalityName: z.string().trim().max(120).nullable().optional(),
  accountNumber: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9 /-]{3,40}$/, 'Letters, digits, spaces, / and - only'),
  accountHolder: z.string().trim().max(160).nullable().optional(),
  serviceAddress: z.string().trim().max(300).nullable().optional(),
  services: services.default(['water', 'electricity']),
  responsibility: z.enum(['landlord', 'tenant', 'shared']).default('landlord'),
});

export const accountUpdateSchema = z
  .object({
    municipalityName: z.string().trim().max(120).nullable(),
    accountHolder: z.string().trim().max(160).nullable(),
    serviceAddress: z.string().trim().max(300).nullable(),
    services,
    responsibility: z.enum(['landlord', 'tenant', 'shared']),
    balanceTolerance: z.number().min(0).max(1000),
    consumptionTolerancePct: z.number().min(0).max(500),
    highUsageRatio: z.number().min(1).max(20),
    paymentLagDays: z.number().int().min(0).max(90),
    /** Verified sender domains for statement e-mails (empty = any sender, flagged for review). */
    statementSenderDomains: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(
            /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
            'A domain such as durban.gov.za',
          ),
      )
      .max(10),
    active: z.boolean(),
  })
  .partial();

export const lineSchema = z.object({
  lineType: z.enum([
    'charge',
    'fixed_charge',
    'vat',
    'interest',
    'payment',
    'refund',
    'reversal',
    'adjustment',
    'other',
  ]),
  service: z
    .enum(['water', 'electricity', 'sanitation', 'refuse', 'rates', 'other'])
    .default('other'),
  description: z.string().trim().min(1).max(300),
  amount: money,
  tariffCode: z.string().trim().max(60).nullable().optional(),
  quantity: z.number().nullable().optional(),
  unit: z.enum(['kL', 'kWh', 'days', 'units']).nullable().optional(),
  rate: z.number().nullable().optional(),
  meterNumber: z.string().trim().max(100).nullable().optional(),
  meterMultiplier: z.number().positive().max(100000).nullable().optional(),
  readingPrevious: z.number().nullable().optional(),
  readingCurrent: z.number().nullable().optional(),
  readingType: z.enum(['actual', 'estimated']).nullable().optional(),
  lineDate: date.nullable().optional(),
  reference: z.string().trim().max(120).nullable().optional(),
});

export const statementFieldsSchema = z.object({
  statementDate: date.nullable().optional(),
  periodStart: date.nullable().optional(),
  periodEnd: date.nullable().optional(),
  dueDate: date.nullable().optional(),
  openingBalance: money.nullable().optional(),
  closingBalance: money.nullable().optional(),
  amountDue: money.nullable().optional(),
  creditBroughtForward: money.nullable().optional(),
  creditCarriedForward: money.nullable().optional(),
  lines: z.array(lineSchema).max(200).optional(),
});

export const statementManualSchema = statementFieldsSchema.extend({
  format: z.literal('manual'),
  statementDate: date,
  periodEnd: date,
  openingBalance: money,
  closingBalance: money,
});

export const statementCsvSchema = z.object({
  format: z.literal('csv'),
  csv: z.string().min(10).max(2_000_000),
});

export const statementActionSchema = z.object({
  action: z.enum(['confirm', 'reject']),
  note: z.string().trim().max(1000).nullable().optional(),
});

export const paymentCreateSchema = z.object({
  paidOn: date,
  amount: money.refine((v) => Number(v) > 0, 'Must be more than zero'),
  reference: z.string().trim().max(120).nullable().optional(),
  method: z.enum(['eft', 'debit_order', 'cash', 'card', 'other']).default('eft'),
});

export const findingActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.enum(['investigate', 'dismiss', 'resolve', 'reopen']),
    note: z.string().trim().max(1000).nullable().optional(),
  }),
  z.object({
    action: z.literal('allocate_tenant_credit'),
    note: z.string().trim().min(3).max(1000),
    allocations: z
      .array(z.object({ leaseId: z.string().uuid(), amount: money }))
      .min(1)
      .max(50),
  }),
]);

export const disputeCreateSchema = z.object({
  findingIds: z.array(z.string().uuid()).min(1).max(30),
});
export const disputeEditSchema = z.object({
  subject: z.string().trim().min(3).max(200),
  body: z.string().trim().min(10).max(20000),
});
export const disputeTransitionSchema = z.object({
  to: z.enum([
    'approved',
    'draft',
    'submitted',
    'acknowledged',
    'resolved',
    'rejected',
    'cancelled',
  ]),
  channel: z.enum(['email', 'manual', 'portal']).optional(),
  reference: z.string().trim().max(120).optional(),
  documentId: z.string().uuid().optional(),
  note: z.string().trim().max(2000).optional(),
  agreedCreditAmount: money.optional(),
});
