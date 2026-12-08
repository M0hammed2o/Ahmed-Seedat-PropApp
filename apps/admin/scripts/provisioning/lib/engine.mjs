// Provisioning engine: turns a validated plan plus the current database state into steps, and in
// apply mode performs them. Each step is individually idempotent: a second run over the same plan
// finds everything in place and reports "unchanged".
//
// Semantics mirrored from the application (read the cited code before changing anything here):
// - Organisation: create_organization() (migration 117) inserts the organisation with
//   commercial_setup_required = true, an active 'principal' membership for the creator, and calls
//   seed_chart_of_accounts(). This tool does the same through the service role, ALWAYS gated: an
//   approved plan does not unlock the organisation. Staff, properties and imports work only after the
//   principal completes billing setup or a platform administrator records the approved offline
//   arrangement (Platform Admin, migration 244), which applies the plan's limits and an end date (TD-112).
// - Staff: provision_staff_member() (migration 125) + lib/staffProvisioning.ts. A person without a
//   confirmed account gets a 'pending' organization_staff_provisions row (plus
//   organization_staff_provision_properties for selected access) and NO membership; the membership
//   is created by activate_staff_provision() when they open their activation link and set a
//   password. A person with an established account becomes an active member immediately, with
//   property_access rows for selected access and an 'activated' provisions row.
// - All-properties members receive 'administrator' property_access on every property from the
//   grant_new_member_property_access / grant_org_members_property_access triggers (migration 084);
//   the tool never writes those rows itself.

import { createHash } from 'node:crypto';
import { PENDING, personPendingFields } from './plan.mjs';
import { IN_FLIGHT, PROVISIONING_MARKER_ACTION } from './store.mjs';

const SOURCE = 'provisioning-tool';
const PROVISION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Fixed UUIDv5 namespace for organisation ids derived from a plan's provisioningKey.
const ORG_ID_NAMESPACE = '3b6f1c2e-8d4a-5f7b-9c1e-2a4d6f8b0c3e';

/**
 * The organisation id is derived from the provisioning key (RFC 4122 v5), so an interrupted run
 * finds its own half-created organisation and two concurrent runs collide on the primary key
 * instead of creating two organisations. Clients cannot insert organisations at all (no INSERT
 * policy), so nobody else can claim the id first.
 */
