import { describe, expect, it } from 'vitest';
import { reminderOutcomeIsFinal } from '../systemJobs';

// Audit 2026-11-21, WA-07: a reminder's "sent" marker used to be stamped whatever happened, so one
// provider outage or unapproved template permanently used up that schedule's only rent reminder.

describe('reminderOutcomeIsFinal', () => {
  const base = { deliveryConfigured: true };

  it('stamps when the message went out', () => {
    expect(reminderOutcomeIsFinal({ ...base, sent: true, whatsappMessageId: 'm' })).toBe(true);
  });

  it.each(['already_sent', 'no_phone', 'invalid_phone', 'preference_disabled'] as const)(
    'stamps when it can never be sent as things stand (%s)',
    (reason) => {
      expect(reminderOutcomeIsFinal({ ...base, sent: false, reason })).toBe(true);
    },
  );

  it.each(['send_failed', 'template_not_approved', 'uat_override_invalid'] as const)(
    'leaves it unstamped so the next daily run retries (%s)',
    (reason) => {
      expect(reminderOutcomeIsFinal({ ...base, sent: false, reason })).toBe(false);
    },
  );

  it('treats an exception (no result at all) as transient', () => {
    expect(reminderOutcomeIsFinal(null)).toBe(false);
  });
});
