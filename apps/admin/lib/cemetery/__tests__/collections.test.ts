import { describe, expect, it } from 'vitest';
import { confirmPlansSchema, contactSchema, enrolSchema } from '@/lib/cemetery/collections';

// Request validation for plot maintenance and collections (migration 202). The database enforces the same rules;
// these checks give staff a clear message before a round trip.

const id = '11111111-1111-4111-8111-111111111111';

describe('cemetery collections schemas', () => {
  it('enrolment is a dry run unless asked otherwise, and needs a positive amount', () => {
    const ok = enrolSchema.parse({ cemeteryId: id, amount: 150, startDate: '2026-12-01' });
    expect(ok.dryRun).toBe(true);
    expect(ok.description).toBe('Grave maintenance');
    expect(
      enrolSchema.safeParse({ cemeteryId: id, amount: 0, startDate: '2026-12-01' }).success,
    ).toBe(false);
  });

  it('confirmation needs at least one plan and a note', () => {
    expect(confirmPlansSchema.safeParse({ planIds: [], note: 'x' }).success).toBe(false);
    expect(confirmPlansSchema.safeParse({ planIds: [id], note: '  ' }).success).toBe(false);
    expect(confirmPlansSchema.safeParse({ planIds: [id], note: 'Register checked' }).success).toBe(
      true,
    );
  });

  const inDays = (n: number) =>
    new Date(Date.now() + 2 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);

  it('a promise to pay needs a date, and only a promise may carry one', () => {
    const base = { purchaserId: id, channel: 'phone' as const };
    expect(contactSchema.safeParse({ ...base, outcome: 'promise_to_pay' }).success).toBe(false);
    expect(
      contactSchema.safeParse({ ...base, outcome: 'promise_to_pay', promiseDate: inDays(7) })
        .success,
    ).toBe(true);
    expect(
      contactSchema.safeParse({ ...base, outcome: 'no_answer', promiseDate: inDays(7) }).success,
    ).toBe(false);
    expect(contactSchema.safeParse({ ...base, outcome: 'no_answer' }).success).toBe(true);
  });

  it('a promise date cannot be in the past (verifier finding F7)', () => {
    const base = { purchaserId: id, channel: 'phone' as const, outcome: 'promise_to_pay' as const };
    expect(contactSchema.safeParse({ ...base, promiseDate: inDays(-1) }).success).toBe(false);
    expect(contactSchema.safeParse({ ...base, promiseDate: inDays(0) }).success).toBe(true);
    expect(contactSchema.safeParse({ ...base, promiseDate: inDays(90) }).success).toBe(true);
    expect(contactSchema.safeParse({ ...base, promiseDate: inDays(120) }).success).toBe(false);
  });
});
