import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const { routeCopilotIntent, copilotAiProvider } = await import('../managerCopilot');
const { daysBetween, mapSettingsRow, DEFAULT_TENANT_MESSAGING_SETTINGS } =
  await import('../tenantMessagingSettings');

describe('routeCopilotIntent', () => {
  it.each([
    ["Which tenants haven't paid this month?", 'unpaid_this_month'],
    ['Who is overdue?', 'overdue_rent'],
    ['Send reminders to overdue tenants', 'send_overdue_reminders'],
    ['remind everyone who is late with rent', 'send_overdue_reminders'],
    ['Show outstanding maintenance', 'open_maintenance'],
    ['Which leases expire in the next two months?', 'leases_expiring'],
    ['What needs my attention?', 'needs_attention'],
    ['Any WhatsApp conversations waiting for a person?', 'conversations_waiting'],
    ['What is waiting for my approval?', 'pending_approvals'],
    ['hello', 'menu'],
  ])('%s -> %s', (text, intent) => {
    expect(routeCopilotIntent(text)).toBe(intent);
  });
});

describe('copilotAiProvider', () => {
  it('needs the switch and a key', () => {
    expect(copilotAiProvider({})).toBeNull();
    expect(copilotAiProvider({ COPILOT_AI_PROVIDER: 'anthropic' })).toBeNull();
    expect(copilotAiProvider({ COPILOT_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' })).toBe(
      'anthropic',
    );
  });
});

describe('tenant messaging settings helpers', () => {
  it('no row means the pre-219 behaviour: reminders on, 3 / 30 days, assistant off', () => {
    expect(mapSettingsRow(null)).toEqual(DEFAULT_TENANT_MESSAGING_SETTINGS);
    expect(DEFAULT_TENANT_MESSAGING_SETTINGS).toMatchObject({
      assistantMode: 'off',
      rentDueDaysBefore: 3,
      leaseExpiryDaysBefore: 30,
      rentDueRemindersEnabled: true,
      overdueNoticesEnabled: true,
    });
  });

  it.each([
    ['2026-11-22', '2026-11-25', 3],
    ['2026-11-22', '2026-11-22', 0],
    ['2026-11-30', '2026-12-01', 1],
    ['2026-12-31', '2027-01-30', 30],
    ['2026-11-22', '2026-11-08', -14],
  ])('daysBetween(%s, %s) = %d', (a, b, n) => expect(daysBetween(a, b)).toBe(n));
});

describe('routeCopilotIntent — property groups, occupancy and imported schedules', () => {
  it.each([
    ['What properties belong to Example Holdings?', 'ownership_structure'],
    ['Who owns the Main Road building?', 'ownership_structure'],
    ['What was the October rental schedule?', 'historical_schedule'],
    ['How much electricity was charged during October?', 'historical_schedule'],
    ['Which units are vacant?', 'vacant_units'],
    ['Which tenants still require lease documentation?', 'lease_paperwork_pending'],
    ['Which occupancies are awaiting verification?', 'occupancy_to_verify'],
    ['What properties am I authorised to view?', 'my_access'],
    // Existing intents keep their routes.
    ['Which leases expire in the next two months?', 'leases_expiring'],
    ['Who is overdue?', 'overdue_rent'],
  ])('%s -> %s', (text, intent) => {
    expect(routeCopilotIntent(text)).toBe(intent);
  });
});
