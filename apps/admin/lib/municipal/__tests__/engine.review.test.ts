import { describe, expect, it } from 'vitest';
import {
  reconcileMunicipalAccount,
  steppedChargeCents,
  type DisputeOutcome,
  type EngineConfig,
  type LineInput,
  type MeterEvidence,
  type PaymentInput,
  type StatementInput,
  type TariffSchedule,
} from '../engine';

// Regression tests for the independent financial review of 2026-11-23 (docs/MUNICIPAL_RECONCILIATION.md
// §12). Each test reproduces a scenario that produced a WRONG result in engine 1.0.0.

const config: EngineConfig = {
  asOf: '2026-11-23',
  balanceToleranceCents: 100n,
  consumptionTolerancePct: 10,
  highUsageRatio: 2,
  paymentLagDays: 10,
};

let seq = 0;
const L = (p: Partial<LineInput> & Pick<LineInput, 'lineType' | 'amountCents'>): LineInput => ({
  id: `R${++seq}`,
  service: 'water',
  description: p.lineType,
  ...p,
});
const S = (
  id: string,
  periodStart: string | null,
  periodEnd: string,
  opening: bigint,
  lines: LineInput[],
  extra: Partial<StatementInput> = {},
): StatementInput => ({
  id,
  statementDate: periodEnd,
  periodStart,
  periodEnd,
  openingCents: opening,
  closingCents: opening + lines.reduce((a, l) => a + l.amountCents, 0n),
  lines,
  ...extra,
});
const run = (
  statements: StatementInput[],
  more: {
    payments?: PaymentInput[];
    disputes?: DisputeOutcome[];
    meters?: MeterEvidence[];
    config?: Partial<EngineConfig>;
  } = {},
) =>
  reconcileMunicipalAccount({
    statements,
    payments: more.payments ?? [],
    meters: more.meters ?? [],
    disputes: more.disputes ?? [],
    config: { ...config, ...more.config },
  });
const types = (f: ReturnType<typeof run>) => f.map((x) => `${x.type}:${x.amountCents}`);

