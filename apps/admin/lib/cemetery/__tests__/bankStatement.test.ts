import { describe, expect, it } from 'vitest';
import {
  parseBankStatement,
  parseStatementAmount,
  parseStatementDate,
  splitCsvLine,
} from '@/lib/cemetery/bankStatement';

// Synthetic fixtures (no real account data). A real masked FNB export is still needed to confirm the client's layout.

describe('parseStatementDate', () => {
  it('reads the common bank date formats, day-first for slashes', () => {
    expect(parseStatementDate('2026/11/03')).toBe('2026-11-03');
    expect(parseStatementDate('2026-11-03')).toBe('2026-11-03');
    expect(parseStatementDate('03/11/2026')).toBe('2026-11-03');
    expect(parseStatementDate('3 Nov 2026')).toBe('2026-11-03');
    expect(parseStatementDate('20261103120000')).toBe('2026-11-03');
  });
  it('refuses impossible dates', () => {
    expect(parseStatementDate('2026/02/30')).toBeNull();
    expect(parseStatementDate('31/04/2026')).toBeNull();
    expect(parseStatementDate('yesterday')).toBeNull();
  });
});

describe('parseStatementAmount', () => {
  it('reads signs, thousands separators, decimal commas and Dr/Cr', () => {
    expect(parseStatementAmount('2,300.00')).toBe(2300);
    expect(parseStatementAmount('R 2 300,00')).toBe(2300);
    expect(parseStatementAmount('-450.00')).toBe(-450);
    expect(parseStatementAmount('(450.00)')).toBe(-450);
    expect(parseStatementAmount('450.00 Dr')).toBe(-450);
    expect(parseStatementAmount('1000Cr')).toBe(1000);
    expect(parseStatementAmount('2.300,50')).toBe(2300.5);
  });
  it('refuses text', () => {
    expect(parseStatementAmount('abc')).toBeNull();
    expect(parseStatementAmount('')).toBeNull();
  });
});

describe('splitCsvLine', () => {
  it('handles quoted fields with commas and escaped quotes', () => {
    expect(splitCsvLine('"2026/11/03","2,300.00","PAYMENT ""A-001"", THANKS"')).toEqual([
      '2026/11/03',
      '2,300.00',
      'PAYMENT "A-001", THANKS',
    ]);
  });
});

describe('parseBankStatement', () => {
  it('parses an FNB-style CSV with title lines before the header', () => {
    const csv = [
      '"ACCOUNT TRANSACTION HISTORY"',
      '"Name:","FNB Business Account"',
      '"Account:","62xxxxxx1234"',
      '',
      '"Date","Amount","Balance","Description","Reference"',
      '"2026/11/03","2300.00","12300.00","FNB APP PAYMENT FROM H ONE","CI-000001"',
      '"2026/11/04","-450.00","11850.00","#MONTHLY ACCOUNT FEE",""',
    ].join('\r\n');
    const r = parseBankStatement(csv);
    expect(r.format).toBe('fnb_csv');
    expect(r.errors).toEqual([]);
    expect(r.rows).toEqual([
      {
        date: '2026-11-03',
        amount: 2300,
        description: 'FNB APP PAYMENT FROM H ONE',
        reference: 'CI-000001',
        balance: 12300,
      },
      {
        date: '2026-11-04',
        amount: -450,
        description: '#MONTHLY ACCOUNT FEE',
        reference: '',
        balance: 11850,
      },
    ]);
  });

  it('parses separate Debit and Credit columns and semicolons', () => {
    const csv =
      'Date;Details;Debit;Credit;Balance\n03/11/2026;DEPOSIT A-002;;1000,00;5000,00\n04/11/2026;FEE;12,50;;4987,50';
    const r = parseBankStatement(csv);
    expect(r.format).toBe('generic_csv');
    expect(r.rows.map((x) => x.amount)).toEqual([1000, -12.5]);
  });

  it('reports unreadable lines instead of guessing', () => {
    const r = parseBankStatement(
      'Date,Amount,Description\nnot-a-date,10.00,X\n2026/11/03,abc,Y\n2026/11/03,5.00,Z',
    );
    expect(r.rows).toHaveLength(1);
    expect(r.errors).toHaveLength(2);
  });

  it('refuses a file without a usable header', () => {
    expect(parseBankStatement('hello,world\n1,2').errors[0]).toMatch(/No header row/);
  });

  it('parses OFX transactions', () => {
    const ofx = `<OFX><BANKTRANLIST>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261103<TRNAMT>2300.00<FITID>abc123<NAME>H ONE<MEMO>CI-000001</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261104<TRNAMT>-450.00<FITID>def456<NAME>FEES</STMTTRN>
</BANKTRANLIST></OFX>`;
    const r = parseBankStatement(ofx);
    expect(r.format).toBe('ofx');
    expect(r.rows).toEqual([
      {
        date: '2026-11-03',
        amount: 2300,
        description: 'H ONE CI-000001',
        reference: 'abc123',
        balance: null,
      },
      { date: '2026-11-04', amount: -450, description: 'FEES', reference: 'def456', balance: null },
    ]);
  });
});
