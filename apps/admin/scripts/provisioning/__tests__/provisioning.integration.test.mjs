// Integration test: drives the real CLI (child process) against a LOCAL Supabase stack with a
// fictional plan: dry-run -> apply -> property appears -> apply -> apply (unchanged) -> activation
// links -> the app's own activation RPC consumes them. Verifies rows directly.
//
// Runs against the standard local stack like the other integration tests (http://127.0.0.1:54321
// with the Supabase CLI's public local demo keys, which are not secrets), and skips when no local
// stack is reachable. Override with:
//   PROVISIONING_TEST_SUPABASE_URL          e.g. http://127.0.0.1:55321 (must be local)
//   PROVISIONING_TEST_SERVICE_ROLE_KEY      the local stack's service-role key
// Optional:
//   PROVISIONING_TEST_ANON_KEY              local anon key for the activation client
//   PROVISIONING_TEST_MAILPIT_URL           e.g. http://127.0.0.1:55324 -> asserts no mail arrived

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it } from 'vitest';
import { isLocalSupabaseUrl } from '../lib/guards.mjs';
import { sha256Hex } from '../lib/plan.mjs';
import { deriveOrganisationId } from '../lib/engine.mjs';

// The Supabase CLI's fixed local-development keys (`supabase status`), the same ones the other
// integration tests use; they only work against a local stack.
const LOCAL_DEMO_SERVICE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';
const LOCAL_DEMO_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
const URL_ = process.env.PROVISIONING_TEST_SUPABASE_URL ?? 'http://127.0.0.1:54321';
const KEY = process.env.PROVISIONING_TEST_SERVICE_ROLE_KEY ?? LOCAL_DEMO_SERVICE_KEY;
const ANON = process.env.PROVISIONING_TEST_ANON_KEY ?? LOCAL_DEMO_ANON_KEY;
// The local stack's mail catcher (Mailpit); the no-email check runs whenever it is reachable.
const MAILPIT_CANDIDATE = process.env.PROVISIONING_TEST_MAILPIT_URL ?? 'http://127.0.0.1:54324';
let MAILPIT = '';
try {
  if ((await fetch(`${MAILPIT_CANDIDATE}/api/v1/info`)).ok) MAILPIT = MAILPIT_CANDIDATE;
} catch {
  MAILPIT = '';
}
const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../provision-organisation.mjs');

let reachable = false;
if (URL_ && KEY && isLocalSupabaseUrl(URL_)) {
  try {
    reachable = (await fetch(`${URL_}/auth/v1/health`, { headers: { apikey: KEY } })).ok;
  } catch {
    reachable = false;
  }
}
const describeIfLocal = reachable ? describe : describe.skip;

function runCli(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      PROVISIONING_SUPABASE_URL: URL_,
      PROVISIONING_SERVICE_ROLE_KEY: KEY,
      ...extraEnv,
    },
  });
  return { code: result.status, out: `${result.stdout}\n${result.stderr}` };
}

