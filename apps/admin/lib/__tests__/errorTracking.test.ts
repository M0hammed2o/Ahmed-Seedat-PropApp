import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { captureServerError, fingerprintError, redact, routePattern } from '../errorTracking';

// Phase 0 (TD-82): error tracking must never leak secrets or personal data, must group the same
// problem under one fingerprint, and must never throw. The database (record_app_error) is the
// dependency and is stubbed; the RPC itself is covered by
// supabase/tests/app_error_events_and_health.test.sql.

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.ERROR_ALERT_EMAIL;
});

// Built at runtime: ci.yml's secret scan greps the source for key-shaped literals, and a fixture must not
// look like a leaked key. The value is fake.
const FAKE_KEY = ['sb', 'secret', 'FAKEFAKEFAKE12345'].join('_');

describe('redact', () => {
  it('removes tokens, keys, e-mail addresses, numbers and record ids', () => {
    const raw =
      'failed for jane.doe@example.com with Bearer abcdefghijklmnop token=s3cr3tvalue ' +
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U ' +
      `key ${FAKE_KEY} id 9dfbccef-1111-4a2b-9c3d-abcdefabcdef phone +27 82 555 0123 ID 8001015009087`;
    const out = redact(raw);
    for (const leaked of [
      'jane.doe@example.com',
      'abcdefghijklmnop',
      's3cr3tvalue',
      'eyJhbGciOiJIUzI1NiJ9',
      FAKE_KEY,
      '9dfbccef-1111-4a2b-9c3d-abcdefabcdef',
      '555 0123',
      '8001015009087',
    ]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain('[email]');
    expect(out).toContain('[id]');
  });
});

describe('routePattern', () => {
  it('keeps the route shape and drops ids, numbers and the query string', () => {
    expect(
      routePattern('/api/v1/cemetery/sites/9dfbccef-1111-4a2b-9c3d-abcdefabcdef?token=abc'),
    ).toBe('/api/v1/cemetery/sites/[id]');
    expect(routePattern('/invoices/2296/pdf')).toBe('/invoices/[n]/pdf');
    expect(routePattern('/api/v1/cemetery/sites/[id]')).toBe('/api/v1/cemetery/sites/[id]');
    expect(routePattern(null)).toBeNull();
  });
});

describe('fingerprintError', () => {
  it('groups the same problem whatever the ids and amounts, and separates different problems', () => {
    const a = fingerprintError({
      source: 'request',
      route: '/api/x',
      name: 'Error',
      message: 'payment 9dfbccef-1111-4a2b-9c3d-abcdefabcdef expected 499, got 1',
    });
    const b = fingerprintError({
      source: 'request',
      route: '/api/x',
      name: 'Error',
      message: 'payment 0abcdef1-2222-4a2b-9c3d-abcdefabcdef expected 299, got 7',
    });
    const c = fingerprintError({
      source: 'request',
      route: '/api/y',
      name: 'Error',
      message: 'payment 0abcdef1-2222-4a2b-9c3d-abcdefabcdef expected 299, got 7',
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('captureServerError', () => {
  it('records a redacted, grouped occurrence and logs one structured line', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ occurrences: 1, is_new: true, last_alerted_at: null }],
      error: null,
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await captureServerError(
      new Error('could not load invoice for owner@example.com'),
      {
        source: 'request',
        route: '/api/v1/invoices/9dfbccef-1111-4a2b-9c3d-abcdefabcdef?x=1',
        method: 'GET',
      },
      { client: { rpc } as unknown as SupabaseClient },
    );
    expect(rpc).toHaveBeenCalledTimes(1); // no alert e-mail configured -> no second call
    const [fn, args] = rpc.mock.calls[0]!;
    expect(fn).toBe('record_app_error');
    expect(args.p_route).toBe('/api/v1/invoices/[id]');
    expect(args.p_message).toBe('could not load invoice for [email]');
    expect(JSON.stringify(args)).not.toContain('owner@example.com');
    const line = JSON.parse(log.mock.calls[0]![0] as string);
    expect(line).toMatchObject({
      event: 'app_error',
      source: 'request',
      fingerprint: args.p_fingerprint,
    });
  });

  it('never throws, even when recording fails or the client is missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = { rpc: vi.fn().mockRejectedValue(new Error('network down')) };
    await expect(
      captureServerError(
        new Error('x'),
        { source: 'job' },
        {
          client: failing as unknown as SupabaseClient,
        },
      ),
    ).resolves.toBeUndefined();
    await expect(
      captureServerError('not an Error object', { source: 'webhook' }, { client: null }),
    ).resolves.toBeUndefined();
  });
});
