import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const { occupancyCreateSchema, occupancyUpdateSchema } = await import('../occupancy');

const UNIT = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';

describe('occupancy input validation', () => {
  it('accepts rent in rand and cents and leaves unknowns empty', () => {
    const r = occupancyCreateSchema.parse({
      unitIds: [UNIT],
      tenantId: TENANT,
      agreedRent: '12500.50',
    });
    expect(r).toMatchObject({ agreedRent: 12500.5, leasePaperwork: 'pending' });
    expect(r.occupiedSince).toBeUndefined();
    expect(r.rentVatPercent).toBeUndefined();
  });
  it('rejects more than two decimals, negative rent and a balance without a date', () => {
    expect(
      occupancyCreateSchema.safeParse({ unitIds: [UNIT], tenantId: TENANT, agreedRent: 1234.567 })
        .success,
    ).toBe(false);
    expect(
      occupancyCreateSchema.safeParse({ unitIds: [UNIT], tenantId: TENANT, agreedRent: -1 })
        .success,
    ).toBe(false);
    expect(
      occupancyCreateSchema.safeParse({ unitIds: [UNIT], tenantId: TENANT, declaredBalance: 10 })
        .success,
    ).toBe(false);
    expect(occupancyCreateSchema.safeParse({ unitIds: [], tenantId: TENANT }).success).toBe(false);
  });
  it('allows a negative declared balance (a credit) and refuses unknown fields on update', () => {
    expect(
      occupancyCreateSchema.safeParse({
        unitIds: [UNIT],
        tenantId: TENANT,
        declaredBalance: -250.25,
        declaredBalanceAsOf: '2026-10-31',
      }).success,
    ).toBe(true);
    expect(occupancyUpdateSchema.safeParse({ tenantId: TENANT }).success).toBe(false);
  });
});
