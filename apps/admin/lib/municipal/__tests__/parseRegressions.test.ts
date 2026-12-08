import { describe, expect, it } from 'vitest';
import {
  normaliseStatementText,
  parseAmountCents,
  parseQuantity,
  parseStatementText,
} from '../parse';
import {
  checkSender,
  domainAllowed,
  inboundOutcome,
  MAX_INBOUND_ATTEMPTS,
  senderAddress,
  senderDomain,
} from '../inbound';
import { contentMatchesType, isTransientIngestFailure } from '../ingest-rules';

describe('parser regressions (review #18 and the public-sample harness)', () => {
  it('never takes a label word as the account number', () => {
    const p = parseStatementText(
      'Your Bill Details   Account Number   VAT Number\nDate   xxxxxxxx   N/A',
    );
    expect(p.accountNumber).toBeNull();
  });

  it('reads an account number printed under its label', () => {
    const p = parseStatementText('Account Number        VAT Number\n   5009 9988 77          N/A');
    expect(p.accountNumber?.value).toBe('5009 9988 77');
  });

  it('reads "Cr" with no space as a credit', () => {
    expect(parseAmountCents('1,100.00Cr')).toBe(-110_000n);
    expect(parseAmountCents('64.89Cr')).toBe(-6_489n);
    expect(parseAmountCents('1 100.00 CR')).toBe(-110_000n);
  });

  it('ignores step limits and reads thousands separators in quantities', () => {
    const p = parseStatementText('Water step 2 (6-15kl) 9.000kl  @ R 29.93  269.37');
    expect([p.lines[0]!.quantity, p.lines[0]!.unit, p.lines[0]!.rate]).toEqual([9, 'kL', 29.93]);
    expect(parseQuantity('1,234.5')).toBe(1234.5);
    expect(parseQuantity('3,2795')).toBe(3.2795);
  });

  it('rejoins letter-spaced words and spaced decimals, but leaves normal text alone', () => {
    expect(normaliseStatementText('To t a l   625,28')).toBe('Total   625,28');
    expect(normaliseStatementText('24556 . 00000')).toBe('24556.00000');
    expect(normaliseStatementText('go to an office')).toBe('go to an office');
  });

  it('does not treat "Current Charges (Excl. VAT)" as a VAT line', () => {
    const p = parseStatementText('Current Charges (Excl. VAT)   100.00\nVAT @ 15%   15.00');
    expect(p.lines.filter((l) => l.lineType === 'vat').map((l) => l.amountCents)).toEqual([1_500n]);
  });
});

describe('inbound statement e-mail rules', () => {
  it('reads sender addresses and domains', () => {
    expect(senderAddress('"Revenue" <Accounts@Durban.gov.za>')).toBe('accounts@durban.gov.za');
    expect(senderDomain('revline@durban.gov.za')).toBe('durban.gov.za');
    expect(senderDomain('not an address')).toBeNull();
  });

  it('matches verified domains and their subdomains only', () => {
    expect(domainAllowed('mail.durban.gov.za', ['durban.gov.za'])).toBe(true);
    expect(domainAllowed('evildurban.gov.za', ['durban.gov.za'])).toBe(false);
  });

  it('refuses a message whose sender failed authentication, whatever the From line says', () => {
    expect(checkSender('a@durban.gov.za', [], { dmarc: 'fail' }).accept).toBe(false);
    expect(
      checkSender('a@durban.gov.za', ['durban.gov.za'], { spf: 'fail', dkim: 'fail' }).accept,
    ).toBe(false);
  });

  it('with a verified list: other domains refused; listed + authenticated = verified', () => {
    expect(checkSender('x@gmail.com', ['durban.gov.za'], { dkim: 'pass' })).toMatchObject({
      accept: false,
      reason: 'sender_not_allowed',
    });
    expect(checkSender('a@durban.gov.za', ['durban.gov.za'], { dkim: 'pass' })).toMatchObject({
      accept: true,
      verified: true,
      reviewNotes: [],
    });
    const noAuth = checkSender('a@durban.gov.za', ['durban.gov.za'], undefined);
    expect(noAuth.verified).toBe(false);
    expect(noAuth.reviewNotes[0]).toMatch(/did not confirm the sender/);
  });

  it('without a list: accepted for review only, with the reason on the statement', () => {
    const r = checkSender('x@example.com', [], { dkim: 'pass' });
    expect(r).toMatchObject({ accept: true, verified: false });
    expect(r.reviewNotes[0]).toMatch(/not on this account's verified sender list/);
  });

  it('retries temporary failures (503) up to the limit, then stops and leaves it for monitoring', () => {
    expect(
      inboundOutcome({ attachments: 1, imported: 0, transientFailures: 1, attempts: 1 }),
    ).toEqual({ status: 'failed', httpStatus: 503, retry: true });
    expect(
      inboundOutcome({
        attachments: 1,
        imported: 0,
        transientFailures: 1,
        attempts: MAX_INBOUND_ATTEMPTS,
      }),
    ).toEqual({ status: 'failed', httpStatus: 200, retry: false });
    expect(
      inboundOutcome({ attachments: 2, imported: 2, transientFailures: 0, attempts: 2 }).status,
    ).toBe('processed');
    expect(
      inboundOutcome({ attachments: 1, imported: 0, transientFailures: 0, attempts: 1 }).status,
    ).toBe('rejected');
    expect(
      inboundOutcome({ attachments: 0, imported: 0, transientFailures: 0, attempts: 1 }).status,
    ).toBe('no_attachment');
  });

  it('checks file signatures against the declared type', () => {
    expect(contentMatchesType(new TextEncoder().encode('%PDF-1.7\n...'), 'application/pdf')).toBe(
      true,
    );
    expect(contentMatchesType(new TextEncoder().encode('<html>not a pdf'), 'application/pdf')).toBe(
      false,
    );
    expect(
      contentMatchesType(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        'image/png',
      ),
    ).toBe(true);
    expect(contentMatchesType(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), 'image/jpeg')).toBe(false); // an .exe renamed
    expect(isTransientIngestFailure('scan_unavailable')).toBe(true);
    expect(isTransientIngestFailure('scan_refused')).toBe(false);
  });
});
