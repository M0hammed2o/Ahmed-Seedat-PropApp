// Unit tests for the organisation provisioning tool: plan validation, PENDING blocking, the
// production-URL refusal, confirm-hash checking, output-path refusal and the no-email / no-billing
// guarantees. No database: the real store and engine run over an in-memory fake client.

import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { PENDING, PlanError, parsePlan, sha256Hex } from '../lib/plan.mjs';
import {
  GuardError,
  assertConfirmHash,
  assertOutsideRepository,
  assertServiceRoleKey,
  assertTargetAllowed,
  createGuardedClient,
  isLocalSupabaseUrl,
  maskEmail,
} from '../lib/guards.mjs';
import { createSupabaseStore } from '../lib/store.mjs';
import { deriveOrganisationId, issueActivationLinks, provision } from '../lib/engine.mjs';
import { main } from '../provision-organisation.mjs';
import { createFakeSupabase } from './fakeSupabase.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../../..');
const examplePath = resolve(here, '../examples/fictional.plan.json');
// Shaped like the Supabase CLI's local demo service key: a local target accepts only that.
const SERVICE_JWT = `x.${Buffer.from(JSON.stringify({ iss: 'supabase-demo', role: 'service_role' })).toString('base64url')}.y`;
const HOSTED_SERVICE_JWT = `x.${Buffer.from(JSON.stringify({ iss: 'supabase', ref: 'abcdefghijklmnopqrst', role: 'service_role' })).toString('base64url')}.y`;
const ANON_JWT = `x.${Buffer.from(JSON.stringify({ role: 'anon' })).toString('base64url')}.y`;
const LOCAL_ENV = {
  PROVISIONING_SUPABASE_URL: 'http://127.0.0.1:55321',
  PROVISIONING_SERVICE_ROLE_KEY: SERVICE_JWT,
};
const PROPERTY_A = '0b6f5a52-1d2e-4c3b-8a9f-0123456789ab';
const PROPERTY_B = '0b6f5a52-1d2e-4c3b-8a9f-0123456789ac';

function basePlan(overrides = {}) {
  return {
    schemaVersion: 1,
    provisioningKey: 'unit-test-org',
    organisation: { legalName: 'Unit Test Holdings', orgType: 'owner_managed' },
    people: [
      {
        key: 'holder',
        fullName: 'Holder Example',
        email: 'holder@example.invalid',
        mailboxOwnershipConfirmed: true,
      },
      {
        key: 'mgr',
        fullName: 'Manager Example',
        email: 'mgr@example.invalid',
        mailboxOwnershipConfirmed: true,
      },
      {
        key: 'agent',
        fullName: 'Agent Example',
        email: 'agent@example.invalid',
        mailboxOwnershipConfirmed: true,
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
          properties: [{ label: 'Example Court', propertyRole: 'read_only' }],
        },
      },
    ],
    utilities: { enabled: true },
    subscription: { approved: true, approvalReference: 'APPROVAL-EXAMPLE-1' },
    activation: { appUrl: 'http://localhost:3000' },
    ...overrides,
  };
}

const parse = (plan) => parsePlan(JSON.stringify(plan));
const statuses = (result) => result.steps.map((s) => s.status);
const stepById = (result, id) => result.steps.find((s) => s.id === id);

function harness(options = {}) {
  const fake = createFakeSupabase(options);
  const store = (allowInviteLinks = false, readOnly = false) =>
    createSupabaseStore(createGuardedClient(fake.raw, { allowInviteLinks, readOnly }));
  return { fake, store };
}

async function run(fake, store, plan, mode = 'apply') {
  const { plan: parsed, planSha256 } = parse(plan);
  return provision({ plan: parsed, planSha256, store: store(false, mode === 'dry-run'), mode });
}

// TD-112: the tool always creates a new organisation gated. What a platform administrator's approval in
// Platform Admin does (approve_offline_commercial_arrangement, migration 244) is simulated here: commercial
// setup completes.
function recordApprovedArrangement(fake) {
  for (const org of fake.tables.organizations) {
    org.commercial_setup_completed_at = '2026-12-08T00:00:00Z';
    org.status = 'active';
  }
}

// Creates the (gated) organisation, records the approval, and runs the plan again.
async function runApproved(fake, store, plan) {
  const first = await run(fake, store, plan);
  for (const step of first.steps.filter((s) => s.id.startsWith('member:'))) {
    expect(step.status, `${step.id} before approval`).toBe('blocked');
  }
  recordApprovedArrangement(fake);
  return run(fake, store, plan);
}

function expectNoEmailSent(fake) {
  for (const [name, spy] of Object.entries(fake.emailSpies)) {
    expect(spy, name).not.toHaveBeenCalled();
  }
  for (const call of fake.raw.auth.admin.createUser.mock.calls) {
    expect(call[0]).toEqual({ email: expect.any(String), email_confirm: false });
  }
  for (const call of fake.raw.auth.admin.generateLink.mock.calls) {
    expect(call[0].type).toBe('invite');
  }
}