export function deriveOrganisationId(provisioningKey) {
  const ns = Buffer.from(ORG_ID_NAMESPACE.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1')
    .update(Buffer.concat([ns, Buffer.from(`organisation:${provisioningKey}`, 'utf8')]))
    .digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function makeStepList() {
  const steps = [];
  const add = (id, title) => {
    const step = {
      id,
      title,
      status: 'pending',
      detail: '',
      pending: [],
      changes: [],
      warnings: [],
    };
    steps.push(step);
    return step;
  };
  return { steps, add };
}

function sameName(a, b) {
  return (
    String(a ?? '')
      .trim()
      .toLowerCase() ===
    String(b ?? '')
      .trim()
      .toLowerCase()
  );
}

function planContext(plan) {
  const index = new Map(plan.people.map((person, i) => [person.key, i]));
  const person = (key) => plan.people[index.get(key)];
  const pendingFor = (key) => personPendingFields(person(key), index.get(key));
  return { person, pendingFor, index };
}

/** Pending paths that block the organisation step (and therefore everything after it). */
function organisationPending(plan, ctx) {
  const out = [];
  const org = plan.organisation;
  if (org.legalName === PENDING) out.push('organisation.legalName');
  if (org.orgType === PENDING) out.push('organisation.orgType');
  if (org.tradingName === PENDING) out.push('organisation.tradingName');
  if (plan.accountHolder.personKey === PENDING) out.push('accountHolder.personKey');
  else out.push(...ctx.pendingFor(plan.accountHolder.personKey));
  return out;
}

/** Pending paths that block one staff member (beyond the organisation's own blockers). */
function memberPending(plan, ctx, member, memberIndex) {
  const out = [...ctx.pendingFor(member.personKey)];
  if (member.role === PENDING) out.push(`members[${memberIndex}].role`);
  if (member.propertyAccess === PENDING) out.push(`members[${memberIndex}].propertyAccess`);
  else if (member.propertyAccess.mode === 'selected') {
    member.propertyAccess.properties.forEach((ref, j) => {
      if (ref.propertyRole === PENDING) {
        out.push(`members[${memberIndex}].propertyAccess.properties[${j}].propertyRole`);
      }
    });
  }
  return out;
}

/**
 * Read-only: decides whether the organisation exists, must be created, or cannot be resolved
 * safely. Never creates anything.
 */
async function resolveOrganisation(plan, store, holderUser) {
  const org = plan.organisation;
  if (org.existingOrgId) {
    const found = await store.getOrganisation(org.existingOrgId);
    if (!found) return { kind: 'conflict', reason: 'organisation.existingOrgId does not exist' };
    if (!sameName(found.legal_name, org.legalName)) {
      return {
        kind: 'conflict',
        reason:
          'organisation.existingOrgId has a different legal name than the plan; refusing to bind',
      };
    }
    return { kind: 'existing', org: found, via: 'existingOrgId' };
  }
  const derivedId = deriveOrganisationId(plan.provisioningKey);
  const derived = await store.getOrganisation(derivedId);
  if (derived) {
    if (!sameName(derived.legal_name, org.legalName)) {
      return {
        kind: 'conflict',
        reason: `the organisation provisioned for key "${plan.provisioningKey}" (${derivedId}) has a different legal name; fix the plan`,
      };
    }
    return { kind: 'existing', org: derived, via: 'provisioning key' };
  }
  const sameNamed = await store.findOrganisationsByLegalName(org.legalName);
  if (sameNamed.length > 0) {
    return {
      kind: 'conflict',
      reason: `an organisation with this legal name already exists (${sameNamed
        .map((o) => o.id)
        .join(', ')}); set organisation.existingOrgId to bind to it, or change the name`,
    };
  }
  if (holderUser && org.allowSecondOrganisationForHolder !== true) {
    const others = await store.listPrincipalOrganisations(holderUser.id);
    if (others.length > 0) {
      return {
        kind: 'conflict',
        reason: `the account holder is already the principal of ${others.length} organisation(s) (${others.join(
          ', ',
        )}); bind with organisation.existingOrgId, or set organisation.allowSecondOrganisationForHolder: true`,
      };
    }
  }
  return { kind: 'create', id: derivedId };
}

/** Checks that the account holder is (or may safely become) the principal of an existing org. */
function verifyPrincipal(members, holderUser, via) {
  const holderMembership = holderUser ? members.find((m) => m.user_id === holderUser.id) : null;
  if (holderMembership) {
    if (holderMembership.role === 'principal' && holderMembership.status === 'active') {
      return { ok: true, needsPrincipal: false };
    }
    return {
      ok: false,
      reason: `the account holder is a member with role ${holderMembership.role}/${holderMembership.status}, not the active principal; the tool never changes roles`,
    };
  }
  const principals = members.filter((m) => m.role === 'principal' && m.status === 'active');
  if (principals.length > 0) {
    return {
      ok: false,
      reason:
        'the organisation already has a different principal; the tool never changes the principal',
    };
  }
  if (via === 'provisioning key' && members.length === 0) {
    // A previous run created this organisation (its id is derived from the key) and stopped
    // before the principal membership: finish that run.
    return { ok: true, needsPrincipal: true };
  }
  return {
    ok: false,
    reason:
      'the organisation has no principal and was not created by this tool; refusing to assign one',
  };
}

function resolveProperties(member, properties) {
  const resolved = [];
  const problems = [];
  for (const ref of member.propertyAccess.properties) {
    if (ref.propertyId) {
      const hit = properties.find((p) => p.id === ref.propertyId);
      if (!hit) {
        problems.push(
          `property id ${ref.propertyId} is not an active property of this organisation`,
        );
      } else {
        resolved.push({ propertyId: hit.id, label: hit.nickname, propertyRole: ref.propertyRole });
      }
      continue;
    }
    const wanted = ref.label.trim();
    const hits = properties.filter((p) => String(p.nickname).trim() === wanted);
    if (hits.length === 1) {
      resolved.push({
        propertyId: hits[0].id,
        label: hits[0].nickname,
        propertyRole: ref.propertyRole,
      });
    } else if (hits.length > 1) {
      problems.push(`property label "${wanted}" matches ${hits.length} properties; use propertyId`);
    } else {
      const loose = properties.filter((p) => sameName(p.nickname, wanted));
      problems.push(
        loose.length > 0
          ? `property label "${wanted}" not found exactly (a case-insensitive match exists; fix the label)`
          : `property label "${wanted}" not found (create the property, e.g. by committing the import, then re-run)`,
      );
    }
  }
  return { resolved, problems };
}

function samePropertySet(a, b) {
  if (a.length !== b.length) return false;
  const map = new Map(a.map((x) => [x.propertyId, x.propertyRole]));
  return b.every((x) => map.get(x.propertyId) === x.propertyRole);
}

/**
 * One definition of "this unactivated provision is exactly what the plan asks for", used by both
 * --apply and --issue-activation-links so the two steps can never disagree.
 */
async function provisionMatchesPlan(store, provision, member, resolved) {
  if (provision.role !== member.role) return false;
  if (provision.property_access_mode !== member.propertyAccess.mode) return false;
  if (member.propertyAccess.mode === 'all') return true;
  const rows = await store.listProvisionProperties(provision.id);
  return samePropertySet(
    rows.map((row) => ({ propertyId: row.property_id, propertyRole: row.property_role })),
    resolved,
  );
}

/**
 * Runs the plan. mode: 'dry-run' (reads only) or 'apply'. Returns the step list and the org id.
 */
export async function provision({ plan, planSha256, store, mode, now = () => new Date() }) {
  const apply = mode === 'apply';
  const { steps, add } = makeStepList();
  const ctx = planContext(plan);
  const users = await store.loadUsersByEmail();
  const approved = plan.subscription.approved;
  const audit = (row) =>
    store.insertAuditEvent({
      ...row,
      after: {
        ...(row.after ?? {}),
        source: SOURCE,
        provisioningKey: plan.provisioningKey,
        planSha256,
      },
    });

  // ------------------------------------------------------------------ organisation + principal
  const orgStep = add(
    'organisation',
    'Organisation, account holder (principal) and chart of accounts',
  );
  let org = null; // existing or created organisation row
  let orgUsable = false; // later steps may run
  let orgWillBeCreated = false; // dry-run only
  let holderUser = null;
  const orgPending = organisationPending(plan, ctx);
  if (orgPending.length > 0) {
    orgStep.status = 'blocked';
    orgStep.pending = orgPending;
    orgStep.detail = 'blocked by PENDING values; nothing created';
  } else {
    const holderPerson = ctx.person(plan.accountHolder.personKey);
    holderUser = users.get(holderPerson.email) ?? null;
    const resolution = await resolveOrganisation(plan, store, holderUser);
    if (resolution.kind === 'conflict') {
      orgStep.status = 'conflict';
      orgStep.detail = resolution.reason;
    } else if (resolution.kind === 'existing') {
      org = resolution.org;
      const members = await store.listMembers(org.id);
      const principal = verifyPrincipal(members, holderUser, resolution.via);
      if (!principal.ok) {
        orgStep.status = 'conflict';
        orgStep.detail = principal.reason;
        org = null;
      } else {
        const coaCount = await store.countChartOfAccounts(org.id);
        // Recovering an interrupted create: also record the creation audit event if it is missing.
        const markerMissing =
          principal.needsPrincipal && (await store.countOrganisationMarkers(org.id)) === 0;
        if (principal.needsPrincipal) {
          orgStep.changes.push(
            holderUser
              ? 'add principal membership'
              : 'create account-holder login (no password, no email) and add principal membership',
          );
        }
        if (markerMissing) orgStep.changes.push('record the organisation-created audit event');
        if (coaCount === 0) orgStep.changes.push('seed chart of accounts');
        if (orgStep.changes.length === 0) {
          orgStep.status = 'unchanged';
          orgStep.detail = `organisation exists (${org.id}, found via ${resolution.via}); account holder is its principal`;
        } else if (!apply) {
          orgStep.status = 'would-update';
          orgStep.detail = `organisation exists (${org.id}); completing an earlier partial run`;
        } else {
          if (markerMissing) {
            await audit({
              org_id: org.id,
              action: PROVISIONING_MARKER_ACTION,
              entity_type: 'organizations',
              entity_id: org.id,
              after: {
                legalName: plan.organisation.legalName,
                orgType: plan.organisation.orgType,
                commercialSetupRequired: org.commercial_setup_required === true,
                recovered: true,
              },
            });
          }
          if (principal.needsPrincipal) {
            if (!holderUser) {
              holderUser = await store.createUnconfirmedUser(holderPerson.email);
              users.set(holderUser.email, holderUser);
            }
            await store.insertMember({
              org_id: org.id,
              user_id: holderUser.id,
              role: 'principal',
              status: 'active',
              joined_at: now().toISOString(),
            });
            await audit({
              org_id: org.id,
              action: 'provisioning.principal_added',
              entity_type: 'organization_members',
              entity_id: holderUser.id,
              after: { role: 'principal' },
            });
          }
          if (coaCount === 0) await store.seedChartOfAccounts(org.id);
          orgStep.status = 'updated';
          orgStep.detail = `organisation ${org.id}: completed an earlier partial run`;
        }
        orgUsable = true;
      }
    } else if (approved === PENDING) {
      // A new organisation's commercial gate depends on this decision (see the header comment).
      orgStep.status = 'blocked';
      orgStep.pending = ['subscription.approved'];
      orgStep.detail =
        'blocked: a new organisation needs the commercial decision first (gated like a self-service sign-up, or approved)';
    } else {
      const gated = true;
      orgStep.changes.push(
        holderUser
          ? 'reuse the existing account-holder login'
          : 'create account-holder login (no password, unconfirmed, no email sent)',
        approved === true
          ? `create organisation gated (commercial_setup_required) until a platform administrator records the approved offline arrangement (approval ${plan.subscription.approvalReference}) in Platform Admin`
          : 'create organisation gated like a self-service sign-up (commercial_setup_required; the principal must complete billing setup before staff, properties or imports work)',
        'add principal membership',
        'seed chart of accounts',
      );
      if (!apply) {
        orgStep.status = 'would-create';
        orgStep.detail = `organisation "${plan.organisation.legalName}" does not exist yet (id will be ${resolution.id})`;
        orgWillBeCreated = true;
      } else {
        if (!holderUser) {
          holderUser = await store.createUnconfirmedUser(holderPerson.email);
          users.set(holderUser.email, holderUser);
        }
        await store.insertOrganisation({
          id: resolution.id,
          legalName: plan.organisation.legalName,
          tradingName: plan.organisation.tradingName ?? null,
          orgType: plan.organisation.orgType,
          commercialSetupRequired: gated,
        });
        await audit({
          org_id: resolution.id,
          action: PROVISIONING_MARKER_ACTION,
          entity_type: 'organizations',
          entity_id: resolution.id,
          after: {
            legalName: plan.organisation.legalName,
            orgType: plan.organisation.orgType,
            commercialSetupRequired: gated,
            ...(approved === true
              ? { approvalReference: plan.subscription.approvalReference }
              : {}),
          },
        });
        await store.insertMember({
          org_id: resolution.id,
          user_id: holderUser.id,
          role: 'principal',
          status: 'active',
          joined_at: now().toISOString(),
        });
        await audit({
          org_id: resolution.id,
          action: 'provisioning.principal_added',
          entity_type: 'organization_members',
          entity_id: holderUser.id,
          after: { role: 'principal' },
        });
        await store.seedChartOfAccounts(resolution.id);
        org = await store.getOrganisation(resolution.id);
        orgStep.status = 'created';
        orgStep.detail = `organisation created (${resolution.id})`;
        orgUsable = true;
      }
    }
  }
  const orgId = org?.id ?? null;

  // ------------------------------------------------------------------ staff members
  let members = orgUsable ? await store.listMembers(orgId) : [];
  const provisions = orgUsable ? await store.listProvisions(orgId) : [];
  const properties = orgUsable ? await store.listActiveProperties(orgId) : [];
  const seatLimit = orgUsable ? await store.staffSeatLimit(orgId) : null;
  let billableStaff = members.filter((m) => m.status === 'active' && m.role !== 'principal').length;
  const commerciallyInactive = orgWillBeCreated
    ? true
    : orgUsable && org.commercial_setup_required === true && !org.commercial_setup_completed_at;

  for (const [i, member] of plan.members.entries()) {
    const step = add(`member:${member.personKey}`, `Staff member "${member.personKey}"`);
    const pending = memberPending(plan, ctx, member, i);
    if (pending.length > 0) {
      step.status = 'blocked';
      step.pending = pending;
      step.detail = 'blocked by PENDING values; no login, provision or access created';
      continue;
    }
    if (!orgUsable && !orgWillBeCreated) {
      step.status = 'blocked';
      step.detail = 'blocked: the organisation step did not complete';
      continue;
    }
    if (commerciallyInactive) {
      step.status = 'blocked';
      step.detail =
        'org_not_commercially_active: commercial setup is not complete (provision_staff_member refuses the same); re-run after the principal completes billing setup or a platform administrator records the approved offline arrangement';
      continue;
    }
    const person = ctx.person(member.personKey);
    const mode = member.propertyAccess.mode;
    const accessText =
      mode === 'all' ? 'all properties (administrator on each)' : 'selected properties';

    if (orgWillBeCreated) {
      if (mode === 'selected') {
        step.status = 'deferred';
        step.detail =
          'selected-property access waits until the properties exist (a new organisation has none)';
        continue;
      }
      step.status = 'would-create';
      step.changes.push(
        users.get(person.email)
          ? 'reuse existing login'
          : 'create login (no password, unconfirmed, no email sent)',
        `staff provision: role ${member.role}, ${accessText}`,
      );
      step.detail = users.get(person.email)?.emailConfirmedAt
        ? 'established account: becomes an active member immediately'
        : 'membership is created when they activate with their link';
      continue;
    }

    let resolved = [];
    if (mode === 'selected') {
      const result = resolveProperties(member, properties);
      if (result.problems.length > 0) {
        step.status = 'deferred';
        step.detail = result.problems.join('; ');
        continue;
      }
      resolved = result.resolved;
    }

    const user = users.get(person.email) ?? null;
    const membership = user ? members.find((m) => m.user_id === user.id) : null;
    const inFlight = provisions.find(
      (p) => String(p.email).toLowerCase() === person.email && IN_FLIGHT.includes(p.status),
    );

    if (membership) {
      if (membership.status !== 'active') {
        step.status = 'conflict';
        step.detail = `existing membership is ${membership.status}; re-adding is a deliberate act in Organization -> Staff`;
        continue;
      }
      if (membership.role !== member.role || membership.property_access_mode !== mode) {
        step.status = 'conflict';
        step.detail = `already a member as ${membership.role}/${membership.property_access_mode}; plan says ${member.role}/${mode}. The tool never changes an existing member's role or access mode`;
        continue;
      }
      if (mode === 'selected') {
        const { missing, differing } = await compareAccess(store, user.id, resolved);
        if (differing.length > 0) {
          step.warnings.push(
            `${differing.length} listed propert(ies) already granted with a different role; left unchanged`,
          );
        }
        if (missing.length > 0) {
          step.changes.push(`grant ${missing.length} listed propert(ies)`);
          step.detail = 'active member; adding listed property access only';
          if (!apply) {
            step.status = 'would-update';
            continue;
          }
          await store.insertPropertyAccess(
            missing.map((r) => ({
              property_id: r.propertyId,
              user_id: user.id,
              property_role: r.propertyRole,
              granted_by: holderUser.id,
            })),
          );
          await audit({
            org_id: orgId,
            action: 'provisioning.property_access_granted',
            entity_type: 'organization_members',
            entity_id: user.id,
            after: {
              properties: missing.map((r) => ({ id: r.propertyId, role: r.propertyRole })),
            },
          });
          step.status = 'updated';
          continue;
        }
      }
      step.status = 'unchanged';
      step.detail = `active member (${membership.role}, ${accessText})`;
      continue;
    }

    if (inFlight) {
      if (!(await provisionMatchesPlan(store, inFlight, member, resolved))) {
        step.status = 'conflict';
        step.detail = `an unactivated provision exists with different role/access (${inFlight.role}/${inFlight.property_access_mode}); revoke it in Organization -> Staff, then re-run`;
        continue;
      }
      step.status = 'unchanged';
      step.detail = `provision ${inFlight.id} is ${inFlight.status}; membership is created when they activate`;
      continue;
    }

    if (seatLimit !== null && billableStaff >= seatLimit) {
      step.status = 'blocked';
      step.detail = 'staff_seat_limit_reached: the current plan has no free staff seat';
      continue;
    }

    const established = Boolean(user?.emailConfirmedAt);
    if (established) {
      // Pre-check so an existing grant (any role) can never fail the insert halfway through.
      const { missing, differing } =
        mode === 'selected'
          ? await compareAccess(store, user.id, resolved)
          : { missing: [], differing: [] };
      step.changes.push(`active membership: role ${member.role}, ${accessText}`);
      if (missing.length > 0) step.changes.push(`grant ${missing.length} listed propert(ies)`);
      if (differing.length > 0) {
        step.warnings.push(
          `${differing.length} listed propert(ies) already granted with a different role; left unchanged`,
        );
      }
      step.detail =
        'established account: active immediately (same as Add staff member for an existing user)';
      if (!apply) {
        step.status = 'would-create';
        continue;
      }
      await store.insertMember({
        org_id: orgId,
        user_id: user.id,
        role: member.role,
        status: 'active',
        joined_at: now().toISOString(),
        invited_by: holderUser.id,
        property_access_mode: mode,
      });
      if (missing.length > 0) {
        await store.insertPropertyAccess(
          missing.map((r) => ({
            property_id: r.propertyId,
            user_id: user.id,
            property_role: r.propertyRole,
            granted_by: holderUser.id,
          })),
        );
      }
      await store.insertProvision({
        org_id: orgId,
        email: person.email,
        full_name: person.fullName,
        role: member.role,
        property_access_mode: mode,
        invited_by: holderUser.id,
        auth_user_id: user.id,
        status: 'activated',
        activated_at: now().toISOString(),
      });
      await audit({
        org_id: orgId,
        action: 'staff.provisioned_existing_user',
        entity_type: 'organization_members',
        entity_id: user.id,
        after: { role: member.role, propertyAccessMode: mode },
      });
      billableStaff += 1;
      members = [
        ...members,
        { user_id: user.id, role: member.role, status: 'active', property_access_mode: mode },
      ];
      step.status = 'created';
      continue;
    }

    step.changes.push(
      user
        ? 'reuse existing unconfirmed login'
        : 'create login (no password, unconfirmed, no email sent)',
      `pending staff provision: role ${member.role}, ${accessText}`,
    );
    step.detail = 'membership is created when they open their activation link and set a password';
    if (!apply) {
      step.status = 'would-create';
      continue;
    }
    let target = user;
    if (!target) {
      target = await store.createUnconfirmedUser(person.email);
      users.set(target.email, target);
    }
    const created = await store.insertProvision({
      org_id: orgId,
      email: person.email,
      full_name: person.fullName,
      role: member.role,
      property_access_mode: mode,
      invited_by: holderUser.id,
      auth_user_id: target.id,
      status: 'pending',
    });
    if (mode === 'selected') {
      try {
        await store.insertProvisionProperties(
          resolved.map((r) => ({
            provision_id: created.id,
            property_id: r.propertyId,
            property_role: r.propertyRole,
          })),
        );
      } catch (err) {
        // Same all-or-nothing outcome provision_staff_member() gets from its transaction.
        await store.deleteProvision(created.id);
        throw err;
      }
    }
    await audit({
      org_id: orgId,
      action: 'staff.provision_created',
      entity_type: 'organization_staff_provisions',
      entity_id: created.id,
      after: { email: person.email, role: member.role, propertyAccessMode: mode },
    });
    step.status = 'created';
  }

  // ------------------------------------------------------------------ utilities entitlement
  const utilStep = add(
    'utilities',
    'Smart Utilities entitlement (organizations.utilities_enabled)',
  );
  const wantUtilities = plan.utilities.enabled;
  if (wantUtilities === PENDING) {
    utilStep.status = 'blocked';
    utilStep.pending = ['utilities.enabled'];
    utilStep.detail = 'blocked by PENDING; utilities stay off';
  } else if (!orgUsable && !orgWillBeCreated) {
    utilStep.status = 'blocked';
    utilStep.detail = 'blocked: the organisation step did not complete';
  } else if (wantUtilities === false) {
    utilStep.status = 'unchanged';
    utilStep.detail = 'plan keeps utilities off; nothing to do';
    if (org?.utilities_enabled) {
      utilStep.warnings.push('utilities are ON in the database; the tool never switches them off');
    }
  } else if (orgWillBeCreated) {
    utilStep.status = 'would-update';
    utilStep.changes.push('set utilities_enabled = true');
  } else if (org.utilities_enabled) {
    utilStep.status = 'unchanged';
    utilStep.detail = 'utilities already enabled';
  } else if (!apply) {
    utilStep.status = 'would-update';
    utilStep.changes.push('set utilities_enabled = true');
  } else {
    await store.enableUtilities(orgId);
    await audit({
      org_id: orgId,
      action: 'organization.utilities_enabled',
      entity_type: 'organizations',
      entity_id: orgId,
      after: { utilities_enabled: true },
    });
    utilStep.status = 'updated';
    utilStep.detail = 'utilities_enabled set to true';
  }

  // ------------------------------------------------------------------ subscription (guarded no-op)
  const subStep = add('subscription', 'Subscription / plan (guarded no-op)');
  if (approved === PENDING) {
    subStep.status = 'blocked';
    subStep.pending = ['subscription.approved'];
    subStep.detail = 'blocked by PENDING; no subscription, plan, trial or payment change';
  } else {
    subStep.status = 'noop';
    subStep.detail =
      approved === true
        ? `approved (${plan.subscription.approvalReference}): this tool writes no subscription, trial or payment. A platform administrator records the arrangement in Platform Admin > Customers > the organisation > Approved offline arrangement (plan, end date, this reference)`
        : 'not approved: no subscription, plan, trial or payment change; a new organisation is gated until the principal completes billing setup';
    if (orgUsable) {
      const subscriptions = await store.countSubscriptions(orgId);
      subStep.detail += ` (organisation has ${subscriptions} subscription row(s))`;
      if (!org.commercial_setup_completed_at) {
        subStep.warnings.push(
          org.commercial_setup_required
            ? 'billing setup not complete: staff, properties and imports are refused until the principal completes it'
            : 'commercially active without a subscription: no plan limits apply until a plan is set; the principal is still routed to /organization/billing/setup on sign-in',
        );
      }
    }
  }

  return { steps, orgId, orgWillBeCreated };
}

async function compareAccess(store, userId, resolved) {
  const existing = await store.listPropertyAccess(
    userId,
    resolved.map((r) => r.propertyId),
  );
  const have = new Map(existing.map((row) => [row.property_id, row.property_role]));
  return {
    missing: resolved.filter((r) => !have.has(r.propertyId)),
    differing: resolved.filter(
      (r) => have.has(r.propertyId) && have.get(r.propertyId) !== r.propertyRole,
    ),
  };
}

/**
 * Separate, explicit step: issues activation links WITHOUT sending anything. Returns the links to
 * the caller, which writes them to a confidential file; they never enter the step report.
 */
export async function issueActivationLinks({ plan, store, now = () => new Date() }) {
  const { steps, add } = makeStepList();
  const ctx = planContext(plan);
  const links = [];
  const head = add('activation', 'Activation links (generated, never sent)');
  const appUrl = plan.activation.appUrl;
  const orgPending = organisationPending(plan, ctx);
  if (appUrl === PENDING || orgPending.length > 0) {
    head.status = 'blocked';
    head.pending = [...(appUrl === PENDING ? ['activation.appUrl'] : []), ...orgPending];
    head.detail = 'blocked by PENDING values; no links generated';
    return { steps, links, orgId: null };
  }
  const users = await store.loadUsersByEmail();
  const holderPerson = ctx.person(plan.accountHolder.personKey);
  const holderUser = users.get(holderPerson.email) ?? null;
  const resolution = await resolveOrganisation(plan, store, holderUser);
  if (resolution.kind !== 'existing') {
    head.status = 'blocked';
    head.detail =
      resolution.kind === 'create'
        ? 'the organisation has not been provisioned yet; run --apply first'
        : resolution.reason;
    return { steps, links, orgId: null };
  }
  const org = resolution.org;
  const members = await store.listMembers(org.id);
  const principal = verifyPrincipal(members, holderUser, resolution.via);
  if (!principal.ok || principal.needsPrincipal) {
    head.status = 'blocked';
    head.detail = principal.reason ?? 'the principal membership is missing; run --apply first';
    return { steps, links, orgId: org.id };
  }
  head.status = 'ok';
  head.detail = `organisation ${org.id}`;

  // Account holder: invite-type token, consumed by /auth/callback, then /reset-password sets it.
  const holderStep = add('activation:account-holder', `Account holder "${holderPerson.key}"`);
  if (holderUser.emailConfirmedAt) {
    holderStep.status = 'skipped';
    holderStep.detail = 'account already activated; they sign in normally';
  } else {
    const link = await store.generateInviteLink(holderPerson.email, `${appUrl}/reset-password`);
    links.push({
      personKey: holderPerson.key,
      kind: 'account_holder',
      email: holderPerson.email,
      url: `${appUrl}/auth/callback?token_hash=${encodeURIComponent(link.hashedToken)}&type=invite&next=${encodeURIComponent('/reset-password')}`,
    });
    holderStep.status = 'issued';
    holderStep.detail = 'link written to the links file';
  }

  const provisions = await store.listProvisions(org.id);
  const properties = await store.listActiveProperties(org.id);
  for (const [i, member] of plan.members.entries()) {
    const step = add(`activation:${member.personKey}`, `Staff member "${member.personKey}"`);
    const pending = memberPending(plan, ctx, member, i);
    if (pending.length > 0) {
      step.status = 'blocked';
      step.pending = pending;
      step.detail = 'blocked by PENDING values; no link';
      continue;
    }
    const person = ctx.person(member.personKey);
    const provision = provisions.find(
      (p) => String(p.email).toLowerCase() === person.email && IN_FLIGHT.includes(p.status),
    );
    if (!provision) {
      step.status = 'skipped';
      step.detail =
        'no unactivated provision (already active, or not provisioned yet: run --apply)';
      continue;
    }
    const user = users.get(person.email);
    if (user && members.some((m) => m.user_id === user.id)) {
      // activate_staff_provision() would overwrite that membership's role and access mode.
      step.status = 'conflict';
      step.detail =
        'this person already has a membership row in the organisation; activating the provision would overwrite it. Revoke the provision in Organization -> Staff';
      continue;
    }
    let resolved = [];
    if (member.propertyAccess.mode === 'selected') {
      const result = resolveProperties(member, properties);
      if (result.problems.length > 0) {
        step.status = 'conflict';
        step.detail = `the plan's properties do not resolve (${result.problems.join('; ')}); no link issued`;
        continue;
      }
      resolved = result.resolved;
    }
    if (!(await provisionMatchesPlan(store, provision, member, resolved))) {
      step.status = 'conflict';
      step.detail =
        'the provision no longer matches the plan (role, access mode or property list); no link issued. Revoke it in Organization -> Staff and re-run --apply';
      continue;
    }
    if (user?.emailConfirmedAt) {
      step.status = 'conflict';
      step.detail =
        'this email already has a confirmed account, so an invite link cannot be issued. Revoke the provision in Organization -> Staff; a re-run of --apply then adds them directly';
      continue;
    }
    let link;
    try {
      link = await store.generateInviteLink(person.email, `${appUrl}/staff/activate`);
    } catch (err) {
      await store.updateProvision(provision.id, { status: 'pending_send_failed' });
      step.status = 'error';
      step.detail = `link generation failed: ${err.message}`;
      continue;
    }
    const stillInFlight = await store.updateProvision(provision.id, {
      auth_user_id: link.userId,
      token_hash: link.hashedToken,
      status: 'awaiting_activation',
      // The app creates the provision and its link in one request, so its 7-day window starts
      // when the link exists. Restart it here for the same effective lifetime.
      expires_at: new Date(now().getTime() + PROVISION_TTL_MS).toISOString(),
      resend_count:
        provision.status === 'awaiting_activation'
          ? (provision.resend_count ?? 0) + 1
          : (provision.resend_count ?? 0),
    });
    if (!stillInFlight) {
      step.status = 'conflict';
      step.detail =
        'the provision was revoked or activated while its link was being issued; no link was written';
      continue;
    }
    links.push({
      personKey: person.key,
      kind: 'staff',
      email: person.email,
      provisionId: provision.id,
      url: `${appUrl}/staff/activate?token_hash=${encodeURIComponent(link.hashedToken)}&type=invite`,
    });
    step.status = 'issued';
    step.detail = 'link written to the links file';
  }
  return { steps, links, orgId: org.id };
}
