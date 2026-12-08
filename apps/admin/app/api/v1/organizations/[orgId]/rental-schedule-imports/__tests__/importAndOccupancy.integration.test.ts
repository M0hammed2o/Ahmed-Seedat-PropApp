import { beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { fictionalSchedule } from '@/lib/rentalScheduleImport/__tests__/fixtures';
import { rawZip } from '@/lib/rentalScheduleImport/__tests__/hostileZip';
import {
  WORKBOOK_ISOLATION,
  acquireWorkbookSlot,
  uploadReadSlotState,
  workbookSlotState,
} from '@/lib/rentalScheduleImport/workbookIsolation';

// End-to-end through the real route handlers against a real local Supabase (migrations 233-234):
// stage -> duplicate stage -> commit -> occupancy create/confirm/update/end -> cross-organisation
// denial -> revert. Fictional data only. Proves the TypeScript staging payload and the SQL commit
// agree on shape, and that nothing financial or outbound is created.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });

let mockAuthorizationHeader: string | null = null;
vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) =>
      name.toLowerCase() === 'authorization' ? mockAuthorizationHeader : null,
  }),
  cookies: async () => ({ get: () => undefined, set: () => undefined, getAll: () => [] }),
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const imports = await import('../route');
const importDetail = await import('../[importId]/route');
const importCommit = await import('../[importId]/commit/route');
const importRevert = await import('../[importId]/revert/route');
const occupancies = await import('../../../../occupancies/route');
const occupancyItem = await import('../../../../occupancies/[id]/route');
const occupancyConfirm = await import('../../../../occupancies/[id]/confirm/route');
const occupancyEnd = await import('../../../../occupancies/[id]/end/route');
const rentalAgreement = await import('../../../../occupancies/[id]/rental-agreement/route');
const rentInvoicing = await import('../../../../leases/[id]/rent-invoicing/route');

const SUPABASE_URL = 'http://127.0.0.1:54321';
let supabaseReachable = false;
try {
  supabaseReachable = (await fetch(`${SUPABASE_URL}/auth/v1/health`)).ok;
} catch {
  supabaseReachable = false;
}
const describeIfSupabase = supabaseReachable ? describe : describe.skip;

const service: SupabaseClient = createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const password = 'TestPassw0rd!23';
const stamp = Date.now();

async function makeUserWithOrg(label: string) {
  const email = `rsi-${label}-${stamp}@test.propertyvault.example`;
  const { data: created, error } = await service.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error) throw error;
  const client = createClient(SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: session, error: signInError } = await client.auth.signInWithPassword({
    email,
    password,
  });
  if (signInError) throw signInError;
  const { data: orgId, error: orgError } = await client.rpc('create_organization', {
    p_legal_name: `RSI ${label} ${stamp}`,
    p_org_type: 'owner_managed',
  });
  if (orgError) throw orgError;
  await service.rpc('activate_trial_after_payment', { p_org_id: orgId });
  return { userId: created.user!.id, token: session.session!.access_token, orgId: orgId as string };
}

const as = (token: string) => {
  mockAuthorizationHeader = `Bearer ${token}`;
};
const json = (url: string, method: string, body?: unknown) =>
  new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
/** Route handlers must always answer; a missing response fails the test instead of being masked. */
async function must(res: Promise<Response | undefined> | Response | undefined): Promise<Response> {
  const r = await res;
  if (!r) throw new Error('route handler returned no response');
  return r;
}