// -----------------------------------------------------------------------------------------------
describe('plan validation', () => {
  it('accepts the fictional example plan and lists its PENDING paths', () => {
    const { plan, planSha256, pendingPaths } = parsePlan(readFileSync(examplePath));
    expect(plan.provisioningKey).toBe('fictional-harbour-holdings');
    expect(planSha256).toBe(sha256Hex(readFileSync(examplePath)));
    expect(pendingPaths).toEqual([
      'people[3].email',
      'people[3].mailboxOwnershipConfirmed',
      'members[2].role',
      'members[2].propertyAccess',
    ]);
    for (const person of plan.people) {
      if (person.email !== PENDING) expect(person.email).toMatch(/@example\.invalid$/);
    }
  });

  it('normalises email case and whitespace', () => {
    const plan = basePlan();
    plan.people[0].email = '  Holder@Example.INVALID ';
    expect(parse(plan).plan.people[0].email).toBe('holder@example.invalid');
  });

  const invalid = [
    ['unknown key (typo) anywhere', (p) => ({ ...p, utilites: { enabled: true } })],
    [
      'principal as a staff role',
      (p) => ({ ...p, members: [{ ...p.members[0], role: 'principal' }] }),
    ],
    [
      'lower-case "pending" is not PENDING',
      (p) => ({ ...p, people: [{ ...p.people[0], email: 'pending' }, ...p.people.slice(1)] }),
    ],
    [
      'mailbox confirmation false',
      (p) => ({
        ...p,
        people: [{ ...p.people[0], mailboxOwnershipConfirmed: false }, ...p.people.slice(1)],
      }),
    ],
    [
      'account holder also listed as staff',
      (p) => ({
        ...p,
        members: [
          ...p.members,
          { personKey: 'holder', role: 'viewer', propertyAccess: { mode: 'all' } },
        ],
      }),
    ],
    [
      'member that is not a person',
      (p) => ({
        ...p,
        members: [{ personKey: 'ghost', role: 'viewer', propertyAccess: { mode: 'all' } }],
      }),
    ],
    [
      'duplicate email',
      (p) => ({
        ...p,
        people: [
          ...p.people,
          {
            key: 'dup',
            fullName: 'D',
            email: 'holder@example.invalid',
            mailboxOwnershipConfirmed: true,
          },
        ],
      }),
    ],
    [
      'approved subscription without a reference',
      (p) => ({ ...p, subscription: { approved: true } }),
    ],
    [
      'plain http app URL on a real host',
      (p) => ({ ...p, activation: { appUrl: 'http://app.example.invalid' } }),
    ],
    [
      'selected access with no properties',
      (p) => ({
        ...p,
        members: [
          {
            personKey: 'mgr',
            role: 'manager',
            propertyAccess: { mode: 'selected', properties: [] },
          },
        ],
      }),
    ],
    [
      'property ref with both label and id',
      (p) => ({
        ...p,
        members: [
          {
            personKey: 'mgr',
            role: 'manager',
            propertyAccess: {
              mode: 'selected',
              properties: [{ label: 'A', propertyId: PROPERTY_A, propertyRole: 'read_only' }],
            },
          },
        ],
      }),
    ],
    ['wrong schema version', (p) => ({ ...p, schemaVersion: 2 })],
  ];
  it.each(invalid)('rejects: %s', (_name, mutate) => {
    expect(() => parse(mutate(basePlan()))).toThrow(PlanError);
  });

  it('rejects malformed JSON', () => {
    expect(() => parsePlan('{ not json')).toThrow(/not valid JSON/);
  });
});

// -----------------------------------------------------------------------------------------------
describe('production URL refusal', () => {
  it.each([
    ['http://127.0.0.1:55321', true],
    ['http://localhost:54321', true],
    ['http://[::1]:54321', true],
    ['https://abcdefghijkl.supabase.co', false],
    ['http://127.0.0.1.example.invalid', false],
    ['http://localhost.example.invalid', false],
    ['http://127.0.0.1@evil.example.invalid', false],
    ['http://user:pw@127.0.0.1:54321', false],
    ['ftp://127.0.0.1', false],
    ['not a url', false],
  ])('isLocalSupabaseUrl(%s) === %s', (url, expected) => {
    expect(isLocalSupabaseUrl(url)).toBe(expected);
  });

  const sha = sha256Hex('plan');
  it('refuses a non-local target without --production', () => {
    expect(() =>
      assertTargetAllowed({
        supabaseUrl: 'https://x.supabase.co',
        production: false,
        planSha256: sha,
      }),
    ).toThrow(GuardError);
  });
  it('refuses --production without the confirm variable, or with a different hash', () => {
    expect(() =>
      assertTargetAllowed({
        supabaseUrl: 'https://x.supabase.co',
        production: true,
        planSha256: sha,
      }),
    ).toThrow(/PROVISIONING_PRODUCTION_CONFIRM/);
    expect(() =>
      assertTargetAllowed({
        supabaseUrl: 'https://x.supabase.co',
        production: true,
        productionConfirm: sha256Hex('other'),
        planSha256: sha,
      }),
    ).toThrow(GuardError);
  });
  it('refuses --production over http and --production against a local stack', () => {
    expect(() =>
      assertTargetAllowed({
        supabaseUrl: 'http://x.example.invalid',
        production: true,
        productionConfirm: sha,
        planSha256: sha,
      }),
    ).toThrow(/https/);
    expect(() =>
      assertTargetAllowed({
        supabaseUrl: 'http://127.0.0.1:54321',
        production: true,
        productionConfirm: sha,
        planSha256: sha,
      }),
    ).toThrow(/local/);
  });
  it('allows production only with --production AND the matching plan hash', () => {
    expect(
      assertTargetAllowed({
        supabaseUrl: 'https://x.supabase.co',
        production: true,
        productionConfirm: sha.toUpperCase(),
        planSha256: sha,
      }),
    ).toEqual({ local: false, host: 'x.supabase.co' });
  });

  it('CLI refuses a production URL before creating any client', async () => {
    let created = 0;
    const errors = [];
    const code = await main({
      argv: ['--plan', examplePath],
      env: {
        PROVISIONING_SUPABASE_URL: 'https://abcdefghijkl.supabase.co',
        PROVISIONING_SERVICE_ROLE_KEY: SERVICE_JWT,
      },
      out: () => {},
      err: (t) => errors.push(t),
      createStore: () => {
        created += 1;
        return {};
      },
    });
    expect(code).toBe(1);
    expect(created).toBe(0);
    expect(errors.join('\n')).toMatch(/REFUSED: refusing non-local target/);
  });

  it('rejects anon or non-JWT keys', () => {
    expect(() => assertServiceRoleKey(ANON_JWT)).toThrow(/anon/);
    expect(() => assertServiceRoleKey('sb_publishable_abc')).toThrow(GuardError);
    expect(() => assertServiceRoleKey('nope')).toThrow(GuardError);
    expect(() => assertServiceRoleKey(SERVICE_JWT)).not.toThrow();
  });
});

