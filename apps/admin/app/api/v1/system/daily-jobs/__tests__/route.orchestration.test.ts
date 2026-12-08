import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Orchestration-only tests: mocks lib/systemJobs entirely so execution ORDER and PARTIAL-FAILURE
// handling can be asserted deterministically, without depending on real database state (that's
// what route.test.ts, the real-Supabase integration file, is for). Auth is bypassed via a valid
// CRON_JOB_SECRET -- the auth branch itself is covered by route.test.ts.

process.env.CRON_JOB_SECRET = 'orchestration-test-secret';
process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

let callOrder: string[] = [];
let subscriptionsShouldFail = false;
let staleCheckoutsShouldFail = false;
let cemeteryReservationsShouldFail = false;
let rentSchedulesShouldFail = false;
let portfolioIntelligenceShouldFail = false;

vi.mock('@/lib/systemJobs', () => ({
  runSubscriptionLifecycleJob: vi.fn(async () => {
    callOrder.push('subscriptions');
    if (subscriptionsShouldFail) throw new Error('simulated subscriptions failure');
    return { transitioned: 0, transitions: [], remindersSent: 0, scheduledPlanChangesApplied: 0 };
  }),
  runStaleCheckoutExpiryJob: vi.fn(async () => {
    callOrder.push('staleCheckouts');
    if (staleCheckoutsShouldFail) throw new Error('simulated staleCheckouts failure');
    return { expired: 0 };
  }),
  // Job 1c (TD-83, migration 189), added 2026-11-01.
  runCemeteryReservationExpiryJob: vi.fn(async () => {
    callOrder.push('cemeteryReservations');
    if (cemeteryReservationsShouldFail) throw new Error('simulated cemeteryReservations failure');
    return { expired: 0, held: 0, needsReview: 0 };
  }),
  runRentScheduleJob: vi.fn(async () => {
    callOrder.push('rentSchedules');
    if (rentSchedulesShouldFail) throw new Error('simulated rentSchedules failure');
    return {
      through: '2026-01-01',
      leasesProcessed: 0,
      leasesWithNewRows: 0,
      totalCreated: 0,
      createdByOrg: {},
    };
  }),
  runComplianceReminderJob: vi.fn(async () => {
    callOrder.push('compliance');
    return { dueSoonRemindersSent: 0, overdueRemindersSent: 0 };
  }),
  runPaymentAndLeaseReminderJob: vi.fn(async () => {
    callOrder.push('paymentAndLeaseReminders');
    return { rentRemindersSent: 0, rentOverdueNoticesSent: 0, leaseExpiryRemindersSent: 0 };
  }),
  runOwnerMonthlySummaryJob: vi.fn(async () => {
    callOrder.push('ownerMonthlySummary');
    return { summariesGenerated: 0, summariesSent: 0 };
  }),
  runPortfolioIntelligenceJob: vi.fn(async () => {
    callOrder.push('portfolioIntelligence');
    if (portfolioIntelligenceShouldFail) throw new Error('simulated portfolioIntelligence failure');
    return {
      orgsProcessed: 0,
      orgsFailed: 0,
      orgsSkippedOverCap: 0,
      totalInserted: 0,
      totalUpdated: 0,
      totalAutoResolved: 0,
    };
  }),
}));

// Smart Utility job (job 7, 2026-10-08/10): mocked like every other job so this test checks only
// orchestration -- previously it ran for real against the database.
vi.mock('@/lib/smartUtility/jobs', () => ({
  runSmartUtilityJob: vi.fn(async () => {
    callOrder.push('smartUtility');
    return { pollSync: { attempted: 0, succeeded: 0, failed: 0 } };
  }),
  jobFailed: vi.fn(() => false),
}));

// Cemetery operations job (migrations 193+): mocked for the same reason -- unmocked it billed and ran the outbox against
// whatever the local database held, so this test's timing depended on unrelated data.
vi.mock('@/lib/conversationRetention', () => ({
  runConversationRetentionJob: vi.fn(async () => {
    callOrder.push('conversationRetention');
    return { organisations: 0, detail: [] };
  }),
}));
vi.mock('@/lib/municipal/jobs', () => ({
  runMunicipalDailyJob: vi.fn(async () => {
    callOrder.push('municipalReconciliation');
    return { failed: 0 };
  }),
}));

