import { z } from 'zod';

// Cemetery documents (migration 195): request schemas and labels. Uploads go through the protected-storage pipeline
// (malware scan, org-folder paths, server-only writes); issuing rules for rights documents live in the database.

export const CEMETERY_DOC_TYPES = [
  'death_certificate',
  'burial_order',
  'id_document',
  'agreement',
  'proof_of_payment',
  'estate_document',
  'other',
] as const;

export const CEMETERY_DOC_TYPE_LABEL: Record<(typeof CEMETERY_DOC_TYPES)[number], string> = {
  death_certificate: 'Death certificate',
  burial_order: 'Burial order',
  id_document: 'Identity document',
  agreement: 'Signed agreement',
  proof_of_payment: 'Proof of payment',
  estate_document: 'Estate / executor document',
  other: 'Other',
};

export const RIGHTS_DOC_REQUIREMENTS = [
  'death_certificate',
  'burial_order',
  'id_document',
  'agreement',
  'estate_document',
] as const;

export const documentLinksSchema = z
  .object({
    docType: z.enum(CEMETERY_DOC_TYPES),
    title: z.string().trim().min(1).max(200),
    purchaserId: z.guid().optional().nullable(),
    saleId: z.guid().optional().nullable(),
    bookingId: z.guid().optional().nullable(),
    burialId: z.guid().optional().nullable(),
    supersedesId: z.guid().optional().nullable(),
  })
  .refine((d) => d.purchaserId || d.saleId || d.bookingId || d.burialId, {
    message: 'Link the document to a holder, sale, booking or burial',
    path: ['purchaserId'],
  });

export const verifySchema = z.object({
  verified: z.boolean(),
  note: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null)),
});

export const templateSchema = z.object({
  kind: z.enum(['provisional_rights', 'final_rights']),
  title: z.string().trim().min(1).max(200),
  body: z.string().min(1).max(20_000),
});

export const templateUpdateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().min(1).max(20_000),
});

export const approveTemplateSchema = z.object({
  approvalReference: z.string().trim().min(3, 'Record who approved the wording').max(300),
});

export const rightsRulesSchema = z.object({
  finalRequiresFullPayment: z.boolean(),
  finalRequiredDocuments: z.array(z.enum(RIGHTS_DOC_REQUIREMENTS)).max(5),
  finalRequiresBurial: z.boolean(),
  confirm: z.boolean(),
  rulesReference: z
    .string()
    .trim()
    .max(300)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null)),
});

export const issueSchema = z.object({ kind: z.enum(['provisional', 'final']) });
export const revokeSchema = z.object({ reason: z.string().trim().min(3).max(1000) });

/** Placeholders a rights-document template may use (filled from the issue-time snapshot). */
export const TEMPLATE_PLACEHOLDERS = [
  'document_number',
  'issue_date',
  'organisation_name',
  'cemetery_name',
  'grave_reference',
  'section',
  'holder_name',
  'holder_address',
  'sale_number',
  'sale_date',
  'price',
  'paid',
  'balance',
  'deceased_name',
  'burial_date',
] as const;