// -----------------------------------------------------------------------------------------------
describe('confirm hash', () => {
  const sha = sha256Hex('plan bytes');
  it('requires --confirm, a 64-hex value, and an exact match', () => {
    expect(() => assertConfirmHash(undefined, sha)).toThrow(/--confirm/);
    expect(() => assertConfirmHash('abc', sha)).toThrow(/64-character/);
    expect(() => assertConfirmHash(sha256Hex('edited plan bytes'), sha)).toThrow(/does not match/);
    expect(() => assertConfirmHash(` ${sha.toUpperCase()} `, sha)).not.toThrow();
  });

  it('CLI --apply with a stale hash changes nothing', async () => {
    let created = 0;
    const errors = [];
    const code = await main({
      argv: ['--plan', examplePath, '--apply', '--confirm', sha256Hex('stale')],
      env: LOCAL_ENV,
      out: () => {},
      err: (t) => errors.push(t),
      createStore: () => {
        created += 1;
        return {};
      },
    });
    expect(code).toBe(1);
    expect(created).toBe(0);
    expect(errors.join('\n')).toMatch(/does not match/);
  });

  it('CLI keeps --apply and --issue-activation-links as separate steps', async () => {
    const exampleSha = sha256Hex(readFileSync(examplePath));
    const code = await main({
      argv: ['--plan', examplePath, '--apply', '--issue-activation-links', '--confirm', exampleSha],
      env: {},
      out: () => {},
      err: () => {},
    });
    expect(code).toBe(2);
  });
});

// -----------------------------------------------------------------------------------------------
describe('PENDING blocks the dependent step', () => {
  it('a PENDING account holder blocks everything and writes nothing', async () => {
    const plan = basePlan({ accountHolder: { personKey: PENDING, candidates: ['holder', 'mgr'] } });
    plan.members = [{ personKey: 'agent', role: 'viewer', propertyAccess: { mode: 'all' } }];
    const { fake, store } = harness();
    const result = await run(fake, store, plan);
    expect(stepById(result, 'organisation')).toMatchObject({
      status: 'blocked',
      pending: ['accountHolder.personKey'],
    });
    expect(stepById(result, 'member:agent').status).toBe('blocked');
    expect(stepById(result, 'utilities').status).toBe('blocked');
    for (const rows of Object.values(fake.tables)) expect(rows).toHaveLength(0);
    expect(fake.raw.auth.admin.createUser).not.toHaveBeenCalled();
  });

  it('a PENDING member is blocked while the rest of the plan proceeds', async () => {
    const plan = basePlan();
    plan.people[1].email = PENDING;
    plan.members[1].propertyAccess = PENDING;
    plan.utilities.enabled = PENDING;
    const { fake, store } = harness();
    const result = await run(fake, store, plan);
    expect(stepById(result, 'organisation').status).toBe('created');
    expect(stepById(result, 'member:mgr')).toMatchObject({
      status: 'blocked',
      pending: ['people[1].email'],
    });
    expect(stepById(result, 'member:agent')).toMatchObject({
      status: 'blocked',
      pending: ['members[1].propertyAccess'],
    });
    expect(stepById(result, 'utilities')).toMatchObject({
      status: 'blocked',
      pending: ['utilities.enabled'],
    });
    expect(fake.tables.organization_staff_provisions).toHaveLength(0);
    expect(fake.tables.organizations[0].utilities_enabled).toBe(false);
    expect(fake.authUsers.map((u) => u.email)).toEqual(['holder@example.invalid']);
  });

  it('a PENDING commercial decision blocks creating a new organisation', async () => {
    const { fake, store } = harness();
    const result = await run(fake, store, basePlan({ subscription: { approved: PENDING } }));
    expect(stepById(result, 'organisation')).toMatchObject({
      status: 'blocked',
      pending: ['subscription.approved'],
    });
    expect(stepById(result, 'subscription').status).toBe('blocked');
    for (const rows of Object.values(fake.tables)) expect(rows).toHaveLength(0);
    expect(fake.authUsers).toHaveLength(0);
  });

  it('an unconfirmed mailbox blocks that person', async () => {
    const plan = basePlan();
    plan.people[1].mailboxOwnershipConfirmed = PENDING;
    const { fake, store } = harness();
    const result = await run(fake, store, plan, 'dry-run');
    expect(stepById(result, 'member:mgr')).toMatchObject({
      status: 'blocked',
      pending: ['people[1].mailboxOwnershipConfirmed'],
    });
  });
});

