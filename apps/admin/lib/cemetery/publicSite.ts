import { z } from 'zod';
import { normalizePhoneToE164 } from '@/lib/phone';

// Public website + holder portal (migrations 200/201): request schemas and pure helpers shared by the routes, the
// hosted pages and the tests. Nothing here talks to the database or holds a secret.

export const PUBLIC_KEY = /^[0-9a-f]{36}$/;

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

const email = z
  .union([z.literal(''), z.string().trim().email('Enter a valid e-mail address').max(254)])
  .optional()
  .nullable()
  .transform((v) => (v ? v.toLowerCase() : null));

export const enquirySchema = z
  .object({
    key: z.string().regex(PUBLIC_KEY, 'Unknown website key'),
    kind: z.enum(['enquiry', 'reservation_request']),
    fullName: z.string().trim().min(2, 'Enter your name').max(200),
    phone,
    email,
    preferredChannel: z.enum(['phone', 'whatsapp', 'sms', 'email']).optional(),
    cemeteryId: z.string().uuid().optional().nullable(),
    sectionCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{1,6}$/)
      .optional()
      .nullable(),
    packageCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/)
      .optional()
      .nullable(),
    gravesWanted: z.number().int().min(1).max(20).optional().nullable(),
    message: z.string().trim().max(2000).optional().nullable(),
    consent: z.literal(true, { message: 'Tick the box to agree to be contacted' }),
    consentText: z.string().min(20).max(2000),
    // Honeypot: a field people never see. Anything typed into it is a bot.
    website: z.string().max(0).optional(),
    // Milliseconds the form was open before sending (hosted form only); very fast submissions are bots.
    elapsedMs: z.number().int().min(0).optional(),
    captchaToken: z.string().max(4096).optional(),
  })
  .refine((d) => d.phone || d.email, {
    message: 'Enter a phone number or an e-mail address',
    path: ['phone'],
  });

export type EnquiryInput = z.infer<typeof enquirySchema>;

/** Minimum time a person needs to fill the hosted form; faster is treated as automated. */
export const MIN_FORM_MS = 2500;

export function enquiryPayload(d: EnquiryInput, source: 'website' | 'hosted_form') {
  return {
    full_name: d.fullName,
    phone_e164: d.phone ?? null,
    email: d.email ?? null,
    preferred_channel: d.preferredChannel ?? null,
    cemetery_id: d.cemeteryId ?? null,
    section_code: d.sectionCode ?? null,
    package_code: d.packageCode ?? null,
    graves_wanted: d.gravesWanted ?? null,
    message: d.message ?? null,
    consent: d.consent,
    consent_text: d.consentText,
    source,
  };
}

export const portalStartSchema = z.object({
  key: z.string().regex(PUBLIC_KEY),
  contact: z.string().trim().min(3).max(254),
  siteReference: z.string().trim().min(1, 'Enter the grave reference').max(40),
});

export const portalVerifySchema = z.object({
  key: z.string().regex(PUBLIC_KEY),
  challengeId: z.string().uuid(),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code'),
});

export const portalMockPaySchema = z.object({
  key: z.string().regex(PUBLIC_KEY),
  invoiceId: z.string().uuid(),
  outcome: z.enum(['mock_succeeded', 'mock_failed']),
});

/** A phone number (any common SA format) becomes E.164; an e-mail is lower-cased; anything else is null. */
export function normaliseContact(input: string): string | null {
  const v = input.trim();
  if (v.includes('@')) return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v.toLowerCase() : null;
  return normalizePhoneToE164(v);
}

/** The CORS origin to echo back, or null when the caller's origin is not on the organisation's allow-list. */
export function allowedOrigin(origin: string | null, allowList: readonly string[]): string | null {
  if (!origin) return null;
  const o = origin.trim().toLowerCase().replace(/\/$/, '');
  return allowList.includes(o) ? o : null;
}

export const PORTAL_COOKIE = 'cem_portal';

/** Cookie value binds the session token to the website key it was issued for. */
export function portalCookieValue(key: string, token: string) {
  return `${key}.${token}`;
}

export function tokenFromPortalCookie(value: string | undefined, key: string): string | null {
  if (!value) return null;
  const [k, t] = value.split('.');
  if (k !== key || !t || !/^[0-9a-f]{64}$/.test(t)) return null;
  return t;
}

