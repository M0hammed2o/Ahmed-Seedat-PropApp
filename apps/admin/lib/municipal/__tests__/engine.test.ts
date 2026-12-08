import { describe, expect, it } from 'vitest';
import {
  formatRand,
  reconcileMunicipalAccount,
  suggestTenantSplit,
  type EngineConfig,
  type LineInput,
  type PaymentInput,
  type StatementInput,
} from '../engine';

// Worked reconciliation examples. Every figure is fixed (no clock), so the results are exact.

const config: EngineConfig = {
  asOf: '2026-11-23',
  balanceToleranceCents: 100n,
  consumptionTolerancePct: 10,
  highUsageRatio: 2,
  paymentLagDays: 10,
};

let lineSeq = 0;
const line = (p: Partial<LineInput> & Pick<LineInput, 'lineType' | 'amountCents'>): LineInput => ({
  id: `L${++lineSeq}`,
  service: 'water',
  description: p.lineType,
  ...p,
});

/** A monthly statement with a water usage line, a fixed refuse charge and the payment received. */
function month(
  id: string,
  periodStart: string,
  periodEnd: string,
  opening: bigint,
  opts: {
    waterKl?: number;
    waterRate?: number;
    payment?: { cents: bigint; date: string } | null;
    extra?: LineInput[];
    closing?: bigint;
    estimated?: boolean;
  } = {},
): StatementInput {
  const kl = opts.waterKl ?? 20;
  const rate = opts.waterRate ?? 30;
  const lines: LineInput[] = [
    line({
      lineType: 'charge',
      service: 'water',
      description: 'Water consumption',
      amountCents: BigInt(Math.round(kl * rate * 100)),
      quantity: kl,
      unit: 'kL',
      rate,
      tariffCode: 'W-DOM',
      readingType: opts.estimated ? 'estimated' : 'actual',
    }),
    line({
      lineType: 'fixed_charge',
      service: 'refuse',
      description: 'Refuse removal',
      amountCents: 25_000n,
    }),
  ];
  if (opts.payment)
    lines.push(
      line({
        lineType: 'payment',
        service: 'other',
        description: 'Payment received',
        amountCents: -opts.payment.cents,
        lineDate: opts.payment.date,
      }),
    );
  lines.push(...(opts.extra ?? []));
  const sum = lines.reduce((a, l) => a + l.amountCents, 0n);
  return {
    id,
    statementDate: periodEnd,
    periodStart,
    periodEnd,
    openingCents: opening,
    closingCents: opts.closing ?? opening + sum,
    lines,
  };
}

const run = (
  statements: StatementInput[],
  payments: PaymentInput[] = [],
  extra: Partial<Parameters<typeof reconcileMunicipalAccount>[0]> = {},
) =>
  reconcileMunicipalAccount({ statements, payments, meters: [], disputes: [], config, ...extra });

const types = (f: ReturnType<typeof run>) => f.map((x) => x.type).sort();

describe('clean account', () => {
  it('produces no findings when balances carry forward and payments match', () => {
    // 20 kL x R30 = R600 water + R250 refuse = R850 per month, paid in full each month.
    const s1 = month('S1', '2026-07-25', '2026-08-25', 85_000n, {
      payment: { cents: 85_000n, date: '2026-08-05' },
    });
    const s2 = month('S2', '2026-08-25', '2026-09-25', s1.closingCents, {
      payment: { cents: 85_000n, date: '2026-09-05' },
    });
    const s3 = month('S3', '2026-09-25', '2026-10-25', s2.closingCents, {
      payment: { cents: 85_000n, date: '2026-10-05' },
    });
    const payments: PaymentInput[] = [
      { id: 'P1', paidOn: '2026-08-05', amountCents: 85_000n },
      { id: 'P2', paidOn: '2026-09-05', amountCents: 85_000n },
      { id: 'P3', paidOn: '2026-10-05', amountCents: 85_000n },
    ];
    expect(run([s1, s2, s3], payments)).toEqual([]);
  });
});