// -----------------------------------------------------------------------------------------------
describe('engine: semantics and idempotency (fake database)', () => {
  it('dry-run reads only, through a read-only client', async () => {
    const { fake, store } = harness();
    const result = await run(fake, store, basePlan(), 'dry-run');
    // A new organisation is gated until the approval is recorded, so its staff are blocked (TD-112).
    expect(statuses(result)).toEqual([
      'would-create',
      'blocked',
      'blocked',
      'would-update',
      'noop',
    ]);
    expect(stepById(result, 'member:mgr').detail).toMatch(/org_not_commercially_active/);
    for (const rows of Object.values(fake.tables)) expect(rows).toHaveLength(0);
    expect(fake.authUsers).toHaveLength(0);
  });

  it('apply mirrors the staff flow, defers unknown properties, and a re-run is unchanged', async () => {
    const { fake, store } = harness();
    const gatedRun = await run(fake, store, basePlan());
    expect(statuses(gatedRun)).toEqual(['created', 'blocked', 'blocked', 'updated', 'noop']);
    expect(fake.tables.organization_staff_provisions).toHaveLength(0);
    expect(fake.tables.organizations[0]).toMatchObject({
      status: 'trial',
      commercial_setup_required: true,
      commercial_setup_completed_at: null,
    });
    recordApprovedArrangement(fake);
    const first = await run(fake, store, basePlan());
    expect(statuses(first)).toEqual(['unchanged', 'created', 'deferred', 'unchanged', 'noop']);

    const orgId = first.orgId;
    expect(orgId).toBe(deriveOrganisationId('unit-test-org'));
    const holder = fake.authUsers.find((u) => u.email === 'holder@example.invalid');
    expect(fake.tables.organizations[0]).toMatchObject({
      id: orgId,
      utilities_enabled: true,
      commercial_setup_required: true,
    });
    expect(fake.tables.organization_members).toEqual([
      expect.objectContaining({
        org_id: orgId,
        user_id: holder.id,
        role: 'principal',
        status: 'active',
      }),
    ]);
    // Manager: pending provision, NO membership until activation (provision_staff_member semantics).
    expect(fake.tables.organization_staff_provisions).toEqual([
      expect.objectContaining({
        org_id: orgId,
        email: 'mgr@example.invalid',
        role: 'manager',
        property_access_mode: 'all',
        status: 'pending',
        invited_by: holder.id,
      }),
    ]);
    expect(fake.tables.chart_of_accounts.length).toBeGreaterThan(0);
    expect(fake.tables.organization_subscriptions).toHaveLength(0);

    // The property appears (as the import would create it) -> the agent can now be provisioned.
    fake.tables.properties.push({
      id: PROPERTY_A,
      org_id: orgId,
      nickname: 'Example Court',
      status: 'active',
    });
    const second = await run(fake, store, basePlan());
    expect(statuses(second)).toEqual(['unchanged', 'unchanged', 'created', 'unchanged', 'noop']);
    expect(fake.tables.organization_staff_provision_properties).toEqual([
      expect.objectContaining({ property_id: PROPERTY_A, property_role: 'read_only' }),
    ]);

    const snapshot = JSON.stringify(fake.tables);
    const third = await run(fake, store, basePlan());
    expect(statuses(third)).toEqual(['unchanged', 'unchanged', 'unchanged', 'unchanged', 'noop']);
    expect(JSON.stringify(fake.tables)).toBe(snapshot);
    expect(fake.tables.organizations).toHaveLength(1);
    expectNoEmailSent(fake);
  });

  it('without approval the new organisation is gated like a self-service sign-up', async () => {
    const { fake, store } = harness();
    const plan = basePlan({ subscription: { approved: false } });
    const dry = await run(fake, store, plan, 'dry-run');
    expect(stepById(dry, 'member:mgr').status).toBe('blocked');
    const first = await run(fake, store, plan);
    expect(fake.tables.organizations[0]).toMatchObject({
      commercial_setup_required: true,
      commercial_setup_completed_at: null,
    });
    expect(stepById(first, 'member:mgr').detail).toMatch(/org_not_commercially_active/);
    expect(fake.tables.organization_staff_provisions).toHaveLength(0);
    // Once the principal completes billing setup in the app, a re-run provisions the staff.
    fake.tables.organizations[0].commercial_setup_completed_at = '2026-12-01T00:00:00Z';
    const second = await run(fake, store, plan);
    expect(stepById(second, 'member:mgr').status).toBe('created');
  });

  it('completes an interrupted run instead of creating a second organisation', async () => {
    const { fake, store } = harness();
    const orgId = deriveOrganisationId('unit-test-org');
    fake.tables.organizations.push({
      id: orgId,
      legal_name: 'Unit Test Holdings',
      status: 'trial',
    });
    const result = await run(fake, store, basePlan());
    expect(stepById(result, 'organisation').status).toBe('updated');
    expect(fake.tables.organizations).toHaveLength(1);
    expect(
      fake.tables.audit_events.filter((e) => e.action === 'provisioning.organization_created'),
    ).toEqual([expect.objectContaining({ org_id: orgId, actor_type: 'system' })]);
    const again = await run(fake, store, basePlan());
    expect(stepById(again, 'organisation').status).toBe('unchanged');
    expect(fake.tables.organization_members).toEqual([
      expect.objectContaining({ org_id: orgId, role: 'principal', status: 'active' }),
    ]);
    expect(fake.tables.chart_of_accounts.length).toBeGreaterThan(0);
  });

  it('a concurrent second create fails on the primary key instead of duplicating', async () => {
    const { fake, store } = harness();
    const s = store();
    const orgId = deriveOrganisationId('unit-test-org');
    await s.insertOrganisation({ id: orgId, legalName: 'A', orgType: 'owner_managed' });
    await expect(
      s.insertOrganisation({ id: orgId, legalName: 'A', orgType: 'owner_managed' }),
    ).rejects.toThrow(/duplicate/);
    expect(fake.tables.organizations).toHaveLength(1);
  });

  it('an established account becomes an active member immediately', async () => {
    const { fake, store } = harness({
      users: [{ email: 'mgr@example.invalid', email_confirmed_at: '2026-01-01T00:00:00Z' }],
    });
    await runApproved(fake, store, basePlan());
    expect(fake.tables.organization_members).toContainEqual(
      expect.objectContaining({ role: 'manager', status: 'active', property_access_mode: 'all' }),
    );
    expect(fake.tables.organization_staff_provisions[0]).toMatchObject({ status: 'activated' });
  });

  it('an established account with an existing grant on a listed property does not half-fail', async () => {
    const { fake, store } = harness({
      users: [{ email: 'agent@example.invalid', email_confirmed_at: '2026-01-01T00:00:00Z' }],
    });
    const agent = fake.authUsers[0];
    await runApproved(fake, store, basePlan());
    const orgId = deriveOrganisationId('unit-test-org');
    fake.tables.properties.push(
      { id: PROPERTY_A, org_id: orgId, nickname: 'Example Court', status: 'active' },
      { id: PROPERTY_B, org_id: orgId, nickname: 'Example Mews', status: 'active' },
    );
    fake.tables.property_access.push({
      property_id: PROPERTY_A,
      user_id: agent.id,
      property_role: 'owner',
    });
    const plan = basePlan();
    plan.members[1].propertyAccess.properties.push({
      label: 'Example Mews',
      propertyRole: 'read_only',
    });
    const result = await run(fake, store, plan);
    expect(stepById(result, 'member:agent')).toMatchObject({ status: 'created' });
    expect(stepById(result, 'member:agent').warnings[0]).toMatch(/different role/);
    expect(fake.tables.property_access).toEqual([
      expect.objectContaining({ property_id: PROPERTY_A, property_role: 'owner' }),
      expect.objectContaining({ property_id: PROPERTY_B, property_role: 'read_only' }),
    ]);
    expect(fake.tables.organization_staff_provisions).toContainEqual(
      expect.objectContaining({ email: 'agent@example.invalid', status: 'activated' }),
    );
  });

  it('honours the staff seat limit of an existing subscription', async () => {
    const { fake, store } = harness();
    await run(fake, store, basePlan({ members: [] }));
    recordApprovedArrangement(fake);
    const orgId = deriveOrganisationId('unit-test-org');
    fake.tables.plans.push({ id: 'plan-1', feature_limits: { maxStaff: 0 } });
    fake.tables.organization_subscriptions.push({
      org_id: orgId,
      plan_id: 'plan-1',
      current_period_start: '2026-12-01',
      created_at: '2026-12-01',
    });
    const result = await run(fake, store, basePlan());
    expect(stepById(result, 'member:mgr').detail).toMatch(/staff_seat_limit_reached/);
    expect(fake.tables.organization_staff_provisions).toHaveLength(0);
  });

  it('never duplicates an organisation with the same legal name, and never re-binds a foreign principal', async () => {
    const { fake, store } = harness();
    const otherOrg = '1d4f0c39-6a2b-4f7e-9c1d-2b3a4c5d6e7f';
    fake.tables.organizations.push({ id: otherOrg, legal_name: 'unit test HOLDINGS' });
    const result = await run(fake, store, basePlan());
    expect(result.steps[0].status).toBe('conflict');
    expect(fake.tables.organizations).toHaveLength(1);
    expect(fake.authUsers).toHaveLength(0);

    const bound = basePlan();
    bound.organisation.existingOrgId = otherOrg;
    fake.tables.organization_members.push({
      org_id: otherOrg,
      user_id: 'someone-else',
      role: 'principal',
      status: 'active',
    });
    const again = await run(fake, store, bound);
    expect(again.steps[0]).toMatchObject({ status: 'conflict' });
    expect(again.steps[0].detail).toMatch(/different principal/);
    expect(fake.tables.organization_members).toHaveLength(1);
  });

  it('binds to an existing organisation whose principal is the account holder', async () => {
    const { fake, store } = harness({
      users: [{ email: 'holder@example.invalid', email_confirmed_at: '2026-01-01T00:00:00Z' }],
    });
    const orgId = '5a5a5a5a-1b2c-4d3e-8f4a-5b6c7d8e9f00';
    fake.tables.organizations.push({ id: orgId, legal_name: 'Unit Test Holdings' });
    fake.tables.organization_members.push({
      org_id: orgId,
      user_id: fake.authUsers[0].id,
      role: 'principal',
      status: 'active',
    });
    const plan = basePlan();
    plan.organisation.existingOrgId = orgId;
    const result = await run(fake, store, plan);
    expect(stepById(result, 'organisation').status).toBe('updated'); // chart of accounts seeded
    expect(stepById(result, 'member:mgr').status).toBe('created');
    expect(fake.tables.organizations).toHaveLength(1);
  });

  it('refuses a new organisation when the account holder already runs one (unless allowed)', async () => {
    const { fake, store } = harness({
      users: [{ email: 'holder@example.invalid', email_confirmed_at: '2026-01-01T00:00:00Z' }],
    });
    const existing = '6b6b6b6b-1b2c-4d3e-8f4a-5b6c7d8e9f00';
    fake.tables.organizations.push({ id: existing, legal_name: 'Unit Test Holdings (Pty) Ltd' });
    fake.tables.organization_members.push({
      org_id: existing,
      user_id: fake.authUsers[0].id,
      role: 'principal',
      status: 'active',
    });
    const result = await run(fake, store, basePlan());
    expect(stepById(result, 'organisation').status).toBe('conflict');
    expect(stepById(result, 'organisation').detail).toMatch(/already the principal/);
    expect(fake.tables.organizations).toHaveLength(1);

    const plan = basePlan();
    plan.organisation.allowSecondOrganisationForHolder = true;
    const allowed = await run(fake, store, plan);
    expect(stepById(allowed, 'organisation').status).toBe('created');
  });

  it('refuses to change an existing member whose role differs from the plan', async () => {
    const { fake, store } = harness();
    await runApproved(fake, store, basePlan());
    const mgr = fake.authUsers.find((u) => u.email === 'mgr@example.invalid');
    fake.tables.organization_staff_provisions[0].status = 'activated';
    fake.tables.organization_members.push({
      org_id: fake.tables.organizations[0].id,
      user_id: mgr.id,
      role: 'viewer',
      status: 'active',
      property_access_mode: 'all',
    });
    const result = await run(fake, store, basePlan());
    expect(stepById(result, 'member:mgr')).toMatchObject({ status: 'conflict' });
    expect(fake.tables.organization_members.find((m) => m.user_id === mgr.id).role).toBe('viewer');
  });

  it('undoes a provision whose property rows could not be written', async () => {
    const { fake, store } = harness();
    await runApproved(fake, store, basePlan());
    fake.tables.properties.push({
      id: PROPERTY_A,
      org_id: deriveOrganisationId('unit-test-org'),
      nickname: 'Example Court',
      status: 'active',
    });
    const failing = {
      ...store(),
      insertProvisionProperties: vi.fn(async () => {
        throw new Error('simulated failure');
      }),
    };
    const { plan, planSha256 } = parse(basePlan());
    await expect(provision({ plan, planSha256, store: failing, mode: 'apply' })).rejects.toThrow(
      /simulated failure/,
    );
    expect(
      fake.tables.organization_staff_provisions.filter((p) => p.email === 'agent@example.invalid'),
    ).toHaveLength(0);
  });

  it('legal-name search ignores PostgREST wildcard over-matches', async () => {
    const raw = {
      from: () => ({
        select: () => ({
          ilike: async () => ({
            data: [
              { id: 'a', legal_name: 'Example Group *' },
              { id: 'b', legal_name: 'Example Group Two' },
            ],
            error: null,
          }),
        }),
      }),
    };
    const store = createSupabaseStore(raw);
    expect(await store.findOrganisationsByLegalName(' example group * ')).toEqual([
      { id: 'a', legal_name: 'Example Group *' },
    ]);
  });
});

