# Organisation provisioning tool

`apps/admin/scripts/provisioning/provision-organisation.mjs` sets up a client organisation from a
reviewed JSON plan: the organisation, its account holder (principal), staff members, property
access and the Smart Utilities switch. It is **dry-run by default**, idempotent, never sends email,
never creates a subscription or payment, and refuses any target except a local stack unless it is
explicitly confirmed for production.

Real client plans live outside the repository (confidential client folder). The repository holds
only the fictional example `apps/admin/scripts/provisioning/examples/fictional.plan.json`.

## Commands

```bash
# Environment. These are NOT the app's variable names, and the tool never reads a .env file.
export PROVISIONING_SUPABASE_URL=http://127.0.0.1:54321        # local stack
export PROVISIONING_SERVICE_ROLE_KEY=...                      # that stack's service-role key

node apps/admin/scripts/provisioning/provision-organisation.mjs --plan <plan.json>
#   dry-run: prints what would be created/changed, what is blocked by PENDING, and the plan SHA-256.
#   Without PROVISIONING_SUPABASE_URL it only validates the plan.

node apps/admin/scripts/provisioning/provision-organisation.mjs --plan <plan.json> --apply --confirm <sha256>

node apps/admin/scripts/provisioning/provision-organisation.mjs --plan <plan.json> \
  --issue-activation-links --confirm <sha256> [--links-out <file outside the repo>]
```

Options: `--audit-log <file>` (default `<plan dir>/audit/<key>.audit.jsonl`), `--json`,
`--production` (see below), `--help`.

Exit codes: `0` done with nothing blocked, `3` done but some steps are blocked, deferred or
conflicting (see the report), `1` refused or failed, `2` invalid plan or arguments.

### Production

A target that is not `localhost`/`127.0.0.1`/`[::1]` is refused unless **both** `--production` is
passed **and** `PROVISIONING_PRODUCTION_CONFIRM` equals the SHA-256 of the exact plan file. Every
mutating mode also needs `--confirm <sha256>`. Editing the plan changes the hash, so a reviewed
dry-run cannot be followed by a different apply. Production provisioning is an irreversible external
action: it needs explicit owner approval, a verified backup and the production deployment it depends
on.

## Plan schema (version 1)

Unknown keys are rejected. The literal string `"PENDING"` is accepted for every undecided value and
blocks only the steps that depend on it; those steps are reported and nothing is created for them.

- `schemaVersion`: `1`.
- `provisioningKey`: stable identifier (`a-z0-9-`, 3-64). The organisation's id is derived from it
  (UUID v5), so re-runs and interrupted runs find the same organisation.
- `organisation.legalName`, `tradingName`, `orgType` (`owner_managed` or `agency`).
- `organisation.existingOrgId` (optional): bind to an organisation that already exists, for example
  one created by self-service sign-up. Its legal name must match and the account holder must already
  be its principal.
- `organisation.allowSecondOrganisationForHolder` (optional, default false): a new organisation is
  refused while the account holder is already the principal of another one, because that usually
  means the organisation exists under a slightly different name.
- `people[]`: `key`, `fullName`, `email`, `mailboxOwnershipConfirmed` (`true` only once the mailbox is
  confirmed to be used by that person alone), optional `notes`.
- `accountHolder.personKey`: the person who becomes the **principal** (account owner). Optional
  `candidates` for documentation.
- `members[]`: `personKey`, `role` (`manager`, `agent`, `accountant`, `viewer`; never `principal`) and
  `propertyAccess`, either `{"mode":"all"}` or `{"mode":"selected","properties":[...]}` where each
  property object has `label` or `propertyId`, plus `propertyRole` (`administrator`,
  `property_manager`, `accountant`, `maintenance_manager` or `read_only`). The account holder may
  not also be listed here.
- `utilities.enabled`: `true` switches `organizations.utilities_enabled` on; `false` leaves it alone
  (the tool never switches it off).
- `subscription.approved` and `approvalReference`: the commercial decision; see the organisation
  and subscription steps below.