describe('credits and overpayments', () => {
  it('reports a confirmed credit only from the latest confirmed statement, as confirmed', () => {
    const s1 = month('S1', '2026-08-25', '2026-09-25', 0n, {
      payment: { cents: 200_000n, date: '2026-09-02' },
    }); // 850 charged, 2000 paid -> -1150
    const f = run([s1], [{ id: 'P1', paidOn: '2026-09-02', amountCents: 200_000n }]);
    expect(types(f)).toEqual(['confirmed_credit']);
    expect(f[0]).toMatchObject({
      classification: 'confirmed_credit',
      certainty: 'confirmed',
      amountCents: 115_000n,
      dedupeKey: 'credit:S1', // one finding per credit episode (review #2)
    });
  });

  it('flags a possible overpayment after the latest statement as NOT yet confirmed', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n); // closes at R850 owed
    const f = run([s1], [{ id: 'P1', paidOn: '2026-11-01', amountCents: 150_000n }]);
    const o = f.find((x) => x.type === 'potential_overpayment')!;
    expect(o).toMatchObject({
      classification: 'unapplied_payment',
      certainty: 'possible',
      amountCents: 65_000n,
    });
    expect(f.some((x) => x.classification === 'confirmed_credit')).toBe(false);
  });

  it('detects a credit that was not carried forward', () => {
    const s1 = month('S1', '2026-08-25', '2026-09-25', 0n, {
      payment: { cents: 200_000n, date: '2026-09-02' },
    }); // -1150 credit
    const s2 = month('S2', '2026-09-25', '2026-10-25', 0n); // opens at 0 instead of -1150
    const f = run([s1, s2], [{ id: 'P1', paidOn: '2026-09-02', amountCents: 200_000n }]);
    const c = f.find((x) => x.type === 'credit_not_carried_forward')!;
    expect(c).toMatchObject({
      amountCents: 115_000n,
      classification: 'suspected_error',
      certainty: 'likely',
    });
    expect(c.calculation).toMatchObject({ creditLostCents: '115000' });
  });

  it('detects a carried-forward/brought-forward mismatch from the explicit credit figures', () => {
    const s1 = {
      ...month('S1', '2026-08-25', '2026-09-25', 0n),
      creditCarriedForwardCents: 40_000n,
    };
    const s2 = {
      ...month('S2', '2026-09-25', '2026-10-25', s1.closingCents),
      creditBroughtForwardCents: 10_000n,
    };
    const c = run([s1, s2]).find((x) => x.dedupeKey.startsWith('cfbf:'))!;
    expect(c.amountCents).toBe(30_000n);
  });
});

describe('balances and arithmetic', () => {
  it('detects an incorrect opening balance (against the owner)', () => {
    const s1 = month('S1', '2026-08-25', '2026-09-25', 0n); // closes 850
    const s2 = month('S2', '2026-09-25', '2026-10-25', 97_000n); // should open at 850
    const f = run([s1, s2]).find((x) => x.type === 'incorrect_opening_balance')!;
    expect(f.amountCents).toBe(12_000n);
    expect(f.explanation).toContain('against you');
  });

  it('detects a statement whose lines do not add up to its closing balance', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n, { closing: 95_000n }); // lines give 850
    const f = run([s1]).find((x) => x.type === 'statement_arithmetic')!;
    expect(f.amountCents).toBe(10_000n);
  });

  it('ignores differences within the configured tolerance', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n, { closing: 85_050n });
    expect(run([s1])).toEqual([]);
  });

  it('reports gaps and overlaps between billing periods without inventing an amount', () => {
    const s1 = month('S1', '2026-07-25', '2026-08-25', 0n);
    const s2 = month('S2', '2026-09-25', '2026-10-25', s1.closingCents);
    const gap = run([s1, s2]).find((x) => x.dedupeKey.startsWith('gap:'))!;
    expect(gap.amountCents).toBeNull();
    const s3 = month('S3', '2026-08-10', '2026-09-25', s1.closingCents);
    expect(run([s1, s3]).some((x) => x.dedupeKey.startsWith('overlap:'))).toBe(true);
  });
});

