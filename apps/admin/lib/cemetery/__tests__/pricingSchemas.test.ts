import { describe, expect, it } from 'vitest';
import {
  packageSchema,
  priceBookActionSchema,
  priceItemRow,
  priceItemSchema,
  quoteSchema,
} from '@/lib/cemetery/pricing';

// Request validation for the pricing API (the database is the enforcement; these give field-level answers).

describe('priceItemSchema', () => {
  it('accepts a fixed item and upper-cases its code', () => {
    const r = priceItemSchema.safeParse({
      code: 'opening',
      name: 'Grave opening',
      category: 'opening',
      basis: 'fixed',
      amount: 2300,
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.code).toBe('OPENING');
      expect(r.data.taxTreatment).toBe('standard');
      expect(priceItemRow(r.data)).toMatchObject({ amount: 2300, percent: null, percent_of: null });
    }
  });

  it('requires an amount for a fixed item', () => {
    const r = priceItemSchema.safeParse({
      code: 'X',
      name: 'x',
      category: 'other',
      basis: 'fixed',
    });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.flatten().fieldErrors.amount).toBeTruthy();
  });

  it('requires a percentage and its base for a percentage item, and drops any amount', () => {
    const bad = priceItemSchema.safeParse({
      code: 'FEE',
      name: 'Fee',
      category: 'other',
      basis: 'percent',
    });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.flatten().fieldErrors.percent).toBeTruthy();
      expect(bad.error.flatten().fieldErrors.percentOf).toBeTruthy();
    }
    const ok = priceItemSchema.safeParse({
      code: 'FEE',
      name: 'Fee',
      category: 'burial_service',
      basis: 'percent',
      amount: 99,
      percent: 10,
      percentOf: ['opening', 'prep'],
    });
    expect(ok.success).toBe(true);
    if (ok.success)
      expect(priceItemRow(ok.data)).toMatchObject({
        amount: null,
        percent: 10,
        percent_of: ['OPENING', 'PREP'],
      });
  });

  it('refuses codes with spaces or symbols, and percentages above 100', () => {
    expect(
      priceItemSchema.safeParse({
        code: 'bad code',
        name: 'x',
        category: 'other',
        basis: 'fixed',
        amount: 1,
      }).success,
    ).toBe(false);
    expect(
      priceItemSchema.safeParse({
        code: 'P',
        name: 'x',
        category: 'other',
        basis: 'percent',
        percent: 101,
        percentOf: ['A'],
      }).success,
    ).toBe(false);
  });
});

describe('packageSchema', () => {
  it('needs at least one line and refuses the same item twice', () => {
    expect(packageSchema.safeParse({ code: 'STD', name: 'Standard', lines: [] }).success).toBe(
      false,
    );
    expect(
      packageSchema.safeParse({
        code: 'STD',
        name: 'Standard',
        lines: [{ itemCode: 'OPENING' }, { itemCode: 'opening' }],
      }).success,
    ).toBe(false);
    const ok = packageSchema.safeParse({
      code: 'std',
      name: 'Standard',
      lines: [{ itemCode: 'opening' }],
    });
    expect(ok.success && ok.data.lines[0]).toEqual({
      itemCode: 'OPENING',
      quantity: 1,
      optional: false,
    });
  });
});

describe('quoteSchema and priceBookActionSchema', () => {
  it('needs at least one item or package', () => {
    expect(quoteSchema.safeParse({}).success).toBe(false);
    expect(quoteSchema.safeParse({ items: [{ code: 'tent', quantity: 2 }] }).success).toBe(true);
    expect(quoteSchema.safeParse({ items: [{ code: 'tent', quantity: 0 }] }).success).toBe(false);
  });

  it('knows the four lifecycle actions, and copy needs a name and date', () => {
    expect(priceBookActionSchema.safeParse({ action: 'activate' }).success).toBe(true);
    expect(priceBookActionSchema.safeParse({ action: 'delete' }).success).toBe(false);
    expect(priceBookActionSchema.safeParse({ action: 'copy', name: '2028' }).success).toBe(false);
    expect(
      priceBookActionSchema.safeParse({ action: 'copy', name: '2028', validFrom: '2028-01-01' })
        .success,
    ).toBe(true);
  });
});