describe('engine 1.1.0 review regressions', () => {
  it('#2 a later credit is a new finding (credit episode), not the same row as an earlier credit', () => {
    const jan = S('jan', '2026-01-01', '2026-01-31', 0n, [
      L({ lineType: 'payment', amountCents: -100_000n }),
    ]);
    const feb = S('feb', '2026-02-01', '2026-02-28', -100_000n, [
      L({ lineType: 'fixed_charge', amountCents: 130_000n }),
    ]);
    const mar = S('mar', '2026-03-01', '2026-03-31', 30_000n, [
      L({ lineType: 'adjustment', amountCents: -110_000n, description: 'Rebate' }),
    ]);
    const first = run([jan]).find((f) => f.type === 'confirmed_credit')!;
    const later = run([jan, feb, mar]).find((f) => f.type === 'confirmed_credit')!;
    expect(first.dedupeKey).toBe('credit:jan');
    expect(later.dedupeKey).toBe('credit:mar');
    expect(later.amountCents).toBe(80_000n);
  });

  it('#2 the episode key stays the same while the account stays in credit', () => {
    const a = S('a', '2026-01-01', '2026-01-31', 0n, [
      L({ lineType: 'payment', amountCents: -100_000n }),
    ]);
    const b = S('b', '2026-02-01', '2026-02-28', -100_000n, [
      L({ lineType: 'fixed_charge', amountCents: 20_000n }),
    ]);
    expect(run([a, b]).find((f) => f.type === 'confirmed_credit')!.dedupeKey).toBe('credit:a');
  });

  it('#6 a VAT-inclusive line (rate excl. VAT, amount incl. 15%) is not an overcharge', () => {
    const s = S('v', '2026-03-01', '2026-03-31', 0n, [
      L({
        lineType: 'charge',
        service: 'electricity',
        amountCents: 11_500n,
        quantity: 50,
        unit: 'kWh',
        rate: 2,
      }),
    ]);
    expect(run([s]).filter((f) => f.type === 'possible_tariff_error')).toEqual([]);
    // A real error is still caught, and labelled as an arithmetic check (not a tariff check).
    const bad = S('v2', '2026-03-01', '2026-03-31', 0n, [
      L({
        lineType: 'charge',
        service: 'electricity',
        amountCents: 15_000n,
        quantity: 50,
        unit: 'kWh',
        rate: 2,
      }),
    ]);
    const f = run([bad]).find((x) => x.type === 'possible_tariff_error')!;
    expect(f.amountCents).toBe(3_500n); // nearest basis: 15 000 - 11 500
    expect(f.calculation.check).toBe('line_arithmetic');
  });

  it('#7 stepped blocks sharing a tariff code are compared block-to-block', () => {
    const blocks = (id: string, start: string, end: string, opening: bigint) =>
      S(id, start, end, opening, [
        L({
          lineType: 'charge',
          amountCents: 12_000n,
          quantity: 6,
          unit: 'kL',
          rate: 20,
          tariffCode: 'W-DOM',
        }),
        L({
          lineType: 'charge',
          amountCents: 30_000n,
          quantity: 10,
          unit: 'kL',
          rate: 30,
          tariffCode: 'W-DOM',
        }),
      ]);
    const a = blocks('ab', '2026-02-01', '2026-02-28', 0n);
    const b = blocks('bb', '2026-03-01', '2026-03-31', a.closingCents);
    expect(run([a, b]).filter((f) => f.dedupeKey.startsWith('ratejump'))).toEqual([]);
  });

  it('#7 a period spanning 1 July (bi-monthly, or with no start date) is not a rate jump', () => {
    const p = S('p', '2026-04-15', '2026-06-14', 0n, [
      L({
        lineType: 'charge',
        amountCents: 60_000n,
        quantity: 20,
        unit: 'kL',
        rate: 30,
        tariffCode: 'W',
      }),
    ]);
    const bi = S('bi', '2026-06-15', '2026-08-14', p.closingCents, [
      L({
        lineType: 'charge',
        amountCents: 80_000n,
        quantity: 20,
        unit: 'kL',
        rate: 40,
        tariffCode: 'W',
      }),
    ]);
    expect(run([p, bi]).filter((f) => f.dedupeKey.startsWith('ratejump'))).toEqual([]);
    const p2 = S('p2', '2026-06-01', '2026-06-30', 0n, [
      L({
        lineType: 'charge',
        amountCents: 60_000n,
        quantity: 20,
        unit: 'kL',
        rate: 30,
        tariffCode: 'W',
      }),
    ]);
    const noStart = S('ns', null, '2026-07-31', p2.closingCents, [
      L({
        lineType: 'charge',
        amountCents: 80_000n,
        quantity: 20,
        unit: 'kL',
        rate: 40,
        tariffCode: 'W',
      }),
    ]);
    expect(run([p2, noStart]).filter((f) => f.dedupeKey.startsWith('ratejump'))).toEqual([]);
    // Outside July it is still flagged.
    const oct = S('oct', '2026-10-01', '2026-10-31', 0n, [
      L({
        lineType: 'charge',
        amountCents: 60_000n,
        quantity: 20,
        unit: 'kL',
        rate: 30,
        tariffCode: 'W',
      }),
    ]);
    const nov = S('nov', '2026-11-01', '2026-11-30', oct.closingCents, [
      L({
        lineType: 'charge',
        amountCents: 80_000n,
        quantity: 20,
        unit: 'kL',
        rate: 40,
        tariffCode: 'W',
      }),
    ]);
    expect(types(run([oct, nov]).filter((f) => f.dedupeKey.startsWith('ratejump')))).toEqual([
      'possible_tariff_error:20000',
    ]);
  });

  it('#8 duplicate-charge keys stay short for very long descriptions', () => {
    const d = 'Refuse removal '.repeat(19).slice(0, 286);
    const s = S('d', '2026-03-01', '2026-03-31', 0n, [
      L({ lineType: 'fixed_charge', service: 'refuse', amountCents: 25_000n, description: d }),
      L({ lineType: 'fixed_charge', service: 'refuse', amountCents: 25_000n, description: d }),
    ]);
    const f = run([s]).find((x) => x.type === 'duplicate_charge')!;
    expect(f.amountCents).toBe(25_000n);
    expect(f.dedupeKey.length).toBeLessThanOrEqual(300);
  });

  it('#10 finding keys follow the original statement through a correction', () => {
    const lines = () => [
      L({ lineType: 'fixed_charge', service: 'refuse', amountCents: 25_000n, key: 'orig#1' }),
      L({ lineType: 'fixed_charge', service: 'refuse', amountCents: 25_000n, key: 'orig#2' }),
    ];
    const v1 = S('orig', '2026-03-01', '2026-03-31', 0n, lines());
    const v2 = S('corrected', '2026-03-01', '2026-03-31', 0n, lines(), { identityId: 'orig' });
    expect(run([v1]).map((f) => f.dedupeKey)).toEqual(run([v2]).map((f) => f.dedupeKey));
  });

  it('#11 one payment split by the municipality across two services is matched', () => {
    const s = S('sp', '2026-03-01', '2026-03-31', 100_000n, [
      L({ lineType: 'payment', service: 'water', amountCents: -60_000n, lineDate: '2026-03-05' }),
      L({
        lineType: 'payment',
        service: 'electricity',
        amountCents: -40_000n,
        lineDate: '2026-03-05',
      }),
    ]);
    const pays: PaymentInput[] = [{ id: 'p1', paidOn: '2026-03-04', amountCents: 100_000n }];
    expect(run([s], { payments: pays }).filter((f) => f.type === 'payment_missing')).toEqual([]);
  });

  it('#11 a payment shown and then reversed (dishonoured debit order) is reported as not received', () => {
    const s = S('rv', '2026-03-01', '2026-03-31', 100_000n, [
      L({ lineType: 'payment', service: 'other', amountCents: -100_000n, lineDate: '2026-03-05' }),
      L({
        lineType: 'reversal',
        service: 'other',
        amountCents: 100_000n,
        lineDate: '2026-03-09',
        description: 'Returned debit order',
      }),
    ]);
    const pays: PaymentInput[] = [{ id: 'p1', paidOn: '2026-03-04', amountCents: 100_000n }];
    const f = run([s], { payments: pays });
    const missing = f.find((x) => x.type === 'payment_missing')!;
    expect(missing.amountCents).toBe(100_000n);
    expect(missing.title).toMatch(/reversed/);
    // The payment reversal is not mistaken for a reversed credit adjustment.
    expect(f.filter((x) => x.type === 'adjustment_reversed')).toEqual([]);
  });

  it('#11 the closest-dated line is matched, so an out-of-order capture does not hide a payment', () => {
    const s = S(
      'od',
      '2026-03-01',
      '2026-03-31',
      200_000n,
      [
        L({
          lineType: 'payment',
          service: 'other',
          amountCents: -100_000n,
          lineDate: '2026-03-20',
        }),
        L({
          lineType: 'payment',
          service: 'other',
          amountCents: -100_000n,
          lineDate: '2026-03-02',
        }),
      ],
      { statementDate: '2026-04-05' },
    );
    const pays: PaymentInput[] = [
      { id: 'a', paidOn: '2026-03-01', amountCents: 100_000n },
      { id: 'b', paidOn: '2026-03-19', amountCents: 100_000n },
    ];
    expect(run([s], { payments: pays }).filter((f) => f.type === 'payment_missing')).toEqual([]);
  });

  it('#12 an agreed credit applied as two lines, before the outcome was recorded, is not flagged', () => {
    const s = S(
      'cr',
      '2026-09-25',
      '2026-10-25',
      0n,
      [
        L({
          lineType: 'adjustment',
          service: 'water',
          amountCents: -30_000n,
          lineDate: '2026-10-02',
        }),
        L({
          lineType: 'adjustment',
          service: 'electricity',
          amountCents: -20_000n,
          lineDate: '2026-10-02',
        }),
      ],
      { statementDate: '2026-10-02' },
    );
    const disputes: DisputeOutcome[] = [
      { id: 'd1', resolvedOn: '2026-10-05', agreedCreditCents: 50_000n },
    ];
    expect(
      run([s], { disputes, config: { asOf: '2026-12-31' } }).filter(
        (f) => f.type === 'adjustment_not_applied',
      ),
    ).toEqual([]);
  });

  it('#12 one credit line settles only one of two disputes', () => {
    const s = S('one', '2026-09-25', '2026-10-25', 0n, [
      L({ lineType: 'adjustment', amountCents: -50_000n, lineDate: '2026-10-10' }),
    ]);
    const disputes: DisputeOutcome[] = [
      { id: 'd1', resolvedOn: '2026-10-05', agreedCreditCents: 50_000n },
      { id: 'd2', resolvedOn: '2026-10-06', agreedCreditCents: 50_000n },
    ];
    const f = run([s], { disputes, config: { asOf: '2026-12-31' } }).filter(
      (x) => x.type === 'adjustment_not_applied',
    );
    expect(f.map((x) => x.dedupeKey)).toEqual(['outcome:d2']);
  });

  it('#13 a lost credit claims only the credit; the rest is a separate opening-balance finding', () => {
    const a = S('a', '2026-01-01', '2026-01-31', 0n, [
      L({ lineType: 'payment', amountCents: -10_000n }),
    ]);
    const b = S('b', '2026-02-01', '2026-02-28', 50_000n, []);
    const f = run([a, b]);
    expect(f.find((x) => x.type === 'credit_not_carried_forward')!.amountCents).toBe(10_000n);
    expect(f.find((x) => x.type === 'incorrect_opening_balance')!.amountCents).toBe(50_000n);
  });

  it('#14 a free basic electricity credit line is not compared as a charge', () => {
    const s = S('fbe', '2026-03-01', '2026-03-31', 0n, [
      L({
        lineType: 'adjustment',
        service: 'electricity',
        amountCents: -10_000n,
        quantity: 50,
        unit: 'kWh',
        rate: 2,
        description: 'Free basic electricity',
      }),
    ]);
    expect(run([s]).filter((f) => f.type === 'possible_tariff_error')).toEqual([]);
  });

  it('#15 a meter multiplier explains billed = readings x 40', () => {
    const printed = S('m1', '2026-03-01', '2026-03-31', 0n, [
      L({
        lineType: 'charge',
        service: 'electricity',
        amountCents: 1_200_000n,
        quantity: 4000,
        unit: 'kWh',
        readingPrevious: 1000,
        readingCurrent: 1100,
        multiplier: 40,
      }),
    ]);
    const unprinted = S('m2', '2026-03-01', '2026-03-31', 0n, [
      L({
        lineType: 'charge',
        service: 'electricity',
        amountCents: 1_200_000n,
        quantity: 4000,
        unit: 'kWh',
        readingPrevious: 1000,
        readingCurrent: 1100,
      }),
    ]);
    expect(run([printed]).filter((f) => f.dedupeKey.startsWith('readings'))).toEqual([]);
    expect(run([unprinted]).filter((f) => f.dedupeKey.startsWith('readings'))).toEqual([]);
    const m = run([unprinted]).find((f) => f.dedupeKey.startsWith('multiplier'))!;
    expect(m.amountCents).toBeNull();
    expect(m.classification).toBe('suspected_error');
    // A 2x difference is NOT assumed to be a multiplier: it is still priced as an overcharge.
    const double = S('m4', '2026-03-01', '2026-03-31', 0n, [
      L({
        lineType: 'charge',
        service: 'electricity',
        amountCents: 60_000n,
        quantity: 200,
        unit: 'kWh',
        readingPrevious: 1000,
        readingCurrent: 1100,
      }),
    ]);
    expect(run([double]).find((f) => f.dedupeKey.startsWith('readings'))!.amountCents).toBe(
      30_000n,
    );
    // A genuine difference with the multiplier applied is still caught.
    const wrong = S('m3', '2026-03-01', '2026-03-31', 0n, [
      L({
        lineType: 'charge',
        service: 'electricity',
        amountCents: 1_500_000n,
        quantity: 5000,
        unit: 'kWh',
        readingPrevious: 1000,
        readingCurrent: 1100,
        multiplier: 40,
      }),
    ]);
    expect(run([wrong]).find((f) => f.dedupeKey.startsWith('readings'))!.amountCents).toBe(
      300_000n,
    );
  });

  it('#19 paying while the account is already in credit is reported as a possible overpayment', () => {
    const s = S('c', '2026-03-01', '2026-03-31', 0n, [
      L({ lineType: 'payment', amountCents: -10_000n }),
    ]);
    const pays: PaymentInput[] = [{ id: 'late', paidOn: '2026-04-10', amountCents: 50_000n }];
    const f = run([s], { payments: pays }).find((x) => x.type === 'potential_overpayment')!;
    expect(f.amountCents).toBe(50_000n);
    expect(f.classification).toBe('unapplied_payment');
    expect(f.certainty).toBe('possible');
  });
});

