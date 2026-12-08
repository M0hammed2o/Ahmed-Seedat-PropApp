import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reconcileMunicipalAccount, type StatementInput, type TariffSchedule } from '../engine';
import { parseStatementText, type ParsedStatement } from '../parse';

// Statement-layout harness (docs/MUNICIPAL_RECONCILIATION.md §13). Only PUBLIC material published by the
// municipalities themselves; no real account data exists in these fixtures. Passing here does NOT mean a
// municipality is "supported": each sample is one illustration from a guide, and real bills differ.

const fixture = (name: string) =>
  readFileSync(join(__dirname, 'fixtures', name), 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('#'))
    .join('\n');

/** What a reviewer would confirm from the parse (only fields the parser found). */
function asStatement(p: ParsedStatement, id: string, tariffCode?: string): StatementInput {
  return {
    id,
    statementDate: p.statementDate!.value,
    periodStart: p.periodStart?.value ?? null,
    periodEnd: p.periodEnd!.value,
    openingCents: p.openingBalanceCents!.value,
    closingCents: p.closingBalanceCents!.value,
    lines: p.lines.map((l, i) => ({
      id: `${id}-${i + 1}`,
      lineType: l.lineType,
      service: l.service,
      description: l.description,
      amountCents: l.amountCents,
      quantity: l.quantity,
      unit: l.unit,
      rate: l.rate,
      tariffCode: l.unit ? (tariffCode ?? null) : null,
      readingPrevious: l.readingPrevious,
      readingCurrent: l.readingCurrent,
      multiplier: l.multiplier,
      readingType: l.readingType,
    })),
  };
}

const config = {
  asOf: '2026-11-23',
  balanceToleranceCents: 100n,
  consumptionTolerancePct: 10,
  highUsageRatio: 2,
  paymentLagDays: 10,
};

describe('eThekwini: "ELECTRICITY ACCOUNT SAMPLE" (Tariff Booklet 2025/26, official PDF text layer)', () => {
  const p = parseStatementText(fixture('ethekwini-electricity-sample-2025-26.txt'));

  it('extracts every field the sample prints, with evidence', () => {
    expect(p.statementDate?.value).toBe('2025-08-21');
    expect(p.dueDate?.value).toBe('2025-09-12');
    expect([p.periodStart?.value, p.periodEnd?.value]).toEqual(['2025-07-18', '2025-08-15']);
    expect(p.openingBalanceCents?.value).toBe(103_511n);
    expect(p.closingBalanceCents?.value).toBe(62_528n); // "To t a l 625,28" (letter-spaced, decimal comma)
    expect(p.lines.map((l) => [l.lineType, l.service, l.amountCents])).toEqual([
      ['payment', 'other', -110_000n], // "1,100.00Cr"
      ['vat', 'other', 9_002n], // once: the "VAT Raised items marked with ASTERISK" footnote is not a second line
      ['charge', 'electricity', 60_015n],
    ]);
    const energy = p.lines[2]!;
    expect([energy.quantity, energy.unit, energy.rate]).toEqual([183, 'kWh', 3.2795]);
    expect([energy.readingPrevious, energy.readingCurrent, energy.multiplier]).toEqual([
      24556, 24739, 1,
    ]);
  });

  it('never invents an account number from the placeholder, and asks for review', () => {
    expect(p.accountNumber).toBeNull(); // the sample prints "xxxxxxxxxx"
    expect(p.issues).toEqual(['Account number not found.']);
    expect(p.confidence).toBe(0); // a required field is missing: a person must complete and confirm it
  });

  it('reconciles cleanly, including against the published Scale 4 energy charge', () => {
    // Tariff Booklet 2025/26 pp. 7-9: Scale 3/4 energy charge 327,95 c/kWh EXCLUDING VAT, no blocks,
    // service charge built in. The tariff code is what a reviewer would capture ("Scale 4").
    const scale4: TariffSchedule = {
      id: 'ethekwini-scale4-2025',
      service: 'electricity',
      tariffCode: 'SCALE-4',
      effectiveFrom: '2025-07-01',
      effectiveTo: '2026-06-30',
      vatInclusive: false,
      thresholdBasis: 'period',
      blocks: [{ upTo: null, rate: '3.2795' }],
      source: 'eThekwini Energy Management Tariff Booklet 2025/26, pp. 7-9',
    };
    const findings = reconcileMunicipalAccount({
      statements: [asStatement(p, 'eth', 'SCALE-4')],
      payments: [],
      meters: [],
      disputes: [],
      config: { ...config, tariffs: [scale4] },
    });
    expect(findings).toEqual([]); // arithmetic, readings x constant and the published tariff all agree
  });
});

describe('Johannesburg: sample invoice in "Understand Your Municipal Bill" (transcribed from an image)', () => {
  const p = parseStatementText(fixture('johannesburg-sample-invoice-transcribed.txt'));

  it('extracts the summary fields and the labelled reading block', () => {
    expect(p.statementDate?.value).toBe('2025-09-02');
    expect(p.dueDate?.value).toBe('2025-09-30');
    expect([p.periodStart?.value, p.periodEnd?.value]).toEqual(['2025-07-27', '2025-08-28']);
    expect(p.openingBalanceCents?.value).toBe(770_735n);
    expect(p.closingBalanceCents?.value).toBe(827_506n);
    expect(p.lines.map((l) => [l.lineType, l.service, l.amountCents])).toEqual([
      ['payment', 'other', -770_735n],
      ['vat', 'other', 93_603n],
      // Only the TOTAL of current charges is readable: captured as one 'other' charge, low confidence.
      ['charge', 'other', 733_903n],
    ]);
    expect(p.lines[2]!.confidence).toBeLessThan(0.5);
  });

  it('reports what it could not do instead of guessing', () => {
    expect(p.accountNumber).toBeNull();
    // The per-service charges were not readable: the reviewer is told to enter them, and the electricity
    // readings have no consumption line to attach to.
    expect(p.issues).toEqual(expect.arrayContaining(['Account number not found.']));
    expect(p.issues.some((i) => i.startsWith('Only the TOTAL of current charges'))).toBe(true);
    expect(p.issues.some((i) => i.startsWith('Meter readings found'))).toBe(true);
  });

  it('the summary adds up, so the engine finds nothing to claim -- and certainly no credit', () => {
    const f = reconcileMunicipalAccount({
      statements: [asStatement(p, 'jhb')],
      payments: [],
      meters: [],
      disputes: [],
      config,
    });
    // 7,707.35 - 7,707.35 + 7,339.03 + 936.03 = 8,275.06: consistent. No per-service checks are possible
    // until a person enters the individual charges.
    expect(f).toEqual([]);
  });
});