/**
 * The daily run is phased (route.ts, 2026-11-23): phase 1 serial, three concurrent lanes, then
 * portfolioIntelligence. Only the orderings the jobs depend on are asserted -- the interleaving of
 * independent lanes is deliberately unspecified.
 */
function expectPhasedOrder(order: string[]) {
  const at = (name: string) => {
    const i = order.indexOf(name);
    expect(i, `${name} ran`).toBeGreaterThanOrEqual(0);
    return i;
  };
  expect(order.slice(0, 2)).toEqual(['subscriptions', 'staleCheckouts']);
  const lane = (names: string[]) =>
    names.slice(1).forEach((n, k) => expect(at(n)).toBeGreaterThan(at(names[k]!)));
  lane([
    'rentSchedules',
    'compliance',
    'paymentAndLeaseReminders',
    'ownerMonthlySummary',
    'conversationRetention',
  ]);
  lane(['cemeteryReservations', 'cemeteryOperations']);
  lane(['smartUtility', 'municipalReconciliation']);
  expect(order[order.length - 1]).toBe('portfolioIntelligence');
  expect(new Set(order).size).toBe(order.length); // each job exactly once
}

vi.mock('@/lib/cemetery/jobs', () => ({
  runCemeteryDailyJob: vi.fn(async () => {
    callOrder.push('cemeteryOperations');
    return {
      organisations: 0,
      maintenanceInvoices: 0,
      remindersQueued: 0,
      outbox: null,
      failures: [],
    };
  }),
}));

vi.mock('@/lib/audit', () => ({
  writeAuditEvent: vi.fn(async () => {}),
}));

// Phase 0 error tracking (TD-82): a failed job is captured. Mocked so this file stays database-free
// and can assert exactly which jobs were reported.
const { captureServerError } = vi.hoisted(() => ({
  captureServerError: vi.fn(async (_err: unknown, _ctx: unknown) => {}),
}));
vi.mock('@/lib/errorTracking', () => ({ captureServerError }));

const { POST } = await import('../route');
const ROUTE_URL = 'http://localhost/api/v1/system/daily-jobs';