describe('verified tariff schedules', () => {
  // Cape Town 2026/27 Domestic Full water (Annexure 6, excl. VAT): 0-6 21.78, >6-10.5 29.93,
  // >10.5-35 47.48, >35 95.63. Used here ONLY as arithmetic input; nothing ships these as active.
  const ct: TariffSchedule = {
    id: 'ct-water-2026',
    service: 'water',
    tariffCode: 'CT-DOM-W',
    effectiveFrom: '2026-07-01',
    effectiveTo: '2027-06-30',
    vatInclusive: false,
    thresholdBasis: 'period',
    blocks: [
      { upTo: 6, rate: '21.78' },
      { upTo: '10.5', rate: '29.93' },
      { upTo: 35, rate: '47.48' },
      { upTo: null, rate: '95.63' },
    ],
    source: 'test fixture',
  };

  it('computes stepped charges exactly', () => {
    // 20 kL: 6x21.78 + 4.5x29.93 + 9.5x47.48 = 130.68 + 134.685 + 451.06 = 716.425 -> R716.43
    expect(steppedChargeCents(20_000_000n, ct.blocks)).toBe(71_643n);
    expect(steppedChargeCents(0n, ct.blocks)).toBe(0n);
    // daily basis: limits per day x days
    expect(
      steppedChargeCents(
        2_000_000n,
        [
          { upTo: '0.1', rate: 1 },
          { upTo: null, rate: 2 },
        ],
        { num: 10n, den: 1n },
      ),
    ).toBe(300n);
  });

  it('flags a charge that differs from the verified schedule, and stays silent when it matches (excl. or incl. VAT)', () => {
    const ok = S('ok', '2026-08-01', '2026-08-31', 0n, [
      L({
        lineType: 'charge',
        amountCents: 82_389n,
        quantity: 20,
        unit: 'kL',
        tariffCode: 'CT-DOM-W',
      }),
    ]);
    expect(
      run([ok], { config: { tariffs: [ct] } }).filter((f) => f.dedupeKey.startsWith('tariffsched')),
    ).toEqual([]);
    const high = S('hi', '2026-08-01', '2026-08-31', 0n, [
      L({
        lineType: 'charge',
        amountCents: 90_000n,
        quantity: 20,
        unit: 'kL',
        tariffCode: 'CT-DOM-W',
      }),
    ]);
    const f = run([high], { config: { tariffs: [ct] } }).find((x) =>
      x.dedupeKey.startsWith('tariffsched'),
    )!;
    expect(f.classification).toBe('estimated_overcharge');
    expect(f.certainty).toBe('likely');
    expect(f.amountCents).toBe(7_611n); // 90 000 - 82 389 (incl. VAT basis is nearer)
  });

  it('never applies a schedule to another tariff code, or outside its effective dates', () => {
    const other = S('o', '2026-08-01', '2026-08-31', 0n, [
      L({
        lineType: 'charge',
        amountCents: 90_000n,
        quantity: 20,
        unit: 'kL',
        tariffCode: 'DBN-W',
      }),
    ]);
    const before = S('b', '2026-06-01', '2026-06-30', 0n, [
      L({
        lineType: 'charge',
        amountCents: 90_000n,
        quantity: 20,
        unit: 'kL',
        tariffCode: 'CT-DOM-W',
      }),
    ]);
    const straddle = S('s', '2026-06-15', '2026-07-15', 0n, [
      L({
        lineType: 'charge',
        amountCents: 90_000n,
        quantity: 20,
        unit: 'kL',
        tariffCode: 'CT-DOM-W',
      }),
    ]);
    for (const s of [other, before, straddle])
      expect(
        run([s], { config: { tariffs: [ct] } }).filter((f) =>
          f.dedupeKey.startsWith('tariffsched'),
        ),
      ).toEqual([]);
  });
});