// -----------------------------------------------------------------------------------------------
describe('activation links match the plan exactly', () => {
  async function provisioned(plan) {
    const { fake, store } = harness();
    const orgId = deriveOrganisationId('unit-test-org');
    await runApproved(fake, store, plan);
    fake.tables.properties.push(
      { id: PROPERTY_A, org_id: orgId, nickname: 'Example Court', status: 'active' },
      { id: PROPERTY_B, org_id: orgId, nickname: 'Example Mews', status: 'active' },
    );
    await run(fake, store, plan);
    return { fake, store, orgId };
  }

  it('refuses a link when the plan dropped a property after --apply', async () => {
    const v1 = basePlan();
    v1.members[1].propertyAccess.properties.push({
      label: 'Example Mews',
      propertyRole: 'administrator',
    });
    const { fake, store } = await provisioned(v1);
    expect(fake.tables.organization_staff_provision_properties).toHaveLength(2);
    const v2 = basePlan(); // Example Court only
    const issued = await issueActivationLinks({ plan: parse(v2).plan, store: store(true) });
    expect(stepById(issued, 'activation:agent')).toMatchObject({ status: 'conflict' });
    expect(issued.links.map((l) => l.personKey)).not.toContain('agent');
    const agentProvision = fake.tables.organization_staff_provisions.find(
      (p) => p.email === 'agent@example.invalid',
    );
    expect(agentProvision.status).toBe('pending');
    expect(agentProvision.token_hash).toBeNull();
  });

  it('issues no link for a provision revoked while its link was being generated', async () => {
    const { fake, store } = await provisioned(basePlan());
    const agent = () =>
      fake.tables.organization_staff_provisions.find((p) => p.email === 'agent@example.invalid');
    const generate = fake.raw.auth.admin.generateLink.getMockImplementation();
    fake.raw.auth.admin.generateLink.mockImplementation(async (args) => {
      if (args.email === 'agent@example.invalid') agent().status = 'revoked'; // the principal revokes
      return generate(args);
    });
    const issued = await issueActivationLinks({ plan: parse(basePlan()).plan, store: store(true) });
    expect(stepById(issued, 'activation:agent')).toMatchObject({ status: 'conflict' });
    expect(issued.links.map((l) => l.personKey)).not.toContain('agent');
    expect(agent().status).toBe('revoked');
    expect(agent().token_hash).toBeNull();
  });

  it('refuses a link when the person already has a membership row', async () => {
    const { fake, store, orgId } = await provisioned(basePlan());
    const mgr = fake.authUsers.find((u) => u.email === 'mgr@example.invalid');
    fake.tables.organization_members.push({
      org_id: orgId,
      user_id: mgr.id,
      role: 'manager',
      status: 'revoked',
      property_access_mode: 'all',
    });
    const issued = await issueActivationLinks({ plan: parse(basePlan()).plan, store: store(true) });
    expect(stepById(issued, 'activation:mgr')).toMatchObject({ status: 'conflict' });
    expect(issued.links.map((l) => l.personKey)).not.toContain('mgr');
  });
});