- `activation.appUrl`: bare origin used to build activation links (https unless localhost).
- `notes[]`: free text.

"Administrator" in the business sense is `role: "manager"` with `{"mode":"all"}`: the triggers from
migration 084 give such a member the `administrator` property role on every current and future
property. A manager cannot manage staff or the plan; that is principal-only (migration 125).

## What each step does (and the app code it mirrors)

1. **Organisation** (mirrors `create_organization()`, migration 117). Resolution order:
   `existingOrgId`, then the id derived from `provisioningKey`. If neither exists, no organisation
   has the same legal name and the account holder runs no other organisation, the tool creates the
   account holder's login if missing, inserts the organisation with the derived id, adds the active
   `principal` membership, seeds the chart of accounts and records an audit event. A second
   concurrent run fails on the primary key; an interrupted run is completed by the next run.
   - `subscription.approved: false`: the organisation is **gated exactly like a self-service
     sign-up** (`commercial_setup_required = true`). The principal must complete billing setup in
     the app before staff, properties or imports work, and the tool's staff step stays blocked
     (`org_not_commercially_active`) until then.
   - `subscription.approved: true` with a reference: since 2026-12-08 (TD-112) the organisation is
     **also created gated**. A platform administrator then records the approved arrangement in
     Platform Admin (customer page, _Approved offline arrangement_: plan, end date, this reference),
     which completes commercial setup, applies the plan's limits and expires on the end date
     (migration 244). Re-run the tool afterwards to create the staff.
   - `PENDING`: creating a new organisation is blocked.
   - A same-named organisation, a different principal, or a holder who already runs another
     organisation is a **conflict**; nothing is changed.
2. **Staff members** (mirrors `provision_staff_member()` in migration 125 and
   `lib/staffProvisioning.ts`):
   - no confirmed account: a login is created (no password, unconfirmed; GoTrue's admin create sends
     nothing), plus a `pending` `organization_staff_provisions` row (and
     `organization_staff_provision_properties` for selected access). **No membership** exists until
     the person activates; `activate_staff_provision()` then creates it.
   - an established (email-confirmed) account: active membership immediately, `property_access`
     rows for the listed properties it does not already hold, an `activated` provisions row, as the
     app does for existing users.
   - selected access by `label` resolves against active property nicknames in the organisation
     (exact match). Until every listed property exists the member is **deferred**. Run the tool
     again after the import has created the properties.
   - an existing member or unactivated provision that differs from the plan (role, access mode or
     property list) is a **conflict**: the tool never changes an existing role, access mode or
     principal, and never revokes access.
   - staff seat limits and the commercial-setup refusal are applied as the RPC applies them.
3. **Utilities**: `utilities_enabled = true` only when `utilities.enabled` is `true` (the migration
   182 convention, with an audit event).
4. **Subscription**: never writes a subscription, plan, trial or payment row. There is no
   non-payment admin action that creates a subscription: the Platform Admin plan route changes an
   existing subscription, and creation is a PayFast checkout.
5. **Activation links** (`--issue-activation-links`, a separate run): for every person still to
   activate, `auth.admin.generateLink({ type: 'invite' })` (returns a token, sends nothing). A link is
   issued only when the unactivated provision still matches the plan exactly (same matching function
   as the apply step) and the person has no membership row in the organisation. Staff get the app's
   own `/staff/activate?token_hash=…&type=invite` link and their provision moves to
   `awaiting_activation` (as `sendActivationLink()` does, without the email). The account holder gets
   `/auth/callback?token_hash=…&type=invite&next=/reset-password`. Links go only to a new file outside
   the repository; the terminal shows a count.

## What stays in the app, and why

The rental-schedule import (`stage_rental_schedule_import`, `commit_rental_schedule_import`),
occupancy verification, billing without a signed lease, tenant invitations, owner entities and
shares, and the accounting cutover (`create_accounting_cutover`, `set_accounting_cutover_lines`,
four-eyes approval) all authorise on `auth.uid()` as a principal or all-properties manager and each
needs a human decision (row dispositions, verified figures, a second approver). The tool could only
call them by holding that person's session, which means knowing their password or forging their
token. It does neither. The dry-run and apply reports print the ordered in-app checklist instead
(`buildChecklist()` in `lib/report.mjs`).

