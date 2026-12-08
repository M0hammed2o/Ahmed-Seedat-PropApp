import { describe, expect, it } from 'vitest';
import { routeMunicipalIntent } from '../copilot';
import { routeCopilotIntent } from '@/lib/managerCopilot';

describe('municipal copilot routing', () => {
  it.each([
    ['Does this property have any municipal credit?', 'municipal_credit'],
    ['Have I overpaid my water or electricity account?', 'municipal_overpaid'],
    ['Which properties have unusual utility charges?', 'municipal_unusual'],
    ['Were there any payments that the municipality did not allocate?', 'municipal_unallocated'],
    ['How much credit was carried forward last month?', 'municipal_carried_forward'],
    ['Show me the evidence for this overcharge.', 'municipal_evidence'],
    ['Prepare a dispute for this water bill.', 'municipal_dispute'],
  ])('%s -> %s', (q, intent) => {
    expect(routeMunicipalIntent(q)).toBe(intent);
    expect(routeCopilotIntent(q)).toBe(intent);
  });

  it('leaves the existing copilot intents alone', () => {
    expect(routeCopilotIntent('which reminders were sent and delivered?')).toBe('reminder_status');
    expect(routeCopilotIntent('who is behind on rent?')).toBe('overdue_rent');
    expect(routeCopilotIntent('tell tenants at Sea View: the water will be off on Friday')).toBe(
      'tenant_update',
    );
    expect(routeCopilotIntent('which leases expire soon?')).toBe('leases_expiring');
    expect(routeCopilotIntent('open maintenance tickets')).toBe('open_maintenance');
    expect(routeMunicipalIntent('summarise the portfolio')).toBeNull();
  });
});