// -----------------------------------------------------------------------------------------------
describe('no email, no billing writes', () => {
  it('the guarded client refuses every email-sending call and never reaches the real method', () => {
    const fake = createFakeSupabase();
    const client = createGuardedClient(fake.raw, { allowInviteLinks: true });
    expect(() => client.auth.admin.inviteUserByEmail('x@example.invalid')).toThrow(GuardError);
    expect(() => client.auth.resetPasswordForEmail('x@example.invalid')).toThrow(GuardError);
    expect(() => client.auth.signInWithOtp({ email: 'x@example.invalid' })).toThrow(GuardError);
    expect(() => client.auth.signUp({ email: 'x@example.invalid', password: 'p' })).toThrow(
      GuardError,
    );
    expect(() => client.auth.resend({ type: 'signup', email: 'x@example.invalid' })).toThrow(
      GuardError,
    );
    expect(() => client.functions.invoke('send-email')).toThrow(GuardError);
    expect(() =>
      client.auth.admin.generateLink({ type: 'magiclink', email: 'x@example.invalid' }),
    ).toThrow(/invite only/);
    expect(() =>
      client.auth.admin.generateLink({ type: 'recovery', email: 'x@example.invalid' }),
    ).toThrow(/invite only/);
    expect(() =>
      client.auth.admin.createUser({ email: 'x@example.invalid', password: 'secret' }),
    ).toThrow(/password/);
    expect(() =>
      client.auth.admin.createUser({ email: 'x@example.invalid', email_confirm: true }),
    ).toThrow(/email_confirm/);
    expect(client.auth.admin.deleteUser).toThrow(GuardError);
    for (const spy of Object.values(fake.emailSpies)) expect(spy).not.toHaveBeenCalled();
    expect(fake.raw.auth.admin.generateLink).not.toHaveBeenCalled();
    expect(fake.raw.auth.admin.createUser).not.toHaveBeenCalled();
  });

  it('generateLink is unavailable outside the --issue-activation-links step', () => {
    const fake = createFakeSupabase();
    const client = createGuardedClient(fake.raw, { allowInviteLinks: false });
    expect(() =>
      client.auth.admin.generateLink({ type: 'invite', email: 'x@example.invalid' }),
    ).toThrow(/issue-activation-links/);
  });

  it('the dry-run client refuses every write', () => {
    const fake = createFakeSupabase();
    const client = createGuardedClient(fake.raw, { readOnly: true });
    expect(() => client.from('organizations').insert({ legal_name: 'X' })).toThrow(/dry-run/);
    expect(() => client.from('audit_events').insert({})).toThrow(/dry-run/);
    expect(() => client.rpc('seed_chart_of_accounts', {})).toThrow(/dry-run/);
    expect(() => client.auth.admin.createUser({ email: 'x@example.invalid' })).toThrow(/dry-run/);
    expect(fake.raw.auth.admin.createUser).not.toHaveBeenCalled();
  });

  it('billing tables and billing columns cannot be written', () => {
    const fake = createFakeSupabase();
    const client = createGuardedClient(fake.raw);
    expect(() => client.from('organization_subscriptions').insert({})).toThrow(GuardError);
    expect(() => client.from('subscription_payments')).toThrow(GuardError);
    expect(() => client.from('payment_methods')).toThrow(GuardError);
    expect(() => client.from('organizations').update({ status: 'active' })).toThrow(
      /organizations.status/,
    );
    expect(() =>
      client.from('organizations').update({ commercial_setup_completed_at: 'now' }),
    ).toThrow(GuardError);
    expect(() => client.from('organizations').update({ commercial_setup_required: false })).toThrow(
      GuardError,
    );
    expect(() =>
      client.from('organizations').insert({ legal_name: 'X', commercial_setup_required: false }),
    ).toThrow(/only be inserted as true/);
    expect(() =>
      client.from('organizations').insert({ legal_name: 'X', trial_ends_at: 'now' }),
    ).toThrow(GuardError);
    expect(() => client.from('organization_members').update({ role: 'principal' })).toThrow(
      GuardError,
    );
    expect(() => client.rpc('activate_trial_after_payment', {})).toThrow(GuardError);
    expect(fake.raw.rpc).not.toHaveBeenCalled();
  });

  it('a full apply plus link issuing calls no email sender (mocked client)', async () => {
    const { fake, store } = harness();
    const { plan, planSha256 } = parse(basePlan());
    await provision({ plan, planSha256, store: store(false), mode: 'apply' });
    recordApprovedArrangement(fake);
    await provision({ plan, planSha256, store: store(false), mode: 'apply' });
    const issued = await issueActivationLinks({ plan, store: store(true) });
    expect(issued.links.map((l) => l.kind).sort()).toEqual(['account_holder', 'staff']);
    expect(fake.tables.organization_staff_provisions[0]).toMatchObject({
      status: 'awaiting_activation',
      token_hash: expect.stringMatching(/^tok_/),
    });
    const staffLink = issued.links.find((l) => l.kind === 'staff').url;
    expect(staffLink).toMatch(
      /^http:\/\/localhost:3000\/staff\/activate\?token_hash=tok_[^&]+&type=invite$/,
    );
    expectNoEmailSent(fake);
  });
});

