import { beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createHmac } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Municipal reconciliation (migration 223) end to end against a real local Supabase: routes ->
// RLS -> database functions -> deterministic engine -> stored findings -> decisions -> dispute
// lifecycle -> copilot answers. Email always goes through the mock provider (RESEND_* unset); no
// malware scanner is configured locally, so file uploads must be REFUSED (nothing stored).

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let mockAuthorizationHeader: string | null = null;
vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (n: string) => (n.toLowerCase() === 'authorization' ? mockAuthorizationHeader : null),
  }),
  cookies: async () => ({ get: () => undefined, set: () => undefined, getAll: () => [] }),
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';
delete process.env.RESEND_API_KEY;
delete process.env.RESEND_FROM_ADDRESS;
delete process.env.MUNICIPAL_INBOUND_WEBHOOK_SECRET;

const { GET: listAccounts, POST: createAccount } =
  await import('../../properties/[id]/municipal-accounts/route');
const { GET: accountDetail } = await import('../[accountId]/route');
const { POST: addStatement } = await import('../[accountId]/statements/route');
const { POST: addPayment } = await import('../[accountId]/payments/route');
const { POST: reconcile } = await import('../[accountId]/reconcile/route');
const { POST: createDispute } = await import('../[accountId]/disputes/route');
const { POST: statementAction } = await import('../../municipal-statements/[statementId]/route');
const { POST: findingAction } = await import('../../municipal-findings/[findingId]/route');
const { GET: disputeGet, POST: disputeMove } =
  await import('../../municipal-disputes/[disputeId]/route');
const { POST: inbound } = await import('../../webhooks/municipal-statements/route');
const { answerMunicipalQuestion } = await import('@/lib/municipal/copilot');
const { answerManagerQuestion } = await import('@/lib/managerCopilot');
const { runMunicipalReconciliation } = await import('@/lib/municipal/reconcile');
const { MAX_INBOUND_ATTEMPTS } = await import('@/lib/municipal/inbound');

const SUPABASE_URL = 'http://127.0.0.1:54321';
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
let reachable = false;
try {
  reachable = (await fetch(`${SUPABASE_URL}/auth/v1/health`)).ok;
} catch {
  reachable = false;
}
const describeIfSupabase = reachable ? describe : describe.skip;
const service: SupabaseClient = createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function makeUser(email: string) {
  const { data, error } = await service.auth.admin.createUser({
    email,
    password: 'TestPassw0rd!23',
    email_confirm: true,
  });
  if (error) throw error;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'TestPassw0rd!23' }),
  });
  return { id: data.user!.id, token: (await res.json()).access_token as string, email };
}
const userClient = (token: string) =>
  createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
