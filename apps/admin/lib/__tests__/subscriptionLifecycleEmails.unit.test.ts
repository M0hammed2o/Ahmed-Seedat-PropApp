import { beforeEach, describe, expect, it, vi } from 'vitest';

// Migration 244 (TD-112): the lifecycle sweep can move an organisation whose offline arrangement has ended to
// 'overdue' (access continues during the 7-day grace period), and later suspend it. Every transition is audited; the
// emails must be accurate for each case: card customers keep the existing "suspended" message, offline customers get
// messages that never send them to card billing. Fictional ids, no database.

const dispatchEmail = vi.fn(async () => ({ ok: true }));
const writeAuditEvent = vi.fn(async () => undefined);
vi.mock('../emailDispatch', () => ({ dispatchEmail }));
vi.mock('../audit', () => ({ writeAuditEvent }));

const { runSubscriptionLifecycleJob } = await import('../systemJobs');

type Arrangement = { kind: string; ends_on: string; plan_id: string };

function fakeClient(
  transitions: unknown[],
  arrangements: Record<string, Arrangement>,
  expiring: unknown[] = [],
) {
  return {
    rpc: vi.fn(async (name: string) => {
      if (name === 'expire_trials_and_suspend_overdue') return { data: transitions, error: null };
      if (name === 'trials_expiring_soon') return { data: expiring, error: null };
      if (name === 'apply_due_scheduled_plan_changes') return { data: 0, error: null };
      throw new Error(`unexpected rpc ${name}`);
    }),
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      const builder = {
        select: () => builder,
        update: () => builder,
        eq: (column: string, value: unknown) => {
          filters[column] = value;
          return builder;
        },
        is: () => builder,
        in: () => builder,
        not: () => builder,
        limit: () => {
          if (table === 'organization_subscriptions')
            return Promise.resolve({ data: [], error: null });
          return builder;
        },
        maybeSingle: async () => {
          const id = (filters.org_id ?? filters.id) as string;
          if (table === 'organization_commercial_arrangements')
            return { data: arrangements[id] ?? null, error: null };
          if (table === 'organizations')
            return {
              data: { legal_name: `Org ${id}`, overdue_since: '2027-02-01T08:00:00Z' },
              error: null,
            };
          return { data: { user_id: 'user-1' }, error: null };
        },
      };
      return builder;
    },
    auth: {
      admin: { getUserById: async () => ({ data: { user: { email: 'principal@example.test' } } }) },
    },
  };
}

describe('runSubscriptionLifecycleJob emails', () => {
  beforeEach(() => {
    dispatchEmail.mockClear();
    writeAuditEvent.mockClear();
  });

  it('audits every transition; card customers keep the suspended email; overdue without an arrangement sends nothing', async () => {
    const client = fakeClient(
      [
        {
          org_id: 'org-trial',
          previous_status: 'trial',
          new_status: 'suspended',
          reason: 'trial_expired',
        },
        { org_id: 'org-card', previous_status: 'active', new_status: 'overdue', reason: 'other' },
      ],
      {},
    );
    const result = await runSubscriptionLifecycleJob(client as never, null);
    expect(result.transitioned).toBe(2);
    expect(writeAuditEvent).toHaveBeenCalledTimes(2);
    expect(dispatchEmail).toHaveBeenCalledTimes(1);
    expect(dispatchEmail).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ orgId: 'org-trial', templateName: 'subscription_suspended' }),
    );
  });

  it('an ended offline arrangement gets the arrangement-ended email with its grace period, then the offline suspension email', async () => {
    const arrangement = { kind: 'offline_billing', ends_on: '2027-01-31', plan_id: 'plan-1' };
    const client = fakeClient(
      [
        {
          org_id: 'org-offline',
          previous_status: 'active',
          new_status: 'overdue',
          reason: 'offline_arrangement_expired',
        },
        {
          org_id: 'org-offline-2',
          previous_status: 'overdue',
          new_status: 'suspended',
          reason: 'overdue_grace_period_expired',
        },
      ],
      { 'org-offline': arrangement, 'org-offline-2': arrangement },
    );
    await runSubscriptionLifecycleJob(client as never, null);
    expect(dispatchEmail).toHaveBeenCalledTimes(2);
    expect(dispatchEmail).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        orgId: 'org-offline',
        templateName: 'offline_arrangement_ended',
        templateVars: expect.objectContaining({ endsOn: '2027-01-31', graceUntil: '2027-02-08' }),
      }),
    );
    expect(dispatchEmail).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        orgId: 'org-offline-2',
        templateName: 'offline_arrangement_suspended',
        templateVars: expect.objectContaining({ endsOn: '2027-01-31' }),
      }),
    );
  });

  it('an approved trial about to end gets the offline trial reminder with its last day', async () => {
    const client = fakeClient(
      [],
      {
        'org-approved-trial': { kind: 'approved_trial', ends_on: '2027-03-15', plan_id: 'plan-1' },
      },
      [
        {
          org_id: 'org-approved-trial',
          legal_name: 'Example Trial Org',
          trial_ends_at: '2027-03-15T22:00:00Z',
        },
      ],
    );
    await runSubscriptionLifecycleJob(client as never, null);
    expect(dispatchEmail).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        templateName: 'offline_trial_ending',
        templateVars: expect.objectContaining({ trialEndsAt: '2027-03-15' }),
      }),
    );
  });
});