// -----------------------------------------------------------------------------------------------
describe('CLI output: links never printed, files never inside the repository', () => {
  function writePlan(dir, plan) {
    const path = join(dir, 'unit.plan.json');
    writeFileSync(path, JSON.stringify(plan, null, 2));
    return { path, sha: sha256Hex(readFileSync(path)) };
  }

  it('prints only a count; the token goes to the links file and not to the audit log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prov-unit-'));
    const { path, sha } = writePlan(dir, basePlan());
    const { fake } = harness();
    const createStore = (_url, _key, options) =>
      createSupabaseStore(createGuardedClient(fake.raw, options));
    const output = [];
    const out = (t) => output.push(t);
    const common = { env: LOCAL_ENV, out, err: out, createStore, repositoryRoot: repoRoot };
    expect(await main({ argv: ['--plan', path], ...common })).toBe(3);
    expect(await main({ argv: ['--plan', path, '--apply', '--confirm', sha], ...common })).toBe(3);
    recordApprovedArrangement(fake);
    expect(await main({ argv: ['--plan', path, '--apply', '--confirm', sha], ...common })).toBe(3);
    const linksOut = join(dir, 'links.json');
    expect(
      await main({
        argv: [
          '--plan',
          path,
          '--issue-activation-links',
          '--confirm',
          sha,
          '--links-out',
          linksOut,
        ],
        ...common,
      }),
    ).toBe(0);
    expect(await main({ argv: ['--plan', path, '--json'], ...common })).toBe(3);

    const printed = output.join('\n');
    const links = JSON.parse(readFileSync(linksOut, 'utf8')).links;
    expect(links).toHaveLength(2);
    for (const link of links) {
      const token = new URL(link.url).searchParams.get('token_hash');
      expect(printed).not.toContain(token);
    }
    expect(printed).toContain('Activation links issued: 2');
    expect(printed).not.toMatch(/@example\.invalid/);
    const auditDir = join(dir, 'audit');
    const audit = readdirSync(auditDir)
      .map((f) => readFileSync(join(auditDir, f), 'utf8'))
      .join('\n');
    expect(audit).not.toMatch(/token_hash|tok_/);
    expect(audit).not.toMatch(/@example\.invalid/);
    expectNoEmailSent(fake);
  });

  it('refuses a links file or audit log inside the repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prov-unit-'));
    const { path, sha } = writePlan(dir, basePlan());
    const inside = join(
      repoRoot,
      'apps',
      'admin',
      'scripts',
      'provisioning',
      'links-should-not-exist.json',
    );
    const errors = [];
    const createStore = () => {
      throw new Error('must not be reached');
    };
    const common = {
      env: LOCAL_ENV,
      out: () => {},
      err: (t) => errors.push(t),
      createStore,
      repositoryRoot: repoRoot,
    };
    expect(
      await main({
        argv: ['--plan', path, '--issue-activation-links', '--confirm', sha, '--links-out', inside],
        ...common,
      }),
    ).toBe(1);
    expect(
      await main({
        argv: [
          '--plan',
          path,
          '--apply',
          '--confirm',
          sha,
          '--audit-log',
          join(repoRoot, 'a.jsonl'),
        ],
        ...common,
      }),
    ).toBe(1);
    expect(errors.join('\n')).toMatch(/inside the (repository|checkout)/);
    expect(existsSync(inside)).toBe(false);
    expect(() => assertOutsideRepository(join(repoRoot, 'x.json'))).toThrow(GuardError);
    expect(() => assertOutsideRepository(join(dir, 'x.json'), repoRoot)).not.toThrow();
  });

  it('masks emails for terminal output', () => {
    expect(maskEmail('someone@example.invalid')).toBe('s***@e***.invalid');
  });
});

describe('twelfth review: local-key guard and repeated plan keys', () => {
  it('refuses a hosted project key or an sb_secret_ key against a local target', async () => {
    const { assertLocalDemoKey } = await import('../lib/guards.mjs');
    expect(() => assertLocalDemoKey(SERVICE_JWT)).not.toThrow();
    expect(() => assertLocalDemoKey(HOSTED_SERVICE_JWT)).toThrow(/local stack demo service key/);
    expect(() => assertLocalDemoKey('sb_secret_abc123')).toThrow(/local stack demo service key/);
    expect(() => assertLocalDemoKey('not-a-jwt')).toThrow(/local stack demo service key/);
  });

  it('refuses a plan that repeats a key in one object', async () => {
    const { parsePlan } = await import('../lib/plan.mjs');
    const text = readFileSync(examplePath, 'utf8');
    const repeated = text.replace('"approved": false', '"approved": false, "approved": true');
    expect(repeated).not.toBe(text);
    expect(() => parsePlan(Buffer.from(repeated))).toThrow(/repeats the key "approved"/);
    // Distinct objects may use the same key names.
    expect(() => parsePlan(Buffer.from(text))).not.toThrow();
  });
});