describeIfLocal('provision-organisation CLI against the local stack (fictional data)', () => {
  // Client, temp dir and plan file are created in beforeAll: a skipped suite's body still runs
  // at collection time and must not touch anything.
  let admin;
  let dir;
  let planPath;
  let sha;
  const suffix = randomUUID().slice(0, 8);
  const email = (who) => `prov-it-${suffix}-${who}@example.invalid`;
  const legalName = `Fictional Provisioning Test ${suffix}`;
  const propertyLabel = `Example Court ${suffix}`;
  const plan = {
    schemaVersion: 1,
    provisioningKey: `prov-it-${suffix}`,
    organisation: { legalName, tradingName: null, orgType: 'owner_managed', existingOrgId: null },
    people: [
      {
        key: 'holder',
        fullName: 'Holder Example',
        email: email('holder'),
        mailboxOwnershipConfirmed: true,
      },
      {
        key: 'mgr',
        fullName: 'Manager Example',
        email: email('mgr'),
        mailboxOwnershipConfirmed: true,
      },
      {
        key: 'agent',
        fullName: 'Agent Example',
        email: email('agent'),
        mailboxOwnershipConfirmed: true,
      },
      {
        key: 'known',
        fullName: 'Known Example',
        email: email('known'),
        mailboxOwnershipConfirmed: true,
      },
      {
        key: 'later',
        fullName: 'Later Example',
        email: 'PENDING',
        mailboxOwnershipConfirmed: 'PENDING',
      },
    ],
    accountHolder: { personKey: 'holder' },
    members: [
      { personKey: 'mgr', role: 'manager', propertyAccess: { mode: 'all' } },
      {
        personKey: 'agent',
        role: 'agent',
        propertyAccess: {
          mode: 'selected',
          properties: [{ label: propertyLabel, propertyRole: 'property_manager' }],
        },
      },
      { personKey: 'known', role: 'viewer', propertyAccess: { mode: 'all' } },
      { personKey: 'later', role: 'PENDING', propertyAccess: 'PENDING' },
    ],
    utilities: { enabled: true },
    // Approved (fictional reference). The tool still creates the organisation gated; staff are
    // provisioned only after a platform administrator records the arrangement (TD-112, migration 244).
    subscription: { approved: true, approvalReference: 'FICTIONAL-APPROVAL-1' },
    activation: { appUrl: 'http://localhost:3000' },
  };
  const ids = {};
  beforeAll(() => {
    admin = createClient(URL_, KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    dir = mkdtempSync(join(tmpdir(), 'prov-it-'));
    planPath = join(dir, 'fictional.plan.json');
    writeFileSync(planPath, JSON.stringify(plan, null, 2));
    sha = sha256Hex(readFileSync(planPath));
  });

  async function rows(table, filter) {
    let query = admin.from(table).select('*');
    for (const [col, val] of Object.entries(filter)) query = query.eq(col, val);
    const { data, error } = await query;
    if (error) throw new Error(`${table}: ${error.message}`);
    return data;
  }
  async function authUser(address) {
    for (let page = 1; page < 50; page += 1) {
      const { data } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
      const hit = data.users.find((u) => u.email === address);
      if (hit || data.users.length < 1000) return hit ?? null;
    }
    return null;
  }

  it('refuses a non-local target', () => {
    const { code, out } = runCli(['--plan', planPath], {
      PROVISIONING_SUPABASE_URL: 'https://abcdefghijkl.supabase.co',
    });
    expect(code).toBe(1);
    expect(out).toMatch(/REFUSED: refusing non-local target/);
  });

  it('dry-run reports and changes nothing', async () => {
    // An established account (confirmed, has a password) exists before provisioning.
    const { data, error } = await admin.auth.admin.createUser({
      email: email('known'),
      password: `Pw-${randomUUID()}`,
      email_confirm: true,
    });
    expect(error).toBeNull();
    ids.known = data.user.id;

    const { code, out } = runCli(['--plan', planPath]);
    expect(code).toBe(3); // blocked + deferred steps exist
    expect(out).toContain('[WOULD CREATE] Organisation');
    expect(out).toContain('[BLOCKED] Staff member "later"');
    expect(out).not.toContain('@example.invalid');
    expect(await rows('organizations', { legal_name: legalName })).toHaveLength(0);
    expect(await authUser(email('holder'))).toBeNull();
  }, 60_000);

  it('apply creates a gated org; the recorded approval unlocks staff; nothing is charged', async () => {
    const applyArgs = [
      '--plan',
      planPath,
      '--apply',
      '--confirm',
      sha,
      '--audit-log',
      join(dir, 'audit.jsonl'),
    ];
    const gated = runCli(applyArgs);
    expect(gated.code, gated.out).toBe(3);
    const [gatedOrg] = await rows('organizations', { legal_name: legalName });
    ids.org = gatedOrg.id;
    expect(gatedOrg.id).toBe(deriveOrganisationId(plan.provisioningKey));
    expect(gatedOrg).toMatchObject({
      status: 'trial',
      utilities_enabled: true,
      commercial_setup_required: true,
      commercial_setup_completed_at: null,
      trial_ends_at: null,
      org_type: 'owner_managed',
    });
    expect(gated.out).toMatch(/org_not_commercially_active/);
    expect(await rows('organization_staff_provisions', { org_id: gatedOrg.id })).toHaveLength(0);
    expect(await rows('organization_members', { org_id: gatedOrg.id })).toHaveLength(1);

    // A platform administrator records the approved arrangement (the real database function).
    const { data: adminUser, error: adminUserError } = await admin.auth.admin.createUser({
      email: email('platform-admin'),
      email_confirm: true,
    });
    expect(adminUserError).toBeNull();
    const { error: adminRowError } = await admin.from('platform_admin_users').insert({
      auth_user_id: adminUser.user.id,
      role: 'super_admin',
      display_name: 'Fictional Platform Admin',
      is_active: true,
    });
    expect(adminRowError).toBeNull();
    const [planRow] = await rows('plans', { code: 'professional_monthly' });
    const endsOn = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(
      new Date(Date.now() + 30 * 86_400_000),
    );
    const { error: approveError } = await admin.rpc('approve_offline_commercial_arrangement', {
      p_org_id: gatedOrg.id,
      p_kind: 'offline_billing',
      p_plan_id: planRow.id,
      p_ends_on: endsOn,
      p_approval_reference: 'FICTIONAL-APPROVAL-1',
      p_notes: null,
      p_actor_user_id: adminUser.user.id,
    });
    expect(approveError).toBeNull();
    // The fictional platform administrator is not needed again; leave no active super_admin behind.
    await admin.from('platform_admin_users').delete().eq('auth_user_id', adminUser.user.id);

    const { code, out } = runCli(applyArgs);
    expect(code, out).toBe(3);
    const [org] = await rows('organizations', { legal_name: legalName });
    expect(org).toMatchObject({ status: 'active', commercial_setup_required: true });
    expect(org.commercial_setup_completed_at).not.toBeNull();

    const holder = await authUser(email('holder'));
    ids.holder = holder.id;
    expect(holder.email_confirmed_at ?? null).toBeNull();
    const members = await rows('organization_members', { org_id: org.id });
    expect(members).toHaveLength(2);
    expect(members).toContainEqual(
      expect.objectContaining({ user_id: holder.id, role: 'principal', status: 'active' }),
    );
    expect(members).toContainEqual(
      expect.objectContaining({
        user_id: ids.known,
        role: 'viewer',
        status: 'active',
        property_access_mode: 'all',
        invited_by: holder.id,
      }),
    );

    const provisions = await rows('organization_staff_provisions', { org_id: org.id });
    const mgrProvision = provisions.find((p) => p.email === email('mgr'));
    expect(mgrProvision).toMatchObject({
      role: 'manager',
      property_access_mode: 'all',
      status: 'pending',
      invited_by: holder.id,
      token_hash: null,
    });
    expect(provisions.find((p) => p.email === email('known'))).toMatchObject({
      status: 'activated',
      auth_user_id: ids.known,
    });
    expect(provisions.find((p) => p.email === email('agent'))).toBeUndefined(); // deferred: property missing
    expect(await authUser(email('agent'))).toBeNull();

    expect(await rows('chart_of_accounts', { org_id: org.id })).toHaveLength(13);
    // The approval's subscription row carries the plan limits; there is no payment and no renewal date.
    expect(await rows('organization_subscriptions', { org_id: org.id })).toEqual([
      expect.objectContaining({ plan_id: planRow.id, status: 'active', next_payment_date: null }),
    ]);
    expect(await rows('subscription_payments', { org_id: org.id })).toHaveLength(0);
    const marker = await rows('audit_events', {
      org_id: org.id,
      action: 'provisioning.organization_created',
    });
    expect(marker).toHaveLength(1);
    expect(marker[0]).toMatchObject({ actor_type: 'system', actor_user_id: null });
    expect(marker[0].after).toMatchObject({
      commercialSetupRequired: true,
      approvalReference: 'FICTIONAL-APPROVAL-1',
    });
  }, 60_000);

  it('after the property exists, apply provisions selected access; a further apply is unchanged', async () => {
    const { data: property, error } = await admin
      .from('properties')
      .insert({
        org_id: ids.org,
        nickname: propertyLabel,
        address_line1: '1 Example Street',
        city: 'Example City',
        country: 'ZA',
      })
      .select('id')
      .single();
    expect(error).toBeNull();
    ids.property = property.id;

    const second = runCli([
      '--plan',
      planPath,
      '--apply',
      '--confirm',
      sha,
      '--audit-log',
      join(dir, 'audit.jsonl'),
    ]);
    expect(second.code, second.out).toBe(3);
    expect(second.out).toContain('[CREATED] Staff member "agent"');
    const agentProvision = (await rows('organization_staff_provisions', { org_id: ids.org })).find(
      (p) => p.email === email('agent'),
    );
    expect(agentProvision).toMatchObject({
      role: 'agent',
      property_access_mode: 'selected',
      status: 'pending',
    });
    expect(
      await rows('organization_staff_provision_properties', { provision_id: agentProvision.id }),
    ).toEqual([
      expect.objectContaining({ property_id: property.id, property_role: 'property_manager' }),
    ]);

    const counts = async () => ({
      members: (await rows('organization_members', { org_id: ids.org })).length,
      provisions: (await rows('organization_staff_provisions', { org_id: ids.org })).length,
      audit: (await rows('audit_events', { org_id: ids.org })).length,
      coa: (await rows('chart_of_accounts', { org_id: ids.org })).length,
      orgs: (await rows('organizations', { legal_name: legalName })).length,
    });
    const before = await counts();
    const third = runCli([
      '--plan',
      planPath,
      '--apply',
      '--confirm',
      sha,
      '--audit-log',
      join(dir, 'audit.jsonl'),
    ]);
    expect(third.code, third.out).toBe(3); // only the PENDING member remains blocked
    expect(third.out).not.toMatch(/\[(CREATED|UPDATED|CONFLICT|DEFERRED|ERROR)\]/);
    expect(third.out.match(/\[unchanged\]/g)).toHaveLength(5);
    expect(await counts()).toEqual(before);
  }, 90_000);

  it('issues links to a file only, and the app RPC activates them', async () => {
    const linksPath = join(dir, 'links.json');
    const { code, out } = runCli([
      '--plan',
      planPath,
      '--issue-activation-links',
      '--confirm',
      sha,
      '--links-out',
      linksPath,
      '--audit-log',
      join(dir, 'audit.jsonl'),
    ]);
    expect(code, out).toBe(3); // the PENDING member is still reported as blocked
    expect(out).toContain('Activation links issued: 3');
    expect(out).not.toMatch(/token_hash=/);
    const links = JSON.parse(readFileSync(linksPath, 'utf8')).links;
    expect(links.map((l) => l.personKey).sort()).toEqual(['agent', 'holder', 'mgr']);
    expect(readFileSync(join(dir, 'audit.jsonl'), 'utf8')).not.toMatch(
      /token_hash=|@example\.invalid/,
    );

    const provisions = await rows('organization_staff_provisions', { org_id: ids.org });
    for (const who of ['mgr', 'agent']) {
      expect(provisions.find((p) => p.email === email(who))).toMatchObject({
        status: 'awaiting_activation',
        token_hash: expect.any(String),
      });
    }

    // Simulate exactly what /staff/activate does: verifyOtp(invite) -> set password -> RPC.
    async function activate(personKey) {
      const link = links.find((l) => l.personKey === personKey);
      const tokenHash = new URL(link.url).searchParams.get('token_hash');
      const user = createClient(URL_, ANON, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const verified = await user.auth.verifyOtp({ token_hash: tokenHash, type: 'invite' });
      expect(verified.error).toBeNull();
      expect((await user.auth.updateUser({ password: `Pw-${randomUUID()}` })).error).toBeNull();
      return { user, userId: verified.data.user.id };
    }
    const mgr = await activate('mgr');
    expect((await mgr.user.rpc('activate_staff_provision')).error).toBeNull();
    const agent = await activate('agent');
    expect((await agent.user.rpc('activate_staff_provision')).error).toBeNull();
    const holder = await activate('holder');
    expect(holder.userId).toBe(ids.holder);

    const members = await rows('organization_members', { org_id: ids.org });
    expect(members).toContainEqual(
      expect.objectContaining({
        user_id: mgr.userId,
        role: 'manager',
        status: 'active',
        property_access_mode: 'all',
      }),
    );
    expect(members).toContainEqual(
      expect.objectContaining({
        user_id: agent.userId,
        role: 'agent',
        status: 'active',
        property_access_mode: 'selected',
      }),
    );
    const access = await rows('property_access', { property_id: ids.property });
    expect(access).toContainEqual(
      expect.objectContaining({ user_id: mgr.userId, property_role: 'administrator' }),
    );
    expect(access).toContainEqual(
      expect.objectContaining({ user_id: agent.userId, property_role: 'property_manager' }),
    );
    expect(access).toContainEqual(
      expect.objectContaining({ user_id: ids.holder, property_role: 'administrator' }),
    );
    expect(access).toContainEqual(
      expect.objectContaining({ user_id: ids.known, property_role: 'administrator' }),
    );
    expect(access).toHaveLength(4);

    // After activation the plan is fully in place: a final apply is still unchanged.
    const again = runCli([
      '--plan',
      planPath,
      '--apply',
      '--confirm',
      sha,
      '--audit-log',
      join(dir, 'audit.jsonl'),
    ]);
    expect(again.out).not.toMatch(/\[(CREATED|UPDATED|CONFLICT|DEFERRED|ERROR)\]/);
    // Only the platform administrator's approval wrote a subscription row; the tool never adds one or a payment.
    expect(await rows('organization_subscriptions', { org_id: ids.org })).toHaveLength(1);
    expect(await rows('subscription_payments', { org_id: ids.org })).toHaveLength(0);
  }, 90_000);

  it.runIf(Boolean(MAILPIT))('no email reached the local mail catcher', async () => {
    for (const who of ['holder', 'mgr', 'agent', 'known']) {
      const res = await fetch(
        `${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${email(who)}`)}`,
      );
      const body = await res.json();
      expect(body.messages_count, who).toBe(0);
    }
  });
});
