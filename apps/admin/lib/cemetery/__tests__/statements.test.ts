import { describe, expect, it } from 'vitest';
import { previousMonth, runStatementsSchema } from '@/lib/cemetery/statements';

describe('monthly statements helpers', () => {
  it('defaults to the previous month in South African time', () => {
    // 2026-12-01 01:00 SAST is still 2026-11-30 in UTC: the previous SA month is November.
    expect(previousMonth(Date.parse('2026-11-30T23:00:00Z'))).toBe('2026-11');
    expect(previousMonth(Date.parse('2026-11-18T10:00:00Z'))).toBe('2026-10');
    expect(previousMonth(Date.parse('2027-01-10T10:00:00Z'))).toBe('2026-12');
  });

  it('accepts a month and defaults to a dry run', () => {
    expect(runStatementsSchema.parse({ month: '2026-10' })).toEqual({
      month: '2026-10',
      dryRun: true,
    });
    expect(runStatementsSchema.safeParse({ month: '2026-13' }).success).toBe(false);
    expect(runStatementsSchema.safeParse({ month: '2026-10-01' }).success).toBe(false);
  });
});