function cronRequest(): NextRequest {
  return new NextRequest(ROUTE_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.CRON_JOB_SECRET}` },
  });
}

describe('POST /api/v1/system/daily-jobs (orchestration, mocked systemJobs)', () => {
  beforeEach(() => {
    callOrder = [];
    subscriptionsShouldFail = false;
    staleCheckoutsShouldFail = false;
    cemeteryReservationsShouldFail = false;
    rentSchedulesShouldFail = false;
    portfolioIntelligenceShouldFail = false;
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('runs phase 1 first, keeps each lane in order, and portfolioIntelligence last', async () => {
    await POST(cronRequest());
    expectPhasedOrder(callOrder);
  });

  it('returns a structured result including every job, with 200 when all succeed', async () => {
    const response = await POST(cronRequest());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.jobs.subscriptions.success).toBe(true);
    expect(body.jobs.staleCheckouts.success).toBe(true);
    expect(body.jobs.cemeteryReservations.success).toBe(true);
    expect(body.jobs.rentSchedules.success).toBe(true);
    expect(body.jobs.compliance.success).toBe(true);
    expect(body.jobs.paymentAndLeaseReminders.success).toBe(true);
    expect(body.jobs.ownerMonthlySummary.success).toBe(true);
    expect(body.jobs.portfolioIntelligence.success).toBe(true);
    expect(captureServerError).not.toHaveBeenCalled();
    expect(typeof body.jobs.subscriptions.durationMs).toBe('number');
    expect(typeof body.jobs.staleCheckouts.durationMs).toBe('number');
    expect(typeof body.jobs.rentSchedules.durationMs).toBe('number');
    expect(typeof body.jobs.compliance.durationMs).toBe('number');
    expect(typeof body.jobs.paymentAndLeaseReminders.durationMs).toBe('number');
    expect(typeof body.jobs.ownerMonthlySummary.durationMs).toBe('number');
    expect(typeof body.jobs.portfolioIntelligence.durationMs).toBe('number');
  });

  it('a subscriptions-job failure does not stop rentSchedules/compliance/paymentAndLeaseReminders/ownerMonthlySummary/portfolioIntelligence from running, and the overall response reports failure', async () => {
    subscriptionsShouldFail = true;
    const response = await POST(cronRequest());
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.jobs.subscriptions.success).toBe(false);
    expect(typeof body.jobs.subscriptions.error).toBe('string');
    // The other jobs still ran despite the first one failing -- they are independent.
    expect(body.jobs.staleCheckouts.success).toBe(true);
    expect(body.jobs.rentSchedules.success).toBe(true);
    expect(body.jobs.compliance.success).toBe(true);
    expect(body.jobs.paymentAndLeaseReminders.success).toBe(true);
    expect(body.jobs.ownerMonthlySummary.success).toBe(true);
    expect(body.jobs.portfolioIntelligence.success).toBe(true);
    expectPhasedOrder(callOrder);
  });

  it('a rentSchedules-job failure is isolated -- subscriptions still reports success, compliance/paymentAndLeaseReminders/ownerMonthlySummary/portfolioIntelligence still run, overall response reports failure', async () => {
    rentSchedulesShouldFail = true;
    const response = await POST(cronRequest());
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.jobs.subscriptions.success).toBe(true);
    expect(body.jobs.staleCheckouts.success).toBe(true);
    expect(body.jobs.rentSchedules.success).toBe(false);
    expect(body.jobs.compliance.success).toBe(true);
    expect(body.jobs.paymentAndLeaseReminders.success).toBe(true);
    expect(body.jobs.ownerMonthlySummary.success).toBe(true);
    expect(body.jobs.portfolioIntelligence.success).toBe(true);
  });

  it('a portfolioIntelligence-job failure is isolated -- every financial job above it still reports success, and it never blocks or corrupts them (it runs last, after they have already completed)', async () => {
    portfolioIntelligenceShouldFail = true;
    const response = await POST(cronRequest());
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.jobs.subscriptions.success).toBe(true);
    expect(body.jobs.staleCheckouts.success).toBe(true);
    expect(body.jobs.rentSchedules.success).toBe(true);
    expect(body.jobs.compliance.success).toBe(true);
    expect(body.jobs.paymentAndLeaseReminders.success).toBe(true);
    expect(body.jobs.ownerMonthlySummary.success).toBe(true);
    expect(body.jobs.portfolioIntelligence.success).toBe(false);
    expect(typeof body.jobs.portfolioIntelligence.error).toBe('string');
  });

  it('a cemetery reservation expiry failure is isolated, reported as a tracked error, and fails the run', async () => {
    cemeteryReservationsShouldFail = true;
    const response = await POST(cronRequest());
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.jobs.cemeteryReservations.success).toBe(false);
    expect(body.jobs.cemeteryReservations.error).toContain(
      'simulated cemeteryReservations failure',
    );
    expect(body.jobs.rentSchedules.success).toBe(true);
    expect(body.jobs.smartUtility.success).toBe(true);
    expect(captureServerError).toHaveBeenCalledTimes(1);
    expect(captureServerError).toHaveBeenCalledWith(expect.any(Error), {
      source: 'job',
      route: 'daily-jobs/cemeteryReservations',
    });
  });

  it('never returns HTTP 200 when any job failed', async () => {
    subscriptionsShouldFail = true;
    const response = await POST(cronRequest());
    expect(response.status).not.toBe(200);
  });

  it('does not leak a raw stack trace -- only a plain error message string', async () => {
    subscriptionsShouldFail = true;
    const response = await POST(cronRequest());
    const body = await response.json();
    expect(body.jobs.subscriptions.error).toBe('simulated subscriptions failure');
    expect(body.jobs.subscriptions.error).not.toMatch(/at .*\.ts:\d+/);
  });
});
