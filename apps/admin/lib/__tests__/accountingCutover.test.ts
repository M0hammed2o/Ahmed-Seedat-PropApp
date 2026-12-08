import { describe, expect, it } from 'vitest';
import {
  cutoverLineSchema,
  prefillCutoverLinesFromImport,
  type ImportRowForPrefill,
} from '../accountingCutover';

// Fictional rows only.
const row = (over: Partial<ImportRowForPrefill>): ImportRowForPrefill => ({
  sourceKey: 'Sched!R6',
  sourceRow: 6,
  recordClass: 'tenant',
  tenantId: '00000000-0000-4000-8000-000000000001',
  tenantName: 'Example Trading',
  propertyId: '00000000-0000-4000-8000-000000000003',
  amounts: {},
  ...over,
});

describe('accounting cutover prefill from an imported schedule', () => {
  it('starts every line excluded with the unverified-figure reason', () => {
    const { lines } = prefillCutoverLinesFromImport(
      [
        row({
          amounts: {
            outstandingBalance: { displayed: '1500.25' },
            deposit: { displayed: '9000.00' },
            receipt: { displayed: '-4000.00' },
          },
        }),
      ],
      new Map([['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']]),
    );
    expect(lines.map((l) => [l.kind, l.amount])).toEqual([
      ['tenant_debit', 1500.25],
      ['deposit_held', 9000],
      ['historical_receipt', 4000],
    ]);
    expect(
      lines.every(
        (l) => l.status === 'excluded' && /Unverified figure/.test(l.exclusionReason ?? ''),
      ),
    ).toBe(true);
    expect(lines.every((l) => cutoverLineSchema.safeParse(l).success)).toBe(true);
  });

  it('turns a negative balance into a credit, never a negative amount', () => {
    const { lines } = prefillCutoverLinesFromImport(
      [row({ amounts: { outstandingBalance: { calculated: '-820.10' } } })],
      new Map([['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']]),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'tenant_credit', amount: 820.1 });
  });

  it('skips balances and deposits for a tenant without a lease or agreement, but keeps evidence', () => {
    const { lines, skipped } = prefillCutoverLinesFromImport(
      [
        row({
          amounts: { outstandingBalance: { displayed: '100' }, receipt: { displayed: '-50' } },
        }),
      ],
      new Map(),
    );
    expect(lines.map((l) => l.kind)).toEqual(['historical_receipt']);
    expect(skipped[0]!.reason).toMatch(/no lease or rental agreement/);
  });

  it('never guesses a suspense amount into a line, and ignores vacant and placeholder rows', () => {
    const { lines, skipped } = prefillCutoverLinesFromImport(
      [
        row({ amounts: { suspense: { displayed: '-300' } } }),
        row({
          recordClass: 'vacant',
          tenantId: null,
          amounts: { outstandingBalance: { displayed: '10' } },
        }),
      ],
      new Map([['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']]),
    );
    expect(lines).toHaveLength(0);
    expect(skipped.map((s) => s.reason)).toEqual([expect.stringMatching(/suspense/)]);
  });

  it('rejects amounts with more than two decimals and excluded lines without a reason', () => {
    expect(
      cutoverLineSchema.safeParse({ kind: 'tenant_debit', amount: 1.005, description: 'x' })
        .success,
    ).toBe(false);
    expect(
      cutoverLineSchema.safeParse({
        kind: 'tenant_debit',
        amount: 1,
        description: 'x',
        status: 'excluded',
      }).success,
    ).toBe(false);
  });
});