const as = (t: string) => (mockAuthorizationHeader = `Bearer ${t}`);
const req = (method: string, body?: unknown) =>
  new NextRequest('http://localhost/x', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const P = <K extends string>(key: K, id: string) => ({
  params: Promise.resolve({ [key]: id } as Record<K, string>),
});

const CSV_HEADER =
  'account_number,statement_date,period_start,period_end,opening_balance,closing_balance,line_type,service,description,amount,quantity,unit,rate,meter_number,reading_previous,reading_current,reading_type,line_date,reference';

describeIfSupabase('Municipal reconciliation (real local Supabase integration)', () => {
  const suffix = Date.now();
  let orgId: string;
  let propertyId: string;
  let leaseId: string;
  let accountId: string;
  let manager: Awaited<ReturnType<typeof makeUser>>;
  let viewer: Awaited<ReturnType<typeof makeUser>>;
  let outsider: Awaited<ReturnType<typeof makeUser>>;
  let s1: string;
  let s2: string;

  beforeAll(async () => {
    manager = await makeUser(`mr-manager-${suffix}@propertyvault.example`);
    viewer = await makeUser(`mr-viewer-${suffix}@propertyvault.example`);
    outsider = await makeUser(`mr-outsider-${suffix}@propertyvault.example`);
    const { data: orgs } = await service
      .from('organizations')
      .insert([
        { legal_name: `MR ${suffix}`, org_type: 'agency', utilities_enabled: true },
        { legal_name: `MR other ${suffix}`, org_type: 'agency', utilities_enabled: true },
      ])
      .select('id, legal_name');
    orgId = orgs!.find((o) => o.legal_name === `MR ${suffix}`)!.id;
    const otherOrg = orgs!.find((o) => o.legal_name !== `MR ${suffix}`)!.id;
    const joined_at = new Date().toISOString();
    await service.from('organization_members').insert([
      { org_id: orgId, user_id: manager.id, role: 'manager', status: 'active', joined_at },
      { org_id: orgId, user_id: viewer.id, role: 'viewer', status: 'active', joined_at },
      { org_id: otherOrg, user_id: outsider.id, role: 'manager', status: 'active', joined_at },
    ]);
    const { data: prop } = await service
      .from('properties')
      .insert({
        org_id: orgId,
        nickname: `MR House ${suffix}`,
        address_line1: '3 Meter Rd',
        city: 'Durban',
        province: 'KwaZulu-Natal',
        postal_code: '4001',
      })
      .select('id')
      .single();
    propertyId = prop!.id;
    const { data: unit } = await service
      .from('units')
      .insert({ org_id: orgId, property_id: propertyId, unit_label: 'MR1', status: 'occupied' })
      .select('id')
      .single();
    const { data: lease } = await service
      .from('leases')
      .insert({
        org_id: orgId,
        unit_id: unit!.id,
        start_date: '2026-01-01',
        rent_amount: 5000,
        deposit_amount: 0,
        status: 'active',
        source: 'manual',
      })
      .select('id')
      .single();
    leaseId = lease!.id;
  });

  it('adds an account and never returns the full account number', async () => {
    as(viewer.token);
    const denied = await createAccount(
      req('POST', {
        municipalityCode: 'ethekwini',
        municipalityName: 'eThekwini',
        accountNumber: '5001234567',
      }),
      P('id', propertyId),
    );
    expect(denied.status).toBe(403);
    as(manager.token);
    const res = await createAccount(
      req('POST', {
        municipalityCode: 'ethekwini',
        municipalityName: 'eThekwini',
        accountNumber: '5001234567',
        accountHolder: 'J Smith',
      }),
      P('id', propertyId),
    );
    expect(res.status).toBe(201);
    accountId = (await res.json()).id;
    const list = await (await listAccounts(req('GET'), P('id', propertyId))).json();
    expect(list.accounts[0].accountNumberMasked).toBe('•••• 4567');
    expect(JSON.stringify(list)).not.toContain('5001234567');
  });

  it('a manual statement is confirmed and the engine reports a CONFIRMED credit', async () => {
    as(manager.token);
    const res = await addStatement(
      req('POST', {
        format: 'manual',
        statementDate: '2026-09-28',
        periodStart: '2026-08-25',
        periodEnd: '2026-09-25',
        openingBalance: '850.00',
        closingBalance: '-1150.00',
        lines: [
          {
            lineType: 'charge',
            service: 'water',
            description: 'Water consumption',
            amount: '600.00',
            quantity: 20,
            unit: 'kL',
            rate: 30,
          },
          {
            lineType: 'fixed_charge',
            service: 'refuse',
            description: 'Refuse removal',
            amount: '250.00',
          },
          {
            lineType: 'payment',
            service: 'other',
            description: 'Payment received',
            amount: '-2850.00',
            lineDate: '2026-09-05',
          },
        ],
      }),
      P('accountId', accountId),
    );
    expect(res.status).toBe(201);
    s1 = (await res.json()).statementId;
    expect(
      (
        await addPayment(
          req('POST', { paidOn: '2026-09-05', amount: '2850.00', reference: 'EFT-1' }),
          P('accountId', accountId),
        )
      ).status,
    ).toBe(201);
    as(viewer.token);
    expect(
      (await statementAction(req('POST', { action: 'confirm' }), P('statementId', s1))).status,
    ).toBe(403);
    as(manager.token);
    const confirmed = await (
      await statementAction(req('POST', { action: 'confirm' }), P('statementId', s1))
    ).json();
    expect(confirmed.reconciliation.findingsNew).toBe(1);
    const detail = await (await accountDetail(req('GET'), P('accountId', accountId))).json();
    expect(detail.findings).toHaveLength(1);
    expect(detail.findings[0]).toMatchObject({
      finding_type: 'confirmed_credit',
      classification: 'confirmed_credit',
      certainty: 'confirmed',
      amount: 1150,
    });
  });

  it('CSV import is idempotent; the next statement loses the credit and the engine catches it', async () => {
    const csv = [
      CSV_HEADER,
      '5001234567,2026-10-28,2026-09-25,2026-10-25,0.00,850.00,charge,water,Water consumption,600.00,20,kL,30,,,,actual,,',
      '5001234567,2026-10-28,2026-09-25,2026-10-25,0.00,850.00,fixed_charge,refuse,Refuse removal,250.00,,,,,,,,,',
    ].join('\n');
    as(manager.token);
    const first = await (
      await addStatement(req('POST', { format: 'csv', csv }), P('accountId', accountId))
    ).json();
    expect(first.created).toHaveLength(1);
    s2 = first.created[0];
    const again = await (
      await addStatement(req('POST', { format: 'csv', csv }), P('accountId', accountId))
    ).json();
    expect(again.created).toHaveLength(0);
    expect(again.duplicates).toEqual([s2]);
    await statementAction(req('POST', { action: 'confirm' }), P('statementId', s2));
    const detail = await (await accountDetail(req('GET'), P('accountId', accountId))).json();
    const byType = Object.fromEntries(
      detail.findings.map((f: { finding_type: string }) => [f.finding_type, f]),
    );
    expect(byType.credit_not_carried_forward).toMatchObject({
      amount: 1150,
      classification: 'suspected_error',
      status: 'open',
    });
    // The latest statement is no longer in credit, so the confirmed-credit finding is cleared, not deleted.
    expect(byType.confirmed_credit.status).toBe('cleared');
    expect(detail.history.map((h: { inCredit: boolean }) => h.inCredit)).toEqual([true, false]);
  });

  it('flags a payment the municipality did not allocate, and re-runs are idempotent', async () => {
    as(manager.token);
    await addPayment(
      req('POST', { paidOn: '2026-10-08', amount: '500.00', reference: 'EFT-778' }),
      P('accountId', accountId),
    );
    const run1 = await (await reconcile(req('POST'), P('accountId', accountId))).json();
    expect(run1.findingsNew).toBe(1);
    const run2 = await (await reconcile(req('POST'), P('accountId', accountId))).json();
    expect(run2).toMatchObject({ findingsNew: 0, findingsCleared: 0, unchangedInput: true });
    const { count } = await service
      .from('municipal_findings')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId);
    expect(count).toBe(3);
  });

  it('decisions are enforced and kept across re-runs', async () => {
    const { data: carry } = await service
      .from('municipal_findings')
      .select('id')
      .eq('account_id', accountId)
      .eq('finding_type', 'credit_not_carried_forward')
      .single();
    as(manager.token);
    expect(
      (await findingAction(req('POST', { action: 'dismiss' }), P('findingId', carry!.id))).status,
    ).toBe(409); // note required
    expect(
      (await findingAction(req('POST', { action: 'investigate' }), P('findingId', carry!.id)))
        .status,
    ).toBe(200);
    await reconcile(req('POST'), P('accountId', accountId));
    const { data: after } = await service
      .from('municipal_findings')
      .select('status')
      .eq('id', carry!.id)
      .single();
    expect(after!.status).toBe('investigating');
    // A confirmed credit can be passed to a tenant only explicitly, and never twice.
    const { data: credit } = await service
      .from('municipal_findings')
      .select('id')
      .eq('account_id', accountId)
      .eq('finding_type', 'confirmed_credit')
      .single();
    const alloc = (amount: string) =>
      findingAction(
        req('POST', {
          action: 'allocate_tenant_credit',
          note: 'tenant paid the water',
          allocations: [{ leaseId, amount }],
        }),
        P('findingId', credit!.id),
      );
    const cleared = await alloc('100.00');
    expect(cleared.status).toBe(409); // the finding was cleared by the later statement
    const { count } = await service
      .from('utility_credits')
      .select('id', { count: 'exact', head: true })
      .eq('lease_id', leaseId);
    expect(count).toBe(0);
  });

  it('prepares a dispute draft, needs approval, and records an acknowledgement only with a reference', async () => {
    const { data: fs } = await service
      .from('municipal_findings')
      .select('id')
      .eq('account_id', accountId)
      .in('finding_type', ['credit_not_carried_forward', 'payment_missing']);
    as(manager.token);
    const created = await createDispute(
      req('POST', { findingIds: fs!.map((f) => f.id) }),
      P('accountId', accountId),
    );
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const d = await (await disputeGet(req('GET'), P('disputeId', id))).json();
    expect(d.dispute.status).toBe('draft');
    expect(d.dispute.body).toContain('5001234567'); // the letter needs the full number
    expect(d.dispute.body).toContain('R1 150.00');
    expect(d.dispute.body).toContain('EFT-778');
    as(viewer.token);
    expect((await disputeGet(req('GET'), P('disputeId', id))).status).toBe(404); // letters are writer-only
    as(manager.token);
    expect(
      (await disputeMove(req('POST', { to: 'submitted', channel: 'manual' }), P('disputeId', id)))
        .status,
    ).toBe(409); // not approved
    expect((await disputeMove(req('POST', { to: 'approved' }), P('disputeId', id))).status).toBe(
      200,
    );
    expect(
      (await disputeMove(req('POST', { to: 'submitted', channel: 'email' }), P('disputeId', id)))
        .status,
    ).toBe(409); // no authorised recipient
    expect(
      (await disputeMove(req('POST', { to: 'submitted', channel: 'manual' }), P('disputeId', id)))
        .status,
    ).toBe(200);
    expect(
      (await disputeMove(req('POST', { to: 'acknowledged' }), P('disputeId', id))).status,
    ).toBe(409);
    expect(
      (
        await disputeMove(
          req('POST', { to: 'acknowledged', reference: 'ETH-2026-991' }),
          P('disputeId', id),
        )
      ).status,
    ).toBe(200);
    const { data: linked } = await service
      .from('municipal_findings')
      .select('status')
      .in(
        'id',
        fs!.map((f) => f.id),
      );
    expect(linked!.every((f) => f.status === 'disputed')).toBe(true);
  });

  it('isolates accounts from other organisations', async () => {
    as(outsider.token);
    expect((await accountDetail(req('GET'), P('accountId', accountId))).status).toBe(404);
    expect(
      (
        await addPayment(
          req('POST', { paidOn: '2026-10-09', amount: '1.00' }),
          P('accountId', accountId),
        )
      ).status,
    ).toBe(404);
  });

  it('copilot answers from stored records only, and only within the user’s access', async () => {
    const mine = await answerMunicipalQuestion(userClient(manager.token), {
      orgId,
      userId: manager.id,
      intent: 'municipal_unallocated',
      text: 'Were there any payments that the municipality did not allocate?',
    });
    expect(mine.replyText).toContain('R500.00');
    const carried = await answerMunicipalQuestion(userClient(manager.token), {
      orgId,
      userId: manager.id,
      intent: 'municipal_carried_forward',
      text: 'credit carried forward',
    });
    expect(carried.replyText).toMatch(/no credit \(closing balance R850.00\)/);
    // Pilot rehearsal 2026-11-23: the answer must also report a credit that was NOT carried forward
    // (an open, investigating or disputed finding), not only the latest balance.
    const { data: lostCredit } = await service
      .from('municipal_findings')
      .select('id')
      .eq('account_id', accountId)
      .eq('finding_type', 'credit_not_carried_forward')
      .in('status', ['open', 'investigating', 'disputed']);
    expect(lostCredit!.length).toBeGreaterThan(0);
    expect(carried.replyText).toMatch(/Credit that was NOT carried forward/);
    expect(carried.replyText).toMatch(/R1 150\.00/);
    const credit = await answerMunicipalQuestion(userClient(manager.token), {
      orgId,
      userId: manager.id,
      intent: 'municipal_credit',
      text: 'any municipal credit?',
    });
    expect(credit.replyText).toContain('No confirmed municipal credit');
    // Manager copilot (rules mode, no model): "what needs attention" and "what is waiting for
    // approval" include municipal work, keeping confirmed and unconfirmed money apart. An open
    // estimate of our own, so the check does not depend on what earlier tests decided.
    await service.from('municipal_findings').insert({
      org_id: orgId,
      property_id: propertyId,
      account_id: accountId,
      finding_type: 'excess_consumption',
      classification: 'estimated_overcharge',
      certainty: 'possible',
      amount: 360,
      title: 'Billed water exceeds verified readings',
      explanation: 'Estimate.',
      recommended_action: 'Check.',
      dedupe_key: `meter:copilot-${suffix}:water`,
    });
    const attention = await answerManagerQuestion(
      userClient(manager.token),
      service,
      {
        orgId,
        userId: manager.id,
        text: 'what needs attention?',
        requestRef: 'itest-attention',
      },
      {},
    );
    expect(attention.replyText).toMatch(/Municipal accounts:/);
    expect(attention.replyText).toContain(
      'Estimated municipal overcharges: R360.00 (our estimate, not credit)',
    );
    expect(attention.replyText).not.toMatch(/Confirmed municipal credit: R360/);
    const outsiderAttention = await answerManagerQuestion(
      userClient(outsider.token),
      service,
      {
        orgId,
        userId: outsider.id,
        text: 'what needs attention?',
        requestRef: 'itest-attention-outsider',
      },
      {},
    );
    expect(outsiderAttention.replyText).not.toMatch(/Municipal accounts:/);
    const theirs = await answerMunicipalQuestion(userClient(outsider.token), {
      orgId,
      userId: outsider.id,
      intent: 'municipal_unallocated',
      text: 'unallocated payments',
    });
    expect(theirs.replyText).toMatch(/No municipal accounts/);
  });

  it('refuses uploads without a malware scanner (503: temporary) and stores nothing', async () => {
    as(manager.token);
    const form = new FormData();
    form.append(
      'file',
      new File([new Uint8Array([37, 80, 68, 70, 45])], 'statement.pdf', {
        type: 'application/pdf',
      }),
    );
    const res = await addStatement(
      new NextRequest('http://localhost/x', { method: 'POST', body: form }),
      P('accountId', accountId),
    );
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('scan_unavailable');
    const { count } = await service
      .from('municipal_statements')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId);
    expect(count).toBe(2);
    // A file whose contents do not match its declared type is refused before scanning or storage.
    const fake = new FormData();
    fake.append(
      'file',
      new File([new TextEncoder().encode('<html><script>alert(1)</script>')], 'statement.pdf', {
        type: 'application/pdf',
      }),
    );
    const res2 = await addStatement(
      new NextRequest('http://localhost/x', { method: 'POST', body: fake }),
      P('accountId', accountId),
    );
    expect(res2.status).toBe(415);
    expect((await res2.json()).error.code).toBe('content_mismatch');
  });

  it('the inbound mail route fails closed, checks the signature and is idempotent', async () => {
    const body = JSON.stringify({
      messageId: `m-${suffix}`,
      from: 'billing@example.gov.za',
      to: 'statements+00000000000000000000000000000000@in.example',
      attachments: [],
    });
    const call = (sig: string | null) =>
      inbound(
        new NextRequest('http://localhost/x', {
          method: 'POST',
          body,
          headers: sig ? { 'x-proplyst-signature': sig } : {},
        }),
      );
    expect((await call(null)).status).toBe(503); // not configured
    process.env.MUNICIPAL_INBOUND_WEBHOOK_SECRET = 'test-secret';
    expect((await call('sha256=00')).status).toBe(401);
    const good = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
    expect((await call(good)).status).toBe(404); // unknown account token
    const { data: tok } = await service
      .from('municipal_accounts')
      .select('inbound_token')
      .eq('id', accountId)
      .single();
    const body2 = body.replace('00000000000000000000000000000000', tok!.inbound_token);
    const sig2 = `sha256=${createHmac('sha256', 'test-secret').update(body2).digest('hex')}`;
    const post2 = () =>
      inbound(
        new NextRequest('http://localhost/x', {
          method: 'POST',
          body: body2,
          headers: { 'x-proplyst-signature': sig2 },
        }),
      );
    expect(await (await post2()).json()).toMatchObject({ status: 'no_attachment' });
    expect(await (await post2()).json()).toMatchObject({ duplicate: true });
    delete process.env.MUNICIPAL_INBOUND_WEBHOOK_SECRET;
  });

  // ---- 224: sender verification, retries, run lock, tenant credit rule, scheduled re-runs ----
  const signed = (payload: unknown) => {
    const raw = JSON.stringify(payload);
    return new NextRequest('http://localhost/x', {
      method: 'POST',
      body: raw,
      headers: {
        'x-proplyst-signature': `sha256=${createHmac('sha256', 'test-secret').update(raw).digest('hex')}`,
      },
    });
  };

  it('inbound mail: refuses unlisted or unauthenticated senders, retries temporary failures without duplicates', async () => {
    process.env.MUNICIPAL_INBOUND_WEBHOOK_SECRET = 'test-secret';
    const { data: tok } = await service
      .from('municipal_accounts')
      .select('inbound_token')
      .eq('id', accountId)
      .single();
    const to = `statements+${tok!.inbound_token}@in.example`;
    const pdf = Buffer.from('%PDF-1.4\n% test statement\n').toString('base64');
    const attachment = [{ filename: 's.pdf', contentType: 'application/pdf', contentBase64: pdf }];
    await service
      .from('municipal_accounts')
      .update({ statement_sender_domains: ['durban.gov.za'] })
      .eq('id', accountId);

    const notListed = await inbound(
      signed({ messageId: `nl-${suffix}`, from: 'x@gmail.com', to, attachments: attachment }),
    );
    expect(await notListed.json()).toMatchObject({ status: 'rejected' });
    const spoofed = await inbound(
      signed({
        messageId: `sp-${suffix}`,
        from: 'revline@durban.gov.za',
        to,
        authentication: { dmarc: 'fail' },
        attachments: attachment,
      }),
    );
    expect(await spoofed.json()).toMatchObject({ status: 'rejected' });

    // Listed + authenticated, but the scanner is unavailable locally: 'failed' + 503 so the relay retries.
    const msg = {
      messageId: `tr-${suffix}`,
      from: '"Revenue" <revline@durban.gov.za>',
      to,
      authentication: { dkim: 'pass' },
      attachments: attachment,
    };
    const first = await inbound(signed(msg));
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ status: 'failed', retry: true });
    const second = await inbound(signed(msg));
    expect(second.status).toBe(503);
    const { data: row } = await service
      .from('municipal_inbound_messages')
      .select('status, attempts, sender_domain, sender_verified, detail')
      .eq('provider_message_id', `tr-${suffix}`)
      .single();
    expect(row).toMatchObject({
      status: 'failed',
      attempts: 2,
      sender_domain: 'durban.gov.za',
      sender_verified: true,
    });
    expect(row!.detail).toMatch(/scan_unavailable/);
    // After the attempt limit the relay is told to stop (200); the daily job reports it.
    await service
      .from('municipal_inbound_messages')
      .update({ attempts: MAX_INBOUND_ATTEMPTS - 1 })
      .eq('provider_message_id', `tr-${suffix}`);
    const last = await inbound(signed(msg));
    expect(last.status).toBe(200);
    expect(await last.json()).toMatchObject({ status: 'failed', retry: false });
    const { count } = await service
      .from('municipal_statements')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId);
    expect(count).toBe(2); // nothing was stored by any attempt
    await service
      .from('municipal_accounts')
      .update({ statement_sender_domains: [] })
      .eq('id', accountId);
    delete process.env.MUNICIPAL_INBOUND_WEBHOOK_SECRET;
  });

  it('one reconciliation per account at a time; unchanged input is skipped by the scheduled run', async () => {
    as(manager.token);
    const { data: lock } = await service
      .from('municipal_reconciliation_runs')
      .insert({
        org_id: orgId,
        property_id: propertyId,
        account_id: accountId,
        engine_version: 'test-lock',
        input_sha256: 'f'.repeat(64),
        status: 'running',
      })
      .select('id')
      .single();
    const busy = await reconcile(req('POST'), P('accountId', accountId));
    expect(busy.status).toBe(409);
    await service.from('municipal_reconciliation_runs').delete().eq('id', lock!.id);
    expect((await reconcile(req('POST'), P('accountId', accountId))).status).toBe(200);
    const { count: before } = await service
      .from('municipal_reconciliation_runs')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId);
    const skipped = await runMunicipalReconciliation(service, accountId, {
      actorUserId: null,
      skipIfUnchanged: true,
    });
    expect(skipped).toMatchObject({ skipped: true, runId: null });
    const { count: after } = await service
      .from('municipal_reconciliation_runs')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId);
    expect(after).toBe(before); // nothing written

    // 226: the successful run is recorded, so the scheduler does not list the account again until a
    // confirmed input changes; recording a payment makes it due.
    const { data: acc } = await service
      .from('municipal_accounts')
      .select('reconcile_last_success_at, reconcile_failures')
      .eq('id', accountId)
      .single();
    expect(acc!.reconcile_last_success_at).toBeTruthy();
    expect(acc!.reconcile_failures).toBe(0);
    const dueIds = async () =>
      ((await service.rpc('municipal_due_accounts', { p_limit: 500 })).data ?? []).map(
        (d: { account_id: string }) => d.account_id,
      );
    expect(await dueIds()).not.toContain(accountId);
    as(manager.token);
    const pay = await addPayment(
      req('POST', { paidOn: '2026-11-20', amount: '123.00', reference: 'SCHED-' + String(suffix) }),
      P('accountId', accountId),
    );
    expect(pay.status).toBe(201);
    expect(await dueIds()).toContain(accountId);
  });

  it('an estimate marked resolved cannot become tenant credit through the API', async () => {
    as(manager.token);
    const { data: estimate } = await service
      .from('municipal_findings')
      .insert({
        org_id: orgId,
        property_id: propertyId,
        account_id: accountId,
        finding_type: 'excess_consumption',
        classification: 'estimated_overcharge',
        certainty: 'likely',
        amount: 780,
        title: 'Billed water exceeds verified readings',
        explanation: 'Estimate.',
        recommended_action: 'Dispute.',
        dedupe_key: `meter:itest-${suffix}:water`,
        tenant_impact: { leases: [{ leaseId, chargedCents: '10000', suggestedCents: '78000' }] },
      })
      .select('id')
      .single();
    const resolved = await findingAction(
      req('POST', { action: 'resolve', note: 'Municipality explained it' }),
      P('findingId', estimate!.id),
    );
    expect(resolved.status).toBe(200);
    const detail = await (await accountDetail(req('GET'), P('accountId', accountId))).json();
    await service
      .from('municipal_accounts')
      .update({ responsibility: 'shared' })
      .eq('id', accountId);
    const res = await findingAction(
      req('POST', {
        action: 'allocate_tenant_credit',
        note: 'pass it on',
        allocations: [{ leaseId, amount: '10.00' }],
      }),
      P('findingId', estimate!.id),
    );
    expect(res.status).toBe(409);
    const { count } = await service
      .from('utility_credits')
      .select('id', { count: 'exact', head: true })
      .eq('source_finding_id', estimate!.id);
    expect(count).toBe(0);
    // The screen reports what is configured, without secrets.
    expect(detail.integration).toMatchObject({
      municipalApi: 'none',
      inboundEmail: 'not_configured',
    });
    expect(JSON.stringify(detail.integration)).not.toMatch(/[0-9a-f]{32}/);
  });
});