describe('partial payment allocation (2026-11-23)', () => {
  const S2 = (lines: LineInput[]): StatementInput => ({
    id: 'pp',
    statementDate: '2026-04-05',
    periodStart: '2026-03-01',
    periodEnd: '2026-03-31',
    openingCents: 100_000n,
    closingCents: 100_000n + lines.reduce((a, l) => a + l.amountCents, 0n),
    lines,
  });
  it('reports only the shortfall when the municipality allocated part of a payment', () => {
    const s = S2([
      {
        id: 'x1',
        lineType: 'payment',
        service: 'other',
        description: 'Payment',
        amountCents: -60_000n,
        lineDate: '2026-03-05',
      },
    ]);
    const f = run([s], {
      payments: [{ id: 'p1', paidOn: '2026-03-04', amountCents: 100_000n, reference: 'EFT-1' }],
    });
    const m = f.find((x) => x.type === 'payment_missing')!;
    expect(m.amountCents).toBe(40_000n);
    expect(m.title).toMatch(/Only R600\.00 of the R1 000\.00 payment/);
    expect(m.classification).toBe('unapplied_payment');
  });
  it('assumes nothing when two smaller lines could be the partial payment', () => {
    const s = S2([
      {
        id: 'a',
        lineType: 'payment',
        service: 'other',
        description: 'Payment',
        amountCents: -60_000n,
        lineDate: '2026-03-05',
      },
      {
        id: 'b',
        lineType: 'payment',
        service: 'other',
        description: 'Payment',
        amountCents: -30_000n,
        lineDate: '2026-03-06',
      },
    ]);
    const f = run([s], { payments: [{ id: 'p1', paidOn: '2026-03-04', amountCents: 100_000n }] });
    expect(f.find((x) => x.type === 'payment_missing')!.amountCents).toBe(100_000n);
  });
});
