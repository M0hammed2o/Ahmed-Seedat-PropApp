import { maskEmail } from './guards.mjs';

// Human-readable report and the ordered in-app checklist. Nothing printed here may contain an
// email address or an activation link: the engine's step details carry person keys only, and links
// are returned separately and written to a confidential file by the CLI.

const STATUS_LABEL = {
  'would-create': 'WOULD CREATE',
  'would-update': 'WOULD UPDATE',
  created: 'CREATED',
  updated: 'UPDATED',
  unchanged: 'unchanged',
  blocked: 'BLOCKED',
  conflict: 'CONFLICT',
  deferred: 'DEFERRED',
  noop: 'no-op',
  issued: 'ISSUED',
  skipped: 'skipped',
  ok: 'ok',
  error: 'ERROR',
};

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Masks any email address that reaches terminal output (e.g. inside a database error). */
export function redact(text) {
  return String(text ?? '').replace(EMAIL_PATTERN, (match) => maskEmail(match));
}

export function summarise(steps) {
  const counts = {};
  for (const step of steps) counts[step.status] = (counts[step.status] ?? 0) + 1;
  return counts;
}

export function hasBlockers(steps) {
  return steps.some((s) => ['blocked', 'conflict', 'deferred', 'error'].includes(s.status));
}

/**
 * The parts of onboarding the tool deliberately does NOT drive. Every one of them runs through an
 * RPC that authorises on auth.uid() (a principal or an all-properties manager) and needs a human
 * decision the plan cannot carry; the tool would have to impersonate that person to call them.
 */
export function buildChecklist({ orgId } = {}) {
  const org = orgId ? ` (organisation ${orgId})` : '';
  return [
    `Account holder${org}: open the activation link (delivered personally, never by the tool), set a password on /reset-password, sign in at /login, accept the terms (/legal-consent) and complete the profile (/complete-account).`,
    'Commercial setup: until commercial_setup_completed_at is set (by a verified payment-method checkout, or by a platform administrator recording the approved offline arrangement in Platform Admin), the principal is routed to /organization/billing/setup on sign-in and staff, properties and imports are refused. This is a commercial decision; the tool never creates a subscription, trial or payment.',
    'Staff: each person opens their /staff/activate link, sets a password, accepts the terms and completes the profile; activation creates their membership (activate_staff_provision).',
    'Rental-schedule import (/imports/rental-schedule, principal or all-properties manager): upload the workbook, review every row disposition, stage it, then commit with the agreed create/link/skip decision per section. Result: properties, units, tenants and occupancies awaiting verification.',
    'Re-run this tool with --apply (new --confirm hash if the plan changed) so selected-property access given by label resolves now that the properties exist; then run --issue-activation-links for anyone newly provisioned.',
    'Pending occupancies: on each unit page (/properties/[id]/units/[unitId]) verify the occupancy awaiting verification, or end it.',
    'Billing without a signed lease: on the unit page use "Set up billing (no signed lease)" with the real billing start date; leave recurring rent off unless asked.',
    'Tenants: on /tenants/[id] check contact details; send a portal invitation only once the contact details are confirmed.',
    'Owners and shares: create each owner entity on /owners/new (company, trust or individual, as confirmed), then on /properties/[id] (Owners section) attach ownership shares only as confirmed.',
    'Opening balances (/accounting/cutover): create the cutover, link the import, "Add lines from the import" (all excluded by default), include verified figures only, second approval by the principal, then post. Never before the historical figures are confirmed.',
  ];
}

export function formatReport({
  mode,
  target,
  planSha256,
  provisioningKey,
  result,
  pendingPaths,
  extra = [],
}) {
  const lines = [];
  lines.push(`Organisation provisioning - ${mode}`);
  lines.push(`  plan key:     ${provisioningKey}`);
  lines.push(`  plan sha256:  ${planSha256}`);
  lines.push(`  target:       ${target ?? 'not consulted (no PROVISIONING_SUPABASE_URL)'}`);
  if (result?.orgId) lines.push(`  organisation: ${result.orgId}`);
  if (pendingPaths.length > 0) {
    lines.push('');
    lines.push(`PENDING values in the plan (${pendingPaths.length}):`);
    for (const path of pendingPaths) lines.push(`  - ${path}`);
  }
  if (result) {
    lines.push('');
    lines.push('Steps:');
    for (const step of result.steps) {
      lines.push(`  [${STATUS_LABEL[step.status] ?? step.status}] ${step.title}`);
      if (step.detail) lines.push(`      ${redact(step.detail)}`);
      for (const change of step.changes) lines.push(`      + ${change}`);
      for (const path of step.pending) lines.push(`      ! needs a decision: ${path}`);
      for (const warning of step.warnings) lines.push(`      ~ ${redact(warning)}`);
    }
    const counts = summarise(result.steps);
    lines.push('');
    lines.push(
      `Summary: ${Object.entries(counts)
        .map(([status, n]) => `${n} ${status}`)
        .join(', ')}`,
    );
  }
  for (const line of extra) lines.push(line);
  return lines.join('\n');
}

export function formatChecklist(orgId) {
  return [
    '',
    'In-app checklist (not automated; see docs/ORGANISATION_PROVISIONING.md for why):',
    ...buildChecklist({ orgId }).map((item, i) => `  ${i + 1}. ${item}`),
  ].join('\n');
}
