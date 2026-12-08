import { describe, expect, it } from 'vitest';
import { duePeriod } from '../submissions';
import { nextSendDate, upcomingSubmission } from '../reporting';
import { sastDateString } from '../consumption';

// Regression for the date-dependent municipal reporting failure (TD-93, fixed 2026-11-23).
// The preview/approval and the daily job must always agree on which billing period is due.
// Every date here is fixed: nothing depends on the day the suite runs.

const day = (d: { start: Date; end: Date }) => [sastDateString(d.start), sastDateString(d.end)];

describe('upcomingSubmission (preview period) vs duePeriod (daily job period)', () => {
  it('reproduces the reported day: 2026-11-22, billing day 25, 5 lead days', () => {
    const now = new Date('2026-11-22T08:00:00Z');
    const due = duePeriod(now, 25, 5);
    expect(due && day(due)).toEqual(['2026-10-25', '2026-11-25']);
    // Before the fix the preview showed 2026-11-25 -> 2026-12-25 here.
    expect(day(upcomingSubmission(now, 25, 5).period)).toEqual(['2026-10-25', '2026-11-25']);
  });

  it('keeps the period that just ended during the one-day grace after the billing day', () => {
    const now = new Date('2026-11-25T09:00:00Z'); // 11:00 SAST on the billing day
    expect(day(upcomingSubmission(now, 25, 5).period)).toEqual(['2026-10-25', '2026-11-25']);
    const due = duePeriod(now, 25, 5);
    expect(due && day(due)).toEqual(['2026-10-25', '2026-11-25']);
  });

  it('moves to the next period after the grace day, scheduled lead_days before its end', () => {
    const now = new Date('2026-11-27T08:00:00Z');
    const next = upcomingSubmission(now, 25, 5);
    expect(day(next.period)).toEqual(['2026-11-25', '2026-12-25']);
    expect(sastDateString(next.scheduledFor)).toBe('2026-12-20');
    expect(duePeriod(now, 25, 5)).toBeNull();
  });

  it('never schedules in the past: inside the window the pack is due now', () => {
    const now = new Date('2026-11-23T08:00:00Z');
    expect(nextSendDate(now, 25, 5).getTime()).toBe(now.getTime());
  });

  it('agrees with duePeriod at every 6-hour step for two years, billing days 1/15/25/28, lead 0-10', () => {
    const startMs = Date.UTC(2026, 0, 1);
    const endMs = Date.UTC(2028, 0, 1);
    let compared = 0;
    for (const billingDay of [1, 15, 25, 28]) {
      for (let lead = 0; lead <= 10; lead++) {
        for (let t = startMs; t < endMs; t += 6 * 3_600_000) {
          const now = new Date(t);
          const due = duePeriod(now, billingDay, lead);
          if (!due) continue;
          const up = upcomingSubmission(now, billingDay, lead);
          if (
            up.period.start.getTime() !== due.start.getTime() ||
            up.period.end.getTime() !== due.end.getTime()
          ) {
            throw new Error(
              `disagree at ${now.toISOString()} day=${billingDay} lead=${lead}: ` +
                `preview ${day(up.period)} job ${day(due)}`,
            );
          }
          compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(10_000);
  });
});
