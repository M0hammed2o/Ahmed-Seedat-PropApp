import { beforeEach, describe, expect, it, vi } from 'vitest';

// Scheduled-job monitoring (migration 221): stale daily run -> alert; dead letters -> one manager
// notification per organisation; opted-out numbers are not reported as faults.

const capture = vi.fn();
const notify = vi.fn();
vi.mock('@/lib/errorTracking', () => ({ captureServerError: (...a: unknown[]) => capture(...a) }));
vi.mock('@/lib/notify', () => ({ notifyPropertyStaff: (...a: unknown[]) => notify(...a) }));

import { checkJobHealth, withJobRun } from '../systemJobRuns';

function fakeDb(
  runs: { status: string; started_at: string; finished_at: string | null }[],
  dead: { org_id: string; failure_reason: string | null }[],
) {
  const inserted: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  return {
    inserted,
    updated,
    from: (table: string) => {
      if (table === 'system_job_runs') {
        return {
          select: () => ({
            eq: () => ({
              order: () => ({ limit: () => Promise.resolve({ data: runs, error: null }) }),
            }),
          }),
          insert: (row: Record<string, unknown>) => {
            inserted.push(row);
            return {
              select: () => ({
                single: () => Promise.resolve({ data: { id: 'run-1' }, error: null }),
              }),
            };
          },
          update: (row: Record<string, unknown>) => {
            updated.push(row);
            return { eq: () => Promise.resolve({ error: null }) };
          },
        };
      }
      if (table === 'whatsapp_messages') {
        return {
          select: () => ({
            not: () => ({
              gte: () => ({ limit: () => Promise.resolve({ data: dead, error: null }) }),
            }),
          }),
        };
      }
      throw new Error(table);
    },
  };
}

const now = new Date('2026-11-22T12:00:00Z');
beforeEach(() => vi.clearAllMocks());

describe('checkJobHealth', () => {
  it('alerts when the daily run has not succeeded in 26 hours', async () => {
    const db = fakeDb(
      [
        {
          status: 'succeeded',
          started_at: '2026-11-21T06:00:00Z',
          finished_at: '2026-11-21T06:05:00Z',
        },
      ],
      [],
    );
    const h = await checkJobHealth(db as never, now);
    expect(h.dailyJobsStale).toBe(true);
    expect(capture).toHaveBeenCalledOnce();
  });

  it('is quiet when the last run succeeded recently', async () => {
    const db = fakeDb(
      [
        {
          status: 'succeeded',
          started_at: '2026-11-22T02:00:00Z',
          finished_at: '2026-11-22T02:05:00Z',
        },
      ],
      [],
    );
    expect((await checkJobHealth(db as never, now)).dailyJobsStale).toBe(false);
    expect(capture).not.toHaveBeenCalled();
  });

  it('alerts when only failed runs exist, but not on a fresh deploy with no runs', async () => {
    const failed = fakeDb(
      [{ status: 'failed', started_at: '2026-11-22T02:00:00Z', finished_at: null }],
      [],
    );
    expect((await checkJobHealth(failed as never, now)).dailyJobsStale).toBe(true);
    vi.clearAllMocks();
    expect((await checkJobHealth(fakeDb([], []) as never, now)).dailyJobsStale).toBe(false);
  });

  it('notifies each affected organisation once and ignores opt-outs', async () => {
    const db = fakeDb(
      [{ status: 'succeeded', started_at: '2026-11-22T02:00:00Z', finished_at: null }],
      [
        { org_id: 'a', failure_reason: 'retries_exhausted' },
        { org_id: 'a', failure_reason: 'permanent_provider_error' },
        { org_id: 'b', failure_reason: 'opted_out' },
      ],
    );
    const h = await checkJobHealth(db as never, now);
    expect(h.deadLettersNotified).toBe(1);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]?.[1]).toMatchObject({
      orgId: 'a',
      minRole: 'manager',
      title: expect.stringContaining('2 WhatsApp messages'),
    });
  });
});

describe('withJobRun', () => {
  it('records success and failure, reports failures and rethrows', async () => {
    const db = fakeDb([], []);
    await expect(withJobRun(db as never, 'x-job', async () => ({ ok: 1 }))).resolves.toEqual({
      ok: 1,
    });
    expect(db.updated[0]).toMatchObject({ status: 'succeeded' });
    await expect(
      withJobRun(db as never, 'x-job', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(db.updated[1]).toMatchObject({ status: 'failed', error: 'boom' });
    expect(capture).toHaveBeenCalledOnce();
  });
});
