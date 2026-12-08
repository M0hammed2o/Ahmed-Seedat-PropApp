import { describe, expect, it } from 'vitest';
import {
  reconcileMunicipalAccount,
  type LineInput,
  type PaymentInput,
  type StatementInput,
} from '../engine';

// Large-account guard: ten years of monthly statements with 40 lines each (4 800 lines), 120 recorded
// payments and 20 dispute outcomes. The engine is pure and must stay fast and deterministic at this
// size (the runner pages the database reads; this checks the computation itself).

function bigAccount() {
  const statements: StatementInput[] = [];
  const payments: PaymentInput[] = [];
  let opening = 0n;
  for (let m = 0; m < 120; m++) {
    const start = new Date(Date.UTC(2017, m, 25)).toISOString().slice(0, 10);
    const end = new Date(Date.UTC(2017, m + 1, 25)).toISOString().slice(0, 10);
    const lines: LineInput[] = [];
    for (let k = 0; k < 38; k++)
      lines.push({
        id: `s${m}l${k}`,
        lineType: k % 3 === 0 ? 'fixed_charge' : 'charge',
        service: (['water', 'electricity', 'refuse', 'sanitation'] as const)[k % 4]!,
        description: `Charge ${k}`,
        amountCents: BigInt(1000 + k * 37),
        quantity: k % 3 === 0 ? null : 10 + (k % 7),
        unit: k % 3 === 0 ? null : k % 2 ? 'kWh' : 'kL',
        rate: k % 3 === 0 ? null : (1000 + k * 37) / 100 / (10 + (k % 7)),
        tariffCode: k % 3 === 0 ? null : `T${k % 5}`,
      });
    const charges = lines.reduce((a, l) => a + l.amountCents, 0n);
    const paid = charges + opening;
    lines.push({
      id: `s${m}pay`,
      lineType: 'payment',
      service: 'other',
      description: 'Payment',
      amountCents: -paid,
      lineDate: new Date(Date.UTC(2017, m, 28)).toISOString().slice(0, 10),
    });
    lines.push({
      id: `s${m}vat`,
      lineType: 'vat',
      service: 'other',
      description: 'VAT',
      amountCents: 0n,
    });
    payments.push({
      id: `p${m}`,
      paidOn: new Date(Date.UTC(2017, m, 27)).toISOString().slice(0, 10),
      amountCents: paid,
    });
    statements.push({
      id: `s${m}`,
      statementDate: end,
      periodStart: start,
      periodEnd: end,
      openingCents: opening,
      closingCents: 0n,
      lines,
    });
    opening = 0n;
  }
  return { statements, payments };
}

describe('engine performance on a large account', () => {
  it('reconciles 120 statements / 4 800 lines / 120 payments quickly and deterministically', () => {
    const { statements, payments } = bigAccount();
    const config = {
      asOf: '2027-02-01',
      balanceToleranceCents: 100n,
      consumptionTolerancePct: 10,
      highUsageRatio: 2,
      paymentLagDays: 10,
    };
    const disputes = Array.from({ length: 20 }, (_, i) => ({
      id: `d${i}`,
      resolvedOn: '2020-01-15',
      agreedCreditCents: 0n,
    }));
    const t0 = performance.now();
    const a = reconcileMunicipalAccount({ statements, payments, meters: [], disputes, config });
    const ms = performance.now() - t0;
    const b = reconcileMunicipalAccount({ statements, payments, meters: [], disputes, config });
    expect(a.map((f) => f.dedupeKey)).toEqual(b.map((f) => f.dedupeKey));
    // Every payment is on its statement and every statement adds up: nothing to report.
    expect(
      a.filter((f) => f.type === 'payment_missing' || f.type === 'statement_arithmetic'),
    ).toEqual([]);
    expect(ms).toBeLessThan(2000);
  });
});
