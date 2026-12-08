import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { runCemeteryReservationExpiryJob } from '../systemJobs';

// TD-83 (migration 189): the daily job releases a lapsed, unprotected cemetery reservation and
// leaves held ones in place. Real integration test against the local Supabase instance (the sweep
// covers every cemetery-enabled organisation in the database, so assertions are on this file's own
// sites, and counts are lower bounds). The full rule matrix is in
// supabase/tests/cemetery_reservation_expiry.test.sql.

const SUPABASE_URL = 'http://127.0.0.1:54321';
const SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

let supabaseReachable = false;
try {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/health`);
  supabaseReachable = res.ok;
} catch {
  supabaseReachable = false;
}
const describeIfSupabase = supabaseReachable ? describe : describe.skip;

/** South African business date, offset by `days`. */
function sast(days = 0): string {
  return new Date(Date.now() + 2 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
}

describeIfSupabase('cemetery reservation expiry job (real local Supabase integration)', () => {
  const service: SupabaseClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const orgId = randomUUID();
  const sectionId = randomUUID();
  let lapsedId: string;
  let heldId: string;
  let currentId: string;

  async function site(reference: string) {
    const { data, error } = await service
      .from('cemetery_sites')
      .select('id, sale_status, reserved_until, reservation_hold_reason')
      .eq('section_id', sectionId)
      .eq('reference', reference)
      .single();
    if (error) throw error;
    return data;
  }

  beforeAll(async () => {
    const cemeteryId = randomUUID();
    const purchaserId = randomUUID();
    const steps = [
      () =>
        service.from('organizations').insert({
          id: orgId,
          legal_name: `Expiry Job Vitest ${orgId}`,
          org_type: 'agency',
          status: 'active',
          cemetery_enabled: true,
        }),
      () =>
        service
          .from('cemeteries')
          .insert({ id: cemeteryId, org_id: orgId, name: 'Vitest Park', is_demo: true }),
      () =>
        service.from('cemetery_sections').insert({
          id: sectionId,
          org_id: orgId,
          cemetery_id: cemeteryId,
          code: 'V',
          name: 'Vitest',
          sites_per_row: 5,
        }),
      () =>
        service
          .from('cemetery_purchasers')
          .insert({ id: purchaserId, org_id: orgId, full_name: 'Vitest Family' }),
    ];
    for (const step of steps) {
      const { error } = await step();
      if (error) throw error;
    }
    const { error: genError } = await service.rpc('cemetery_generate_sites', {
      p_section_id: sectionId,
      p_count: 3,
    });
    if (genError) throw genError;
    lapsedId = (await site('V-001')).id;
    heldId = (await site('V-002')).id;
    currentId = (await site('V-003')).id;
    for (const [id, until] of [
      [lapsedId, sast(-1)],
      [heldId, sast(-1)],
      [currentId, sast(5)],
    ] as const) {
      const { error } = await service.rpc('cemetery_reserve_site', {
        p_site_id: id,
        p_purchaser_id: purchaserId,
        p_reserved_until: until,
        p_reserved_on: sast(-7),
      });
      if (error) throw error;
    }
    const { error: holdError } = await service.rpc('cemetery_set_reservation_hold', {
      p_site_id: heldId,
      p_hold: true,
      p_reason: 'Awaiting estate funds',
    });
    if (holdError) throw holdError;
  });

  afterAll(async () => {
    // Cemetery history and audit rows are immutable by design; switching the module off removes
    // this org from every later sweep, which is all a shared local database needs.
    await service.from('organizations').update({ cemetery_enabled: false }).eq('id', orgId);
  });

  it('releases the lapsed reservation, keeps the held one and the current one', async () => {
    const result = await runCemeteryReservationExpiryJob(service);
    expect(result.disabled).toBeUndefined();
    expect(result.expired).toBeGreaterThanOrEqual(1);
    expect(result.held).toBeGreaterThanOrEqual(1);

    expect(await site('V-001')).toMatchObject({ sale_status: 'available', reserved_until: null });
    expect(await site('V-002')).toMatchObject({
      sale_status: 'reserved',
      reservation_hold_reason: 'Awaiting estate funds',
    });
    expect(await site('V-003')).toMatchObject({ sale_status: 'reserved', reserved_until: sast(5) });

    const { data: events } = await service
      .from('cemetery_site_events')
      .select('event_type')
      .eq('site_id', lapsedId);
    expect(events!.map((e) => e.event_type).sort()).toEqual(['reservation_expired', 'reserved']);
  });

  it('is idempotent: a second run does not touch the released site again', async () => {
    await runCemeteryReservationExpiryJob(service);
    const { count } = await service
      .from('cemetery_site_events')
      .select('id', { count: 'exact', head: true })
      .eq('site_id', lapsedId)
      .eq('event_type', 'reservation_expired');
    expect(count).toBe(1);
  });

  it('can be switched off without a deployment (CEMETERY_RESERVATION_EXPIRY_DISABLED)', async () => {
    process.env.CEMETERY_RESERVATION_EXPIRY_DISABLED = 'true';
    try {
      expect(await runCemeteryReservationExpiryJob(service)).toEqual({
        expired: 0,
        held: 0,
        needsReview: 0,
        disabled: true,
      });
    } finally {
      delete process.env.CEMETERY_RESERVATION_EXPIRY_DISABLED;
    }
  });
});
