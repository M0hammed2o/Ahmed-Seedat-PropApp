import { describe, expect, it } from 'vitest';
import { exactMicro, formatMicro, parseMicro, percentOf, toCents } from '../decimal';
import { parseRentalSchedule, parseTenantDescription, type ParsedSchedule } from '../parser';
import { XlsxReadError, readXlsx, shiftFormula } from '../xlsxReader';
import { buildXlsx, fictionalSchedule } from './fixtures';

const parse = (buf: Buffer): ParsedSchedule => parseRentalSchedule(readXlsx(buf).sheets[0]!);
const codes = (p: ParsedSchedule) => p.issues.map((i) => i.code);
const issuesAt = (p: ParsedSchedule, row: number) =>
  p.issues.filter((i) => i.row === row).map((i) => i.code);

// ---------------------------------------------------------------------------------------------

describe('decimal', () => {
  it('parses spreadsheet float noise exactly at six decimals and never uses floats', () => {
    expect(exactMicro(parseMicro('48000.000999999989')!)).toBe('48000.001');
    expect(parseMicro('-7.2759576141834259E-12')).toBe(0n);
    expect(parseMicro('1.5e3')).toBe(1_500_000_000n);
    expect(parseMicro(' ')).toBeNull();
    expect(parseMicro('abc')).toBeNull();
  });
  it('rounds money half away from zero only when converting to cents', () => {
    expect(toCents(parseMicro('3407.0745')!)).toBe(340707n);
    expect(toCents(parseMicro('-0.005')!)).toBe(-1n);
    expect(formatMicro(parseMicro('-6214.1')!)).toBe('-6214.10');
    expect(
      formatMicro(
        percentOf(parseMicro('43521.74')!, parseMicro('15')!) + parseMicro('43521.74')!,
        4,
      ),
    ).toBe('50050.0010');
  });
});

describe('xlsx reader', () => {
  it('expands shared formulas relative to the master cell', () => {
    expect(shiftFormula('SUM(G6:I6)*15%', 1, 0)).toBe('SUM(G7:I7)*15%');
    expect(shiftFormula('$A$1+B2', 2, 1)).toBe('$A$1+C4');
    expect(shiftFormula('"G6"&G6', 1, 0)).toBe('"G6"&G7');
    const sheet = readXlsx(fictionalSchedule()).sheets[0]!;
    const r7 = sheet.rows.find((r) => r.row === 7)!;
    expect(r7.cells.J!.formula).toBe('SUM(G7:I7)*15%');
  });
  it('reads hidden rows and shared strings', () => {
    const sheet = readXlsx(fictionalSchedule()).sheets[0]!;
    expect(sheet.rows.find((r) => r.row === 13)!.hidden).toBe(true);
    expect(sheet.rows.find((r) => r.row === 3)!.cells.B!.raw).toBe('Tenant');
  });
  it('rejects a file that is not a workbook', () => {
    expect(() => readXlsx(Buffer.from('not a zip'))).toThrow(XlsxReadError);
  });
});

describe('tenant descriptions', () => {
  it.each([
    ['NOMVULA EXAMPLE  - G1 (120.50M²)', 'NOMVULA EXAMPLE', ['G1'], '120.50'],
    ['EXAMPLE TRADERS - G2 + 3(95.25M²)', 'EXAMPLE TRADERS', ['G2', 'G3'], '95.25'],
    ['SIPHO EXAMPLE - F4 + F5 (140.00M²)', 'SIPHO EXAMPLE', ['F4', 'F5'], '140.00'],
    ['EXAMPLE STUDIO G6 (54.00M²)', 'EXAMPLE STUDIO', ['G6'], '54.00'],
    ['VACANT (F8)', null, ['F8'], null],
    ['XY PARTY', 'XY PARTY', [], null],
    ['J.K Repair Shop', 'J.K Repair Shop', [], null],
  ])('%s', (raw, name, units, area) => {
    const d = parseTenantDescription(raw);
    expect(d.tenantName).toBe(name);
    expect(d.unitCodes).toEqual(units);
    expect(d.areaM2 === null ? null : formatMicro(d.areaM2)).toBe(area);
  });
});