## Guarantees and where they are enforced

- **Local only unless confirmed for production**: `assertTargetAllowed()` in `lib/guards.mjs`,
  called before any client exists.
- **Confirmed plan only**: `assertConfirmHash()` in `lib/guards.mjs`; the hash covers the exact bytes
  parsed (`parsePlan()` in `lib/plan.mjs`).
- **No email**: `createGuardedClient()` in `lib/guards.mjs`. Every email-capable GoTrue method throws;
  `createUser` refuses passwords and pre-confirmation; `generateLink` is invite-only and available
  only in the links step; edge functions are not exposed.
- **No charge, no subscription**: `TABLE_POLICY` and `ORGANIZATION_*_COLUMNS` in `lib/guards.mjs`.
  Billing tables are unreachable or read-only; organisation updates may only touch
  `utilities_enabled`; on insert, `commercial_setup_required` may only be sent as `true` (gating).
- **Dry-run changes nothing**: the dry-run client is read-only (`readOnly` in `createGuardedClient`).
- **No uncertain access**: PENDING blocking, exact property resolution and `provisionMatchesPlan()`
  in `lib/engine.mjs`; existing roles are never changed.
- **Links and personal data stay confidential**: `assertOutsideRepository()` refuses links/audit
  files inside a checkout (also through junctions/symlinks); reports mask emails; the links file is
  created with `flag: 'wx'`.

## Tests

```bash
cd apps/admin
npx vitest run scripts/provisioning                       # unit tests (no database)

# Integration (local stack only; skipped unless both variables are set):
PROVISIONING_TEST_SUPABASE_URL=http://127.0.0.1:54321 \
PROVISIONING_TEST_SERVICE_ROLE_KEY=<local service-role key> \
PROVISIONING_TEST_MAILPIT_URL=http://127.0.0.1:54324 \
  npx vitest run scripts/provisioning/__tests__/provisioning.integration.test.mjs
```

The integration test drives the real CLI with a fictional plan: dry-run, apply, apply after a
property appears, apply again (unchanged), issue links, then consumes the links with the app's own
`verifyOtp` + `activate_staff_provision()` and checks memberships and `property_access`. It leaves
its fictional rows in the (disposable) local database.

## Known limitations

- Writes go through PostgREST one call at a time, not one transaction. The derived organisation id,
  per-step idempotency and a compensating delete for a half-written provision make re-running safe;
  a failure after an established member's membership insert can leave that member without the
  informational `activated` provisions row.
- "Established account" is decided by `email_confirmed_at`; the Admin API does not expose whether a
  password is set, which the RPC checks. An unconfirmed account always goes through activation. A
  confirmed account without a password (for example an invite opened but never finished) is added
  directly and signs in through password reset.
- Logins are created at `--apply` (the app creates them when it generates the link). They have no
  password, so they cannot be used until the link step.
- Audit rows written by the tool have actor `system` and no user (the RPC records the principal).
- The same-name check compares trimmed names case-insensitively, but the server-side pre-filter
  does not trim, so an existing organisation stored with leading/trailing spaces in its legal name
  is not detected (the "holder already runs an organisation" check still catches it when the
  account holder is its principal).
- Activation links expire with the project's email OTP expiry; issue them just before delivery. If
  writing the links file fails after tokens were issued, run the links step again.
- The principal is routed to `/organization/billing/setup` until commercial setup completes: by a
  payment-method checkout, or by the Platform Admin _Approved offline arrangement_ action (TD-112,
  migration 244), which is audited and has an end date.
- The staff "Resend" route does not extend `expires_at`, so an app-issued provision cannot be
  activated more than 7 days after creation even after a resend. The tool's link step restarts the
  7-day window itself (and so also revives an expired, unactivated provision). App fix suggested;
  not changed here.