describe('payments', () => {
  it('detects a payment that the municipality did not allocate', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 85_000n, {
      payment: { cents: 85_000n, date: '2026-10-03' },
    });
    const payments: PaymentInput[] = [
      { id: 'P1', paidOn: '2026-10-03', amountCents: 85_000n },
      { id: 'P2', paidOn: '2026-10-08', amountCents: 50_000n, reference: 'EFT-778' }, // not on statement
    ];
    const f = run([s1], payments).filter((x) => x.type === 'payment_missing');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      classification: 'unapplied_payment',
      amountCents: 50_000n,
      dedupeKey: 'pay:P2',
    });
  });

  it('does not flag a recent payment the statement could not yet show (payment lag)', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n);
    const f = run([s1], [{ id: 'P9', paidOn: '2026-10-20', amountCents: 10_000n }]);
    expect(f.some((x) => x.type === 'payment_missing')).toBe(false);
  });

  it('matches each statement payment once (two equal payments, one shown)', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n, {
      payment: { cents: 30_000n, date: '2026-10-02' },
    });
    const f = run(
      [s1],
      [
        { id: 'A', paidOn: '2026-10-02', amountCents: 30_000n },
        { id: 'B', paidOn: '2026-10-03', amountCents: 30_000n },
      ],
    ).filter((x) => x.type === 'payment_missing');
    expect(f.map((x) => x.dedupeKey)).toEqual(['pay:B']);
  });
});

describe('charges, adjustments and tariffs', () => {
  it('detects a duplicated fixed charge', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n, {
      extra: [
        line({
          lineType: 'fixed_charge',
          service: 'refuse',
          description: 'Refuse removal',
          amountCents: 25_000n,
        }),
      ],
    });
    const d = run([s1]).find((x) => x.type === 'duplicate_charge')!;
    expect(d).toMatchObject({ amountCents: 25_000n, service: 'refuse' });
  });

  it('detects an earlier credit adjustment that was later reversed', () => {
    const s1 = month('S1', '2026-08-25', '2026-09-25', 0n, {
      extra: [
        line({
          lineType: 'adjustment',
          description: 'Credit: estimate corrected',
          amountCents: -40_000n,
        }),
      ],
    });
    const s2 = month('S2', '2026-09-25', '2026-10-25', s1.closingCents, {
      extra: [
        line({ lineType: 'reversal', description: 'Reversal of adjustment', amountCents: 40_000n }),
      ],
    });
    const r = run([s1, s2]).find((x) => x.type === 'adjustment_reversed')!;
    expect(r.amountCents).toBe(40_000n);
  });

  it('flags an agreed dispute credit that never appeared, only after the outcome lag', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n);
    const disputes = [{ id: 'D1', resolvedOn: '2026-09-01', agreedCreditCents: 70_000n }];
    const f = run([s1], [], { disputes }).find((x) => x.type === 'adjustment_not_applied')!;
    expect(f).toMatchObject({ classification: 'refund_due', amountCents: 70_000n });
    const early = run([s1], [], { disputes: [{ ...disputes[0]!, resolvedOn: '2026-11-01' }] });
    expect(early.some((x) => x.type === 'adjustment_not_applied')).toBe(false);
  });

  it('flags a line whose amount is not quantity x rate', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n, {
      extra: [
        line({
          lineType: 'charge',
          service: 'electricity',
          description: 'Electricity',
          quantity: 400,
          unit: 'kWh',
          rate: 3.5,
          amountCents: 150_000n, // 400 x 3.50 = 1400.00
        }),
      ],
    });
    const t = run([s1]).find((x) => x.type === 'possible_tariff_error')!;
    expect(t).toMatchObject({
      classification: 'estimated_overcharge',
      certainty: 'possible',
      amountCents: 10_000n,
    });
  });

  it('flags a rate jump outside the July tariff change, but not across July', () => {
    const s1 = month('S1', '2026-08-25', '2026-09-25', 0n, { waterRate: 30 });
    const s2 = month('S2', '2026-09-25', '2026-10-25', s1.closingCents, { waterRate: 45 });
    const j = run([s1, s2]).find((x) => x.dedupeKey.startsWith('ratejump:'))!;
    expect(j.amountCents).toBe(30_000n); // 20 kL x R15
    const j1 = month('J1', '2026-05-25', '2026-06-25', 0n, { waterRate: 30 });
    const j2 = month('J2', '2026-06-25', '2026-07-25', j1.closingCents, { waterRate: 45 });
    expect(run([j1, j2]).some((x) => x.dedupeKey.startsWith('ratejump:'))).toBe(false);
  });

  it("flags billed consumption that does not match the statement's own readings", () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n, {
      extra: [
        line({
          lineType: 'charge',
          service: 'electricity',
          description: 'Electricity',
          quantity: 500,
          unit: 'kWh',
          rate: 3,
          amountCents: 150_000n,
          readingPrevious: 10_000,
          readingCurrent: 10_400,
        }),
      ],
    });
    const r = run([s1]).find((x) => x.dedupeKey.startsWith('readings:'))!;
    expect(r).toMatchObject({ classification: 'estimated_overcharge', amountCents: 30_000n }); // 100 kWh x R3
  });
});