describe('parseRentalSchedule (fictional schedule)', () => {
  const p = parse(fictionalSchedule());

  it('detects the header and maps every column by name', () => {
    expect(p.headerRow).toBe(3);
    expect(p.columns.outstandingBalance).toBe('P');
    expect(p.title).toBe('Tenant Schedule MARCH 2026');
    expect(p.expenseVatPercent).toEqual({ value: 15_000_000n, source: 'formula' });
  });

  it('classifies headings, records, subtotals, notes, hidden rows and the summary', () => {
    const kind = (r: number) => p.rows.find((x) => x.row === r)!.kind;
    expect(kind(4)).toBe('entity_heading');
    expect(kind(5)).toBe('property_heading');
    expect(kind(12)).toBe('subtotal');
    expect(kind(13)).toBe('hidden');
    expect(kind(14)).toBe('property_heading');
    expect(kind(17)).toBe('section_note');
    expect(kind(18)).toBe('entity_heading');
    expect(kind(22)).toBe('summary_heading');
    expect(kind(26)).toBe('summary_total');
    expect(p.sections.map((s) => [s.entity, s.property])).toEqual([
      ['Example Holdings', 'Example Centre - 1 Main Road'],
      [null, 'Standalone Building'],
      ['Example Trust', null],
    ]);
    expect(p.sections[1]!.notes).toEqual([{ row: 17, text: '50% SHARE TO PARTNER' }]);
    expect(p.summary.lines.map((l) => l.matchedGroup)).toEqual([
      'entity:Example Holdings',
      'property:Standalone Building',
      'entity:Example Trust',
    ]);
  });

  it('classifies record rows without importing headings or summaries as tenants', () => {
    expect(p.counts).toMatchObject({
      records: 8,
      tenants: 5,
      vacant: 1,
      placeholders: 1,
      ambiguousLabels: 1,
    });
    const beta = p.records.find((r) => r.sourceRow === 7)!;
    expect(beta.unitCodes).toEqual(['G2', 'G3']);
    expect(beta.sourceKey).toBe('Rental schedule!R7');
    expect(p.records.find((r) => r.sourceRow === 9)!.vat).toEqual({ kind: 'unspecified' });
    expect(p.records.find((r) => r.sourceRow === 19)!.vat).toEqual({
      kind: 'explicit',
      percent: 0n,
    });
  });

  it('recalculates every derived figure and totals exactly', () => {
    expect(formatMicro(p.grandExpected.basicRent)).toBe('28000.00');
    expect(formatMicro(p.grandExpected.totalRental)).toBe('31450.00');
    expect(formatMicro(p.grandExpected.receipt)).toBe('-26315.00');
    // ACME 1075 + BETA 0 + VACANT 4600 + Gamma -500 + Delta 1150 + Epsilon 0
    expect(formatMicro(p.grandExpected.outstandingBalance)).toBe('6325.00');
  });

  it('reports every discrepancy class it can see', () => {
    expect(issuesAt(p, 8)).toEqual(
      expect.arrayContaining(['missing_formula_result', 'vacant_with_amount']),
    );
    expect(issuesAt(p, 9)).toEqual(
      expect.arrayContaining([
        'formula_unexpected_reference',
        'value_mismatch',
        'vat_unspecified',
        'credit_balance',
      ]),
    );
    expect(issuesAt(p, 19)).toContain('vat_rent_zero_expense_vat_charged');
    expect(issuesAt(p, 12)).toContain('subtotal_missing_value');
    expect(issuesAt(p, 13)).toContain('hidden_row_content');
    expect(issuesAt(p, 25)).toContain('summary_mismatch');
    expect(issuesAt(p, 26)).toContain('summary_total_mismatch');
    expect(issuesAt(p, 10)).toContain('blank_placeholder');
    expect(issuesAt(p, 11)).toContain('ambiguous_label');
    expect(codes(p)).toEqual(
      expect.arrayContaining([
        'duplicate_reference',
        'missing_reference',
        'section_without_property',
        'section_without_receipts',
      ]),
    );
    const mismatch = p.issues.find((i) => i.row === 9 && i.code === 'value_mismatch')!;
    expect(mismatch).toMatchObject({
      displayed: '2000.00',
      expected: '-500.00',
      difference: '2500.00',
    });
  });

  it('does not depend on fixed row positions', () => {
    const shifted = parse(fictionalSchedule(5));
    expect(shifted.headerRow).toBe(8);
    expect(shifted.counts).toEqual(p.counts);
    expect(shifted.grandExpected).toEqual(p.grandExpected);
    expect(shifted.sections.map((s) => [s.entity, s.property, s.records.length])).toEqual(
      p.sections.map((s) => [s.entity, s.property, s.records.length]),
    );
    expect(shifted.issues.map((i) => i.code).sort()).toEqual(codes(p).sort());
  });

  it('refuses a sheet with no rental-schedule header', () => {
    const buf = buildXlsx([{ cells: { A: { v: 'Name' }, B: { v: 'Amount' } } }]);
    expect(() => parse(buf)).toThrow(/header/);
  });
});

describe('negative amounts', () => {
  it('reports a negative basic rent as an error before anything is committed', () => {
    const buf = buildXlsx([
      null,
      null,
      {
        cells: {
          A: { v: 'No' },
          B: { v: 'Tenant' },
          C: { v: 'Opening Balance' },
          D: { v: 'Basic Rent' },
          E: { v: 'VAT %' },
          F: { v: 'Total Rental' },
          N: { v: 'Total' },
          P: { v: 'Outstanding Balance' },
        },
      },
      { cells: { A: { v: 'A' }, B: { v: 'Example Block' } } },
      { cells: { A: { v: 1 }, B: { v: 'Refund Tenant' }, D: { v: -100 }, E: { v: 15 } } },
      { cells: { B: { v: 'SUBTOTAL' }, D: { v: -100 } } },
    ]);
    const p = parse(buf);
    expect(p.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'negative_amount',
          row: 5,
          field: 'basicRent',
          severity: 'error',
        }),
      ]),
    );
  });
});
