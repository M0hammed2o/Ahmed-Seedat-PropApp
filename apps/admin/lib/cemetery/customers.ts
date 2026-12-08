import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizePhoneToE164 } from '@/lib/phone';

// Customers and families (migration 192): family members / beneficiaries / representatives, the consent ledger and
// transfers of burial rights. The database enforces every rule (four-eyes approval, immutable consent, holder changes
// only through transfers); these schemas give field-level answers.

import {
  CONSENT_CHANNELS,
  CONSENT_PURPOSES,
  PERSON_ROLES,
  TRANSFER_REASONS,
} from '@/lib/cemetery/customerTerms';

export * from '@/lib/cemetery/customerTerms';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date (YYYY-MM-DD)');

const phone = z
  .string()
  .trim()
  .max(40)
  .optional()
  .nullable()
  .transform((v, ctx) => {
    if (!v) return null;
    const e164 = normalizePhoneToE164(v);
    if (!e164) {
      ctx.addIssue({ code: 'custom', message: 'Enter a number like 082 123 4567 or +27821234567' });
      return z.NEVER;
    }
    return e164;
  });

export const personSchema = z.object({
  fullName: z.string().trim().min(1, 'Enter the full name').max(200),
  relationship: optionalText(80),
  roles: z.array(z.enum(PERSON_ROLES)).min(1, 'Choose at least one role').max(4),
  phone,
  email: z
    .union([z.literal(''), z.string().trim().email('Enter a valid e-mail address').max(254)])
    .optional()
    .nullable()
    .transform((v) => (v ? v : null)),
  preferredLanguage: z.enum(['en', 'zu']).default('en'),
  dateOfBirth: isoDate.optional().nullable(),
  notes: optionalText(2000),
});

export const personUpdateSchema = personSchema
  .partial()
  .extend({ archived: z.boolean().optional() });

export function personRow(d: Partial<z.infer<typeof personSchema>>) {
  const row: Record<string, unknown> = {};
  if (d.fullName !== undefined) row.full_name = d.fullName;
  if (d.relationship !== undefined) row.relationship = d.relationship;
  if (d.roles !== undefined) row.roles = Array.from(new Set(d.roles));
  if (d.phone !== undefined) row.phone_e164 = d.phone;
  if (d.email !== undefined) row.email = d.email;
  if (d.preferredLanguage !== undefined) row.preferred_language = d.preferredLanguage;
  if (d.dateOfBirth !== undefined) row.date_of_birth = d.dateOfBirth || null;
  if (d.notes !== undefined) row.notes = d.notes;
  return row;
}

export const consentSchema = z.object({
  personId: z.guid().optional().nullable(),
  channel: z.enum(CONSENT_CHANNELS),
  purpose: z.enum(CONSENT_PURPOSES),
  granted: z.boolean(),
  source: z.enum(['staff', 'paper_form', 'web', 'whatsapp', 'sms']),
  evidence: optionalText(500),
});

export const transferRequestSchema = z.object({
  toPurchaserId: z.guid(),
  reason: z.enum(TRANSFER_REASONS),
  effectiveDate: isoDate.optional().nullable(),
  notes: optionalText(2000),
});

export const transferDecisionSchema = z.object({
  decision: z.enum(['approve', 'reject', 'cancel']),
  note: optionalText(2000),
});

export interface PersonRow {
  id: string;
  full_name: string;
  relationship: string | null;
  roles: (typeof PERSON_ROLES)[number][];
  phone_e164: string | null;
  email: string | null;
  preferred_language: 'en' | 'zu';
  date_of_birth: string | null;
  notes: string | null;
  archived_at: string | null;
}

export interface ConsentCurrentRow {
  purchaser_id: string | null;
  person_id: string | null;
  channel: (typeof CONSENT_CHANNELS)[number];
  purpose: (typeof CONSENT_PURPOSES)[number];
  granted: boolean;
  source: string;
  recorded_at: string;
}

export interface TransferRow {
  id: string;
  sale_id: string;
  from_purchaser_id: string;
  to_purchaser_id: string;
  reason: (typeof TRANSFER_REASONS)[number];
  effective_date: string;
  notes: string | null;
  status: 'requested' | 'approved' | 'rejected' | 'cancelled';
  requested_by: string | null;
  requested_at: string;
  decided_at: string | null;
  decision_note: string | null;
}

/** Family, consents and transfers for one rights holder (RLS decides what the caller may see). */
export async function loadCustomerExtras(supabase: SupabaseClient, purchaserId: string) {
  const [people, transfers] = await Promise.all([
    supabase
      .from('cemetery_people')
      .select(
        'id, full_name, relationship, roles, phone_e164, email, preferred_language, date_of_birth, notes, archived_at',
      )
      .eq('purchaser_id', purchaserId)
      .order('archived_at', { ascending: true, nullsFirst: true })
      .order('full_name'),
    supabase
      .from('cemetery_rights_transfers')
      .select(
        'id, sale_id, from_purchaser_id, to_purchaser_id, reason, effective_date, notes, status, requested_by, requested_at, decided_at, decision_note',
      )
      .or(`from_purchaser_id.eq.${purchaserId},to_purchaser_id.eq.${purchaserId}`)
      .order('requested_at', { ascending: false }),
  ]);
  if (people.error) throw new Error(`people: ${people.error.message}`);
  if (transfers.error) throw new Error(`transfers: ${transfers.error.message}`);
  const personIds = (people.data ?? []).map((p) => p.id as string);
  const subjects = [`purchaser_id.eq.${purchaserId}`];
  if (personIds.length) subjects.push(`person_id.in.(${personIds.join(',')})`);
  const consents = await supabase
    .from('cemetery_consent_current')
    .select('purchaser_id, person_id, channel, purpose, granted, source, recorded_at')
    .or(subjects.join(','));
  if (consents.error) throw new Error(`consents: ${consents.error.message}`);
  return {
    people: (people.data ?? []) as PersonRow[],
    consents: (consents.data ?? []) as ConsentCurrentRow[],
    transfers: (transfers.data ?? []) as TransferRow[],
  };
}