describeIfSupabase('rental-schedule import and occupancy routes', () => {
  let a: Awaited<ReturnType<typeof makeUserWithOrg>>;
  let b: Awaited<ReturnType<typeof makeUserWithOrg>>;
  let importId: string;

  beforeAll(async () => {
    a = await makeUserWithOrg('a');
    b = await makeUserWithOrg('b');
  });

  const upload = async (orgId: string) => {
    const form = new FormData();
    form.set('file', new File([new Uint8Array(fictionalSchedule())], 'Fictional schedule.xlsx'));
    form.set('periodMonth', '2026-03');
    return must(
      imports.POST(
        new NextRequest(`http://localhost/api/v1/organizations/${orgId}/rental-schedule-imports`, {
          method: 'POST',
          body: form,
        }),
        params({ orgId }),
      ),
    );
  };

  it('stages a workbook as a dry run and is idempotent', async () => {
    as(a.token);
    const first = await upload(a.orgId);
    expect(first.status).toBe(201);
    const body = await first.json();
    importId = body.importId;
    expect(body.summary.counts).toMatchObject({
      records: 8,
      tenants: 5,
      vacant: 1,
      placeholders: 1,
    });
    expect(body.summary.recalculatedTotals.basicRent).toBe('28000.00');
    expect(body.issues.length).toBeGreaterThan(5);
    const { count: props } = await service
      .from('properties')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', a.orgId);
    expect(props).toBe(0); // dry run: nothing created yet

    const again = await upload(a.orgId);
    expect(again.status).toBe(200);
    expect((await again.json()).duplicate).toBe(true);
  });

  it('refuses another organisation', async () => {
    as(b.token);
    const res = await must(
      importDetail.GET(json('http://localhost/x', 'GET'), params({ orgId: a.orgId, importId })),
    );
    expect(res.status).toBe(403);
    const commit = await must(
      importCommit.POST(
        json('http://localhost/x', 'POST', { plan: { sections: [] } }),
        params({ orgId: a.orgId, importId }),
      ),
    );
    expect(commit.status).toBe(403);
  });

  it('refuses staging for an organisation the rollout does not admit, before reading the body', async () => {
    const saved = {
      mode: process.env.RENTAL_SCHEDULE_IMPORT_MODE,
      ids: process.env.RENTAL_SCHEDULE_IMPORT_ORG_IDS,
    };
    try {
      process.env.RENTAL_SCHEDULE_IMPORT_MODE = 'allowlist';
      process.env.RENTAL_SCHEDULE_IMPORT_ORG_IDS = b.orgId;
      as(a.token);
      const refused = await upload(a.orgId);
      expect(refused.status).toBe(403);
      expect((await refused.json()).error.code).toBe('import_not_enabled');
      process.env.RENTAL_SCHEDULE_IMPORT_MODE = 'disabled';
      as(b.token);
      expect((await upload(b.orgId)).status).toBe(403);
    } finally {
      if (saved.mode === undefined) delete process.env.RENTAL_SCHEDULE_IMPORT_MODE;
      else process.env.RENTAL_SCHEDULE_IMPORT_MODE = saved.mode;
      if (saved.ids === undefined) delete process.env.RENTAL_SCHEDULE_IMPORT_ORG_IDS;
      else process.env.RENTAL_SCHEDULE_IMPORT_ORG_IDS = saved.ids;
    }
  });

  it('answers a hostile workbook with a typed 422 and stages nothing (TD-103)', async () => {
    as(a.token);
    const sheet =
      '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>';
    const bomb = rawZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      {
        name: 'xl/workbook.xml',
        data: Buffer.from(
          '<workbook xmlns:r="r"><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>',
        ),
      },
      // 64 MB once inflated; declares 1,000 bytes; under 100 KB on the wire.
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.concat([Buffer.from(sheet), Buffer.alloc(64 * 1024 * 1024, 0x20)]),
        declaredSize: 1000,
      },
    ]);
    const form = new FormData();
    form.set('file', new File([new Uint8Array(bomb)], 'Fictional bomb.xlsx'));
    form.set('periodMonth', '2026-03');
    const res = await must(
      imports.POST(
        new NextRequest(
          `http://localhost/api/v1/organizations/${a.orgId}/rental-schedule-imports`,
          {
            method: 'POST',
            body: form,
          },
        ),
        params({ orgId: a.orgId }),
      ),
    );
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('part_too_large');
    const { count } = await service
      .from('rental_schedule_imports')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', a.orgId);
    expect(count).toBe(1); // only the fictional schedule staged above
  });

  it('refuses an upload at once while every worker slot is taken (TD-107)', async () => {
    as(a.token);
    const held = await acquireWorkbookSlot();
    const queued = [acquireWorkbookSlot(), acquireWorkbookSlot()];
    try {
      const res = await upload(a.orgId);
      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('30');
      expect((await res.json()).error.code).toBe('import_busy');
    } finally {
      held();
      for (const q of queued) (await q)();
    }
    expect(workbookSlotState()).toEqual({ active: 0, queued: 0 });
  });

  it('a stalled upload body never holds the worker; it times out and others proceed (review 11 F2)', async () => {
    const tune = WORKBOOK_ISOLATION as { bodyReadDeadlineMs: number };
    const savedDeadline = tune.bodyReadDeadlineMs;
    tune.bodyReadDeadlineMs = 4_000;
    try {
      // User a starts an upload whose body never finishes. Like a real Next.js request stream, its
      // cancel() never settles either (twelfth review).
      as(a.token);
      const stalledBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('--x\r\nContent-Disposition: form-data;'));
        },
        cancel: () => new Promise<void>(() => undefined),
      });
      const stalled = imports.POST(
        new NextRequest(
          `http://localhost/api/v1/organizations/${a.orgId}/rental-schedule-imports`,
          {
            method: 'POST',
            body: stalledBody,
            headers: { 'content-type': 'multipart/form-data; boundary=x' },
            duplex: 'half',
          } as unknown as ConstructorParameters<typeof NextRequest>[1],
        ),
        params({ orgId: a.orgId }),
      );
      // Wait until the stalled request has passed authentication and holds its read slot.
      for (let i = 0; i < 100 && uploadReadSlotState().active === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(workbookSlotState().active).toBe(0); // the worker is not taken while a body streams
      expect(uploadReadSlotState()).toEqual({ active: 1, users: 1 });

      // The same user cannot start a second upload meanwhile.
      const second = await upload(a.orgId);
      expect(second.status).toBe(503);

      // Another organisation's upload proceeds normally.
      as(b.token);
      const other = await upload(b.orgId);
      expect([200, 201]).toContain(other.status);

      // The stalled upload is refused at the deadline and releases everything.
      const res = await must(stalled);
      expect(res.status).toBe(408);
      expect((await res.json()).error.code).toBe('upload_timeout');
      expect(uploadReadSlotState()).toEqual({ active: 0, users: 0 });
      expect(workbookSlotState()).toEqual({ active: 0, queued: 0 });
    } finally {
      tune.bodyReadDeadlineMs = savedDeadline;
    }
  });

  it('terminates an upload that runs past the time limit and stages nothing (TD-107)', async () => {
    as(a.token);
    const saved = WORKBOOK_ISOLATION.timeoutMs;
    (WORKBOOK_ISOLATION as { timeoutMs: number }).timeoutMs = 1;
    try {
      const form = new FormData();
      form.set('file', new File([new Uint8Array(fictionalSchedule(9))], 'Fictional late.xlsx'));
      form.set('periodMonth', '2026-03');
      const res = await must(
        imports.POST(
          new NextRequest(
            `http://localhost/api/v1/organizations/${a.orgId}/rental-schedule-imports`,
            { method: 'POST', body: form },
          ),
          params({ orgId: a.orgId }),
        ),
      );
      expect(res.status).toBe(422);
      expect((await res.json()).error).toMatchObject({ code: 'too_complex' });
    } finally {
      (WORKBOOK_ISOLATION as { timeoutMs: number }).timeoutMs = saved;
    }
    const { count } = await service
      .from('rental_schedule_imports')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', a.orgId);
    expect(count).toBe(1); // still only the schedule staged in the first test
    expect(workbookSlotState()).toEqual({ active: 0, queued: 0 });
  });

  it('commits in one transaction with no financial or outbound side effects', async () => {
    as(a.token);
    const detail = await (
      await must(
        importDetail.GET(json('http://localhost/x', 'GET'), params({ orgId: a.orgId, importId })),
      )
    ).json();
    expect(detail.rows).toHaveLength(8);
    const plan = {
      sections: [
        {
          key: 'S1',
          action: 'create',
          nickname: 'Example Centre',
          address_line1: '1 Main Road',
          city: 'Example Town',
          property_type: 'retail',
        },
        {
          key: 'S2',
          action: 'create',
          nickname: 'Standalone Building',
          address_line1: '2 Side Street',
          city: 'Example Town',
        },
        { key: 'S3', action: 'skip' },
      ],
    };
    const res = await must(
      importCommit.POST(
        json('http://localhost/x', 'POST', { plan }),
        params({ orgId: a.orgId, importId }),
      ),
    );
    expect(res.status).toBe(200);
    const { result } = await res.json();
    expect(result).toMatchObject({
      properties_created: 2,
      units_created: 6,
      tenants_created: 4,
      occupancies_created: 4,
      rows_skipped: 3,
    });

    const { data: occ } = await service
      .from('unit_occupancies')
      .select('status, agreed_rent, rent_vat_percent, source_reference')
      .eq('org_id', a.orgId);
    expect(occ!.every((o) => o.status === 'pending_verification')).toBe(true);
    const beta = occ!.find((o) => o.source_reference?.endsWith('!R7'));
    expect(Number(beta!.agreed_rent)).toBe(8000);
    expect(occ!.find((o) => o.source_reference?.endsWith('!R9'))!.rent_vat_percent).toBeNull(); // unspecified VAT preserved
    for (const table of [
      'leases',
      'rent_schedules',
      'invoices',
      'journal_entries',
      'trust_ledgers',
      'whatsapp_messages',
    ]) {
      const { count } = await service
        .from(table)
        .select('*', { count: 'exact', head: true })
        .eq('org_id', a.orgId);
      expect(count, table).toBe(0);
    }
    const { count: occupied } = await service
      .from('units')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', a.orgId)
      .eq('status', 'occupied');
    expect(occupied).toBe(0);
  });

  it('records, confirms, updates and ends occupancies through the routes', async () => {
    as(a.token);
    const { data: g4 } = await service
      .from('units')
      .select('id')
      .eq('org_id', a.orgId)
      .eq('unit_label', 'G4')
      .single();
    const { data: tenant } = await service
      .from('tenants')
      .insert({ org_id: a.orgId, full_name: 'Route Test Tenant' })
      .select('id')
      .single();
    const created = await must(
      occupancies.POST(
        json('http://localhost/api/v1/occupancies', 'POST', {
          unitIds: [g4!.id],
          tenantId: tenant!.id,
          agreedRent: 5000,
          rentVatPercent: 15,
        }),
      ),
    );
    expect(created.status).toBe(201);
    const { occupancyId } = await created.json();
    expect(
      (await service.from('units').select('status').eq('id', g4!.id).single()).data!.status,
    ).toBe('occupied');

    const dup = await must(
      occupancies.POST(
        json('http://localhost/api/v1/occupancies', 'POST', {
          unitIds: [g4!.id],
          tenantId: tenant!.id,
        }),
      ),
    );
    expect(dup.status).toBe(409);
    const badBalance = await must(
      occupancies.POST(
        json('http://localhost/api/v1/occupancies', 'POST', {
          unitIds: [g4!.id],
          tenantId: tenant!.id,
          declaredBalance: 100,
        }),
      ),
    );
    expect(badBalance.status).toBe(422);

    const { data: acme } = await service
      .from('unit_occupancies')
      .select('id')
      .eq('org_id', a.orgId)
      .like('source_reference', '%!R6')
      .single();
    expect(
      (
        await must(
          occupancyConfirm.POST(json('http://localhost/x', 'POST'), params({ id: acme!.id })),
        )
      ).status,
    ).toBe(200);
    const { data: g1 } = await service
      .from('units')
      .select('status')
      .eq('org_id', a.orgId)
      .eq('unit_label', 'G1')
      .single();
    expect(g1!.status).toBe('occupied');
    expect(
      (
        await must(
          occupancyItem.PATCH(
            json('http://localhost/x', 'PATCH', { leasePaperwork: 'on_file' }),
            params({ id: acme!.id }),
          ),
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await must(
          occupancyEnd.POST(
            json('http://localhost/x', 'POST', { reason: 'test' }),
            params({ id: occupancyId }),
          ),
        )
      ).status,
    ).toBe(200);
    expect(
      (await service.from('units').select('status').eq('id', g4!.id).single()).data!.status,
    ).toBe('vacant');

    as(b.token);
    const crossOrg = await must(
      occupancies.POST(
        json('http://localhost/api/v1/occupancies', 'POST', {
          unitIds: [g4!.id],
          tenantId: tenant!.id,
        }),
      ),
    );
    expect(crossOrg.status).toBe(404);
    expect(
      (
        await must(
          occupancyConfirm.POST(json('http://localhost/x', 'POST'), params({ id: acme!.id })),
        )
      ).status,
    ).toBe(404);
  });

  it('reverts only what the commit created and keeps the confirmed occupancy', async () => {
    as(a.token);
    const res = await must(
      importRevert.POST(json('http://localhost/x', 'POST'), params({ orgId: a.orgId, importId })),
    );
    expect(res.status).toBe(200);
    const { result } = await res.json();
    expect(result).toMatchObject({ occupancies_removed: 3, occupancies_kept: 1 });
    const { count } = await service
      .from('unit_occupancies')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', a.orgId)
      .in('status', ['pending_verification', 'occupied']);
    expect(count).toBe(1);
  });

  it('sets up billing for a verified occupancy without a signed lease (TD-99)', async () => {
    as(a.token);
    const { data: acme } = await service
      .from('unit_occupancies')
      .select('id')
      .eq('org_id', a.orgId)
      .eq('status', 'occupied')
      .single();
    const missingDate = await must(
      rentalAgreement.POST(json('http://localhost/x', 'POST', {}), params({ id: acme!.id })),
    );
    expect(missingDate.status).toBe(400); // no billing start is ever defaulted

    as(b.token);
    const crossOrg = await must(
      rentalAgreement.POST(
        json('http://localhost/x', 'POST', { billingStartsOn: '2026-11-01' }),
        params({ id: acme!.id }),
      ),
    );
    expect(crossOrg.status).toBe(404);

    as(a.token);
    const created = await must(
      rentalAgreement.POST(
        json('http://localhost/x', 'POST', { billingStartsOn: '2026-11-01' }),
        params({ id: acme!.id }),
      ),
    );
    expect(created.status).toBe(201);
    const { agreement } = await created.json();
    const { data: lease } = await service
      .from('leases')
      .select('agreement_basis, recurring_rent_invoicing, start_date, status, rent_amount')
      .eq('id', agreement.primaryLeaseId)
      .single();
    expect(lease).toMatchObject({
      agreement_basis: 'unsigned_agreement',
      recurring_rent_invoicing: false,
      start_date: '2026-11-01',
      status: 'active',
    });
    for (const table of ['rent_schedules', 'invoices']) {
      const { count } = await service
        .from(table)
        .select('id', { count: 'exact', head: true })
        .eq('lease_id', agreement.primaryLeaseId);
      expect(count, table).toBe(0);
    }

    const thisMonth = new Date().toISOString().slice(0, 7);
    const switchedOn = await must(
      rentInvoicing.PATCH(
        json('http://localhost/x', 'PATCH', { from: `${thisMonth}-01` }),
        params({ id: agreement.primaryLeaseId }),
      ),
    );
    expect(switchedOn.status).toBe(200);
    const { data: schedules } = await service
      .from('rent_schedules')
      .select('amount, due_date')
      .eq('lease_id', agreement.primaryLeaseId)
      .order('due_date');
    expect(schedules!.length).toBeGreaterThan(0);
    expect(schedules![0]!.due_date).toBe(`${thisMonth}-01`);
    expect(Number(schedules![0]!.amount)).toBe(11500);
  });
});