export type PublicCatalogue = {
  cemeteries: {
    id: string;
    name: string;
    city: string | null;
    province: string | null;
    packages:
      | {
          code: string;
          name: string;
          description: string | null;
          currency: 'ZAR';
          total: number;
          vat_included: boolean;
          lines: { name: string; amount: number }[];
        }[]
      | null;
    sections:
      { code: string; name: string; available: number; by_type: Record<string, number> }[] | null;
  }[];
  accepts_enquiries: boolean;
  accepts_reservation_requests: boolean;
  consent_text: string | null;
  portal_enabled: boolean;
};

export type PortalOverview = {
  holder: { full_name: string; phone: string | null; email: string | null };
  session_expires_at: string;
  graves: {
    sale_number: string;
    sale_date: string;
    status: string;
    tenure_model: string;
    site_reference: string;
    site_type: string;
    cemetery: string;
    section: string;
    price: number;
    balance_due: number;
    /** Only when the cemetery publishes locations and this grave's survey coordinates were verified (migration 215). */
    location?: { latitude: number; longitude: number } | null;
  }[];
  invoices: {
    id: string;
    number: string;
    issue_date: string;
    due_date: string;
    total: number;
    outstanding: number;
  }[];
  payments: { receipt: string; date: string; amount: number }[];
  rights_documents: { kind: string; number: string; issued_at: string; site_reference: string }[];
  burials: { site_reference: string; deceased_name: string; burial_date: string }[] | null;
  test_payments: {
    reference: string;
    amount: number;
    outcome: 'mock_succeeded' | 'mock_failed';
    created_at: string;
    invoice_number: string;
  }[];
  online_payments: { live: false; test_mode: boolean };
};

export const publicSettingsSchema = z
  .object({
    enabled: z.boolean(),
    publishPrices: z.boolean(),
    publishAvailability: z.boolean(),
    acceptEnquiries: z.boolean(),
    acceptReservationRequests: z.boolean(),
    publishedCemeteryIds: z.array(z.string().uuid()).max(50),
    publishedPackageCodes: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/, 'Use package codes like STD'),
      )
      .max(50),
    enquiryConsentText: z.string().trim().max(2000).optional().nullable(),
    allowedOrigins: z
      .array(
        z
          .string()
          .trim()
          .regex(/^https:\/\/[a-z0-9.-]+(:\d{2,5})?\/?$/i, 'Use https://www.example.co.za'),
      )
      .max(10),
    enquiryRetentionDays: z.number().int().min(30).max(3650).optional().nullable(),
    portalEnabled: z.boolean(),
    portalShowBurials: z.boolean(),
    mockPaymentsEnabled: z.boolean(),
  })
  .refine(
    (d) =>
      !(d.acceptEnquiries || d.acceptReservationRequests) ||
      (d.enquiryConsentText ?? '').trim().length >= 20,
    {
      message: 'Enter the consent wording your client has approved before accepting enquiries',
      path: ['enquiryConsentText'],
    },
  );

export type PublicSettingsInput = z.infer<typeof publicSettingsSchema>;

export function publicSettingsPayload(d: PublicSettingsInput) {
  return {
    enabled: d.enabled,
    publish_prices: d.publishPrices,
    publish_availability: d.publishAvailability,
    accept_enquiries: d.acceptEnquiries,
    accept_reservation_requests: d.acceptReservationRequests,
    published_cemetery_ids: d.publishedCemeteryIds,
    published_package_codes: d.publishedPackageCodes,
    enquiry_consent_text: d.enquiryConsentText ?? null,
    allowed_origins: d.allowedOrigins,
    enquiry_retention_days: d.enquiryRetentionDays ?? null,
    portal_enabled: d.portalEnabled,
    portal_show_burials: d.portalShowBurials,
    mock_payments_enabled: d.mockPaymentsEnabled,
  };
}

export const handleEnquirySchema = z.object({
  status: z.enum(['in_progress', 'converted', 'closed', 'spam']),
  note: z.string().trim().max(2000).optional().nullable(),
  purchaserId: z.string().uuid().optional().nullable(),
});
