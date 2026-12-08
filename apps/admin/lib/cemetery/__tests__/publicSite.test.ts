import { describe, expect, it } from 'vitest';
import {
  allowedOrigin,
  enquiryPayload,
  enquirySchema,
  normaliseContact,
  portalCookieValue,
  publicSettingsSchema,
  tokenFromPortalCookie,
} from '@/lib/cemetery/publicSite';

const KEY = 'a'.repeat(36);
const CONSENT = 'TEST WORDING: I agree to be contacted about this enquiry.';

describe('enquirySchema', () => {
  const base = {
    key: KEY,
    kind: 'enquiry',
    fullName: 'Ann Visitor',
    phone: '082 123 4567',
    consent: true,
    consentText: CONSENT,
  };

  it('normalises a South African number to E.164 and lower-cases e-mail', () => {
    const r = enquirySchema.safeParse({ ...base, email: 'Ann@Example.TEST' });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.phone).toBe('+27821234567');
      expect(r.data.email).toBe('ann@example.test');
    }
  });

  it('requires a phone number or an e-mail address', () => {
    expect(enquirySchema.safeParse({ ...base, phone: '' }).success).toBe(false);
  });

  it('requires the consent box to be ticked', () => {
    expect(enquirySchema.safeParse({ ...base, consent: false }).success).toBe(false);
  });

  it('rejects a filled honeypot field', () => {
    expect(enquirySchema.safeParse({ ...base, website: 'http://spam.example' }).success).toBe(
      false,
    );
  });

  it('rejects a malformed website key', () => {
    expect(enquirySchema.safeParse({ ...base, key: 'not-a-key' }).success).toBe(false);
  });

  it('builds the database payload with the consent wording and source', () => {
    const r = enquirySchema.parse({ ...base, gravesWanted: 2, kind: 'reservation_request' });
    expect(enquiryPayload(r, 'hosted_form')).toMatchObject({
      full_name: 'Ann Visitor',
      phone_e164: '+27821234567',
      graves_wanted: 2,
      consent: true,
      consent_text: CONSENT,
      source: 'hosted_form',
    });
  });
});

describe('normaliseContact', () => {
  it('accepts a phone number or an e-mail and rejects anything else', () => {
    expect(normaliseContact('0821234567')).toBe('+27821234567');
    expect(normaliseContact(' Holder@Example.test ')).toBe('holder@example.test');
    expect(normaliseContact('A-012')).toBeNull();
  });
});

describe('allowedOrigin', () => {
  it('echoes only an exact allow-listed origin', () => {
    const list = ['https://www.example.co.za'];
    expect(allowedOrigin('https://www.example.co.za/', list)).toBe('https://www.example.co.za');
    expect(allowedOrigin('https://evil.example', list)).toBeNull();
    expect(allowedOrigin('https://www.example.co.za.evil.example', list)).toBeNull();
    expect(allowedOrigin(null, list)).toBeNull();
  });
});

describe('portal cookie', () => {
  const token = 'f'.repeat(64);
  it('binds the token to the website key it was issued for', () => {
    const value = portalCookieValue(KEY, token);
    expect(tokenFromPortalCookie(value, KEY)).toBe(token);
    expect(tokenFromPortalCookie(value, 'b'.repeat(36))).toBeNull();
    expect(tokenFromPortalCookie(`${KEY}.short`, KEY)).toBeNull();
    expect(tokenFromPortalCookie(undefined, KEY)).toBeNull();
  });
});

describe('publicSettingsSchema', () => {
  const base = {
    enabled: true,
    publishPrices: true,
    publishAvailability: true,
    acceptEnquiries: false,
    acceptReservationRequests: false,
    publishedCemeteryIds: [],
    publishedPackageCodes: ['STD'],
    allowedOrigins: ['https://www.example.co.za'],
    portalEnabled: false,
    portalShowBurials: false,
    mockPaymentsEnabled: false,
  };

  it('refuses to accept enquiries without client-approved consent wording', () => {
    expect(publicSettingsSchema.safeParse({ ...base, acceptEnquiries: true }).success).toBe(false);
    expect(
      publicSettingsSchema.safeParse({
        ...base,
        acceptEnquiries: true,
        enquiryConsentText: CONSENT,
      }).success,
    ).toBe(true);
  });

  it('refuses a plain-http website origin', () => {
    expect(
      publicSettingsSchema.safeParse({ ...base, allowedOrigins: ['http://example.co.za'] }).success,
    ).toBe(false);
  });
});