describe('meter reconciliation', () => {
  const s1 = month('S1', '2026-09-25', '2026-10-25', 0n, { waterKl: 30, estimated: true }); // R900 water
  const meter = (metered: number | null, extra: Partial<Parameters<typeof run>[2]> = {}) => ({
    meters: [
      {
        statementId: 'S1',
        service: 'water' as const,
        metered,
        quality: 'complete' as const,
        discontinuity: false,
        readings: [],
        meterLabel: 'Main water meter',
      },
    ],
    ...extra,
  });

  it('estimates the excess when the bill exceeds verified readings, never as a confirmed credit', () => {
    const f = run([s1], [], meter(18)).find((x) => x.type === 'excess_consumption')!;
    // 30 billed - 18 metered = 12 kL at R30 = R360
    expect(f).toMatchObject({
      classification: 'estimated_overcharge',
      certainty: 'likely',
      amountCents: 36_000n,
    });
    expect(f.explanation).toContain('not a confirmed overcharge');
  });

  it('stays silent inside the tolerance, and when readings are insufficient or the meter was replaced', () => {
    expect(run([s1], [], meter(28)).some((x) => x.type === 'excess_consumption')).toBe(false);
    const insufficient = run([s1], [], {
      meters: [{ ...meter(10).meters[0]!, quality: 'insufficient' as const }],
    });
    expect(insufficient.some((x) => x.type === 'excess_consumption')).toBe(false);
    const replaced = run([s1], [], { meters: [{ ...meter(10).meters[0]!, discontinuity: true }] });
    expect(replaced.some((x) => x.type === 'excess_consumption')).toBe(false);
  });

  it('reports under-billing as a catch-up risk with no amount', () => {
    const f = run([s1], [], meter(40)).find((x) => x.type === 'consumption_mismatch')!;
    expect(f.amountCents).toBeNull();
  });

  it('flags unusually high usage against history as a possible issue, not proof', () => {
    const hist = [
      month('H1', '2026-05-25', '2026-06-25', 0n, { waterKl: 20 }),
      month('H2', '2026-06-25', '2026-07-25', 0n, { waterKl: 22 }),
      month('H3', '2026-07-25', '2026-08-25', 0n, { waterKl: 18 }),
      month('H4', '2026-08-25', '2026-09-25', 0n, { waterKl: 60 }),
    ];
    // chain the balances so no opening-balance findings interfere
    for (let i = 1; i < hist.length; i++) {
      const sum = hist[i]!.closingCents - hist[i]!.openingCents;
      hist[i] = {
        ...hist[i]!,
        openingCents: hist[i - 1]!.closingCents,
        closingCents: hist[i - 1]!.closingCents + sum,
      };
    }
    const f = run(hist).filter((x) => x.dedupeKey.startsWith('usage:'));
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      classification: 'suspected_error',
      certainty: 'possible',
      amountCents: 120_000n,
    }); // median of 20/22/18 = 20; (60-20) x R30
  });
});

describe('determinism and helpers', () => {
  it('returns identical findings for identical input (idempotent re-runs)', () => {
    const s1 = month('S1', '2026-09-25', '2026-10-25', 0n, { closing: 99_000n });
    expect(run([s1])).toEqual(run([s1]));
  });

  it('formats rand amounts with a space thousands separator', () => {
    expect(formatRand(123_456_78n)).toBe('R123 456.78');
    expect(formatRand(-5n)).toBe('-R0.05');
  });

  it('splits a credit across leases in proportion to their charges, to the cent', () => {
    const split = suggestTenantSplit(10_000n, [
      { leaseId: 'a', chargedCents: 1n },
      { leaseId: 'b', chargedCents: 1n },
      { leaseId: 'c', chargedCents: 1n },
    ]);
    expect(split.map((s) => s.suggestedCents)).toEqual([3_334n, 3_333n, 3_333n]);
    expect(split.reduce((a, s) => a + s.suggestedCents, 0n)).toBe(10_000n);
  });
});
