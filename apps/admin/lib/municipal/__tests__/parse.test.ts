import { describe, expect, it } from 'vitest';
import {
  csvRows,
  parseAmountCents,
  parseDate,
  parseStatementCsv,
  parseStatementText,
} from '../parse';

// Synthetic statement text in a typical South African municipal layout (not a real account).
const SAMPLE = `
CITY OF EXAMPLE METROPOLITAN MUNICIPALITY
TAX INVOICE / STATEMENT OF ACCOUNT
Account Number: 5001 2345 67
Statement Date: 28/10/2026
Due Date: 15 Nov 2026
Billing Period: 25/09/2026 to 25/10/2026
Previous Balance                         R 1 250,00
Payment Received - Thank you            -R 1 250,00
Water consumption 18 kl (actual)           R 540,00
Sanitation                                 R 210,00
Refuse removal                             R 250,00
Electricity 400 kWh (estimated)          R 1 400,00
VAT                                        R 360,00
Total Amount Due                         R 2 760,00
`;

describe('parseDate / parseAmountCents', () => {
  it('reads the common SA date formats and rejects impossible dates', () => {
    expect(parseDate('28/10/2026')).toBe('2026-10-28');
    expect(parseDate('2026-10-28')).toBe('2026-10-28');
    expect(parseDate('15 Nov 2026')).toBe('2026-11-15');
    expect(parseDate('31/02/2026')).toBeNull();
    expect(parseDate('yesterday')).toBeNull();
  });

  it('reads rand amounts with spaces, commas, CR suffixes and brackets', () => {
    expect(parseAmountCents('R 1 250,00')).toBe(125_000n);
    expect(parseAmountCents('1,250.00')).toBe(125_000n);
    expect(parseAmountCents('1 150.00 CR')).toBe(-115_000n);
    expect(parseAmountCents('(99.95)')).toBe(-9_995n);
    expect(parseAmountCents('-R 10,50')).toBe(-1_050n);
    expect(parseAmountCents('R12')).toBe(1_200n);
    expect(parseAmountCents('abc')).toBeNull();
  });
});

describe('parseStatementText', () => {
  it('extracts the header fields with evidence, and the service lines', () => {
    const p = parseStatementText(SAMPLE, { expectedAccountNumber: '5001234567' });
    expect(p.accountNumber?.value.replace(/\s/g, '')).toBe('5001234567');
    expect(p.statementDate?.value).toBe('2026-10-28');
    expect(p.dueDate?.value).toBe('2026-11-15');
    expect(p.periodStart?.value).toBe('2026-09-25');
    expect(p.periodEnd?.value).toBe('2026-10-25');
    expect(p.openingBalanceCents?.value).toBe(125_000n);
    expect(p.closingBalanceCents?.value).toBe(276_000n);
    expect(p.openingBalanceCents?.evidence).toContain('Previous Balance');
    const byService = Object.fromEntries(p.lines.map((l) => [l.service + ':' + l.lineType, l]));
    expect(byService['water:charge']).toMatchObject({
      amountCents: 54_000n,
      quantity: 18,
      unit: 'kL',
      readingType: 'actual',
    });
    expect(byService['electricity:charge']).toMatchObject({
      quantity: 400,
      unit: 'kWh',
      readingType: 'estimated',
    });
    expect(byService['other:payment']!.amountCents).toBe(-125_000n);
    // 1250 - 1250 + 540 + 210 + 250 + 1400 + 360 = 2760: the lines reconcile, so no arithmetic issue.
    expect(p.issues).toEqual([]);
    expect(p.confidence).toBeGreaterThanOrEqual(0.85);
  });

  it('flags an account-number mismatch and missing fields for human review', () => {
    const p = parseStatementText(SAMPLE, { expectedAccountNumber: '9999999999' });
    expect(p.issues.join(' ')).toMatch(/does not match this account/);
    const partial = parseStatementText('Account Number: 123456\nTotal Due R 50,00');
    expect(partial.confidence).toBe(0);
    expect(partial.issues).toEqual(
      expect.arrayContaining([
        'Statement date not found.',
        'Opening (previous) balance not found.',
      ]),
    );
  });

  it('lowers confidence when the document shows conflicting values', () => {
    const p = parseStatementText(SAMPLE + '\nStatement Date: 01/11/2026\n');
    expect(p.statementDate?.confidence).toBeLessThan(0.6);
    expect(p.issues.join(' ')).toMatch(/More than one different statement date/);
  });

  it('notices when recognised lines do not add up (an unrecognised line)', () => {
    const p = parseStatementText(
      SAMPLE.replace(
        'Refuse removal                             R 250,00\n',
        'Fire levy R 250,00\n',
      ),
    );
    expect(p.issues.join(' ')).toMatch(/do not add up/);
  });
});

describe('parseStatementCsv', () => {
  const header =
    'account_number,statement_date,period_start,period_end,opening_balance,closing_balance,line_type,service,description,amount,quantity,unit,rate,meter_number,reading_previous,reading_current,reading_type,line_date,reference';

  it('groups rows into statements and keeps every line', () => {
    const csv = [
      header,
      '5001234567,2026-10-28,2026-09-25,2026-10-25,1250.00,1000.00,payment,other,Payment,-1250.00,,,,,,,,2026-10-02,EFT1',
      '5001234567,2026-10-28,2026-09-25,2026-10-25,1250.00,1000.00,charge,water,"Water, domestic",1000.00,20,kL,50,W1,100,120,actual,,',
    ].join('\n');
    const { statements, errors } = parseStatementCsv(csv);
    expect(errors).toEqual([]);
    expect(statements).toHaveLength(1);
    expect(statements[0]!.lines).toHaveLength(2);
    expect(statements[0]!.lines[1]).toMatchObject({
      description: 'Water, domestic',
      quantity: 20,
      unit: 'kL',
      readingCurrent: 120,
    });
  });

  it('reports bad rows by number without importing them', () => {
    const csv = [
      header,
      '5001234567,not-a-date,,2026-10-25,10,10,charge,water,x,abc,,,,,,,,,',
    ].join('\n');
    const { statements, errors } = parseStatementCsv(csv);
    expect(statements).toHaveLength(0);
    expect(errors[0]).toMatch(/^Row 2: statement_date is not a date; amount is not an amount/);
  });

  it('rejects a file without the required columns', () => {
    expect(parseStatementCsv('a,b\n1,2').errors[0]).toMatch(/Missing column/);
  });

  it('handles quoted fields and CRLF line endings', () => {
    expect(csvRows('a,"b ""q"", c"\r\n1,2\r\n')).toEqual([
      ['a', 'b "q", c'],
      ['1', '2'],
    ]);
  });
});
