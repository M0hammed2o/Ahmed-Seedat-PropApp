# Security hardening — SEC-02 to SEC-05 (2026-11-22)

Branch `feature/whatsapp-ai-assistant` (worktree `PropValt-cemetery`). Migration
`supabase/migrations/20260101000220_security_hardening.sql`, rollback
`supabase/rollback/20260101000220_down.sql`. **Not deployed.** All evidence below is from the local
disposable `p0` database (Supabase local stack, migrations through 221). Production was not
touched or queried.

Regression tests:

- `supabase/tests/security_hardening_220.test.sql` (30 checks);
- `supabase/tests/function_privileges_allowlist.test.sql` (17 checks);
- `apps/admin/lib/__tests__/rateLimit.test.ts` (5 tests).

"Red before" means the test failed on p0 at head 219, before 220 was applied.

## Summary

| ID      | Severity        | What could happen                                                                                                                                                                                                                                            | Status (local)                          |
| ------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| SEC-02  | **High**        | Staff limited to some properties could read every property's rent, payments, invoices, budgets and ownership, and record or reverse payments on any property's invoices. **Any org's accountant could overwrite another org's budgets and recurring costs.** | Fixed, red→green                        |
| SEC-03  | Medium          | Anyone with the public key could exhaust another user's rate-limit bucket (lock them out of sign-in, AI, phone verification).                                                                                                                                | Fixed, red→green                        |
| SEC-04  | Medium          | A tenant could change their own name, status, ID number or organisation through the database API.                                                                                                                                                            | Fixed, red→green                        |
| SEC-05  | Medium–**High** | 195 functions were callable with the public key, including 2 that returned **every organisation's** compliance requirements, 1 that expired any org's checkouts, and 1 that wrote forged audit entries into any org's audit log.                             | Fixed, red→green; allow-list test added |
| SEC-02b | Medium          | Any org member (viewer+) could read every stored WhatsApp message, including assistant replies with tenant balances.                                                                                                                                         | Fixed in 221 (managers only)            |

## SEC-02 — property-level isolation of financial data

**Root cause.** Property isolation was introduced by migrations 064–070, extended by 084 and 101,
using `has_property_access()`. The money tables were never included. Their RLS policies and the
security-definer functions that act on them checked only the organisation role.

Members in `property_access_mode = 'selected'` exist to see only some properties. They could
still:

- read `invoices`, `invoice_payments`, `rent_schedules`, `property_budgets`, `payments`, `bills`,
  `recurring_property_costs`, `trust_ledgers`, `lease_tenants`, `property_owners` and
  `property_ownership_history` for every property;
- get org-wide totals from `owner_portfolio_financial_summary`, and any property's figures from
  `owner_financial_summary` and `budget_vs_actual`;
- call `record_invoice_payment`, `reverse_invoice_payment`, `void_invoice`, `issue_manual_invoice`,
  `mark_invoice_emailed`, `link_bank_transaction_to_invoice_payment`, `set_monthly_budget` and
  `distribute_annual_budget` for any property in the org, and `create_tenant_invitation` for any
  tenant;
- update `payment_reports` and `cash_receipts` of any property.

**Cross-organisation defect found during this work.** `set_monthly_budget(p_org_id, p_property_id,
…)` checked the caller's role in `p_org_id` but never that the property belongs to that org. Its
upsert is keyed on `(property_id, month)`, so an accountant of org B could overwrite org A's budget
row by passing B's org id and A's property id. `set_recurring_property_cost` had the same flaw: its
"retire the current cost" step updates rows by `property_id` alone.

- **Exploitability.** It needs a signed-in member account, plus the target property's UUID for the
  write paths. UUIDs are not guessable, but they appear in URLs, exports and shared screenshots.
  The read paths need no UUID: a plain PostgREST `select` on `invoices` returned every property's
  rows.
- **Red before:** the restricted viewer saw 2 invoices, rent schedules and budgets instead of 1.
  Portfolio totals were 3000 instead of 1000. A P2 payment was accepted. The org B principal
  changed org A's budget, and retired org A's recurring cost.

**Fix (220).**

- **New helpers:** `lease_property_id`, `has_lease_property_access`, `has_property_finance_write`
  (accountant or owner property role, the same rule as the existing expenses policy),
  `has_lease_finance_write`, and `has_property_operations_write` (property manager or owner).
- **Reads** need any `property_access` row on the property. **Money writes** need finance access.
  **Agent writes** (rent schedules, bills, legacy payments, lease tenants) need operations access.
- The portfolio summary sums only accessible properties, and the property-level functions raise
  `42501`.
- `set_monthly_budget` and `set_recurring_property_cost` now require the property to belong to
  `p_org_id`.
- **Unchanged behaviour:** members in mode `all` are automatically granted `administrator` on every
  property (084), so nothing changes for them. Tenant self-service policies are untouched.
- **Behaviour change to communicate:** a "selected" accountant now needs the `accountant` (or
  `owner`) property role on a property to record payments there. A `read_only` grant is no longer
  enough.

**SEC-02b (221).** `whatsapp_messages` was readable by any viewer, and stored assistant replies
contain balances. Policy is now `has_org_role(org_id,'manager')`. Staff read conversations through
the property-scoped `tenant_conversation_messages`.

**Not changed:**

- `announcements`, `bank_transactions`, `utility_responsibility_settings`,
  `property_expected_categories` and `tenant_invitations` remain org-scoped. They are org-level by
  design, or carry nullable property links. Listed as follow-up TD-91.
- Other app code was not re-audited (OPS-01 remains open): dashboard and accounting reads still
  run through the user's own RLS client, so they inherit this fix.

## SEC-03 — rate limiter callable with the public key

- **Root cause.** `check_rate_limit(bucket, limit, window)` is a definer function, EXECUTE-able by
  `anon` through migration 024's default privileges. A caller chooses any bucket key, for example
  `ai-message:<victim uid>`.
- **Exploitability.** It needs only the public anon key, which ships in every web and app build,
  and a victim's user id or e-mail address. The effect is denial of service against one user.
- **Fix.** `rateLimitOrRespond()` (`apps/admin/lib/rateLimit.ts`) no longer accepts a client: it
  always uses the service-role client, so TypeScript now rejects a caller that passes one. All 38
  call sites were updated. A test seam (`options.client`) exists for unit tests only. Then 220
  revokes EXECUTE from `public`, `anon` and `authenticated`.
- **Tests.**
  - pgTAP checks 20–22: anon and authenticated cannot execute it; service_role can.
  - Vitest: "uses the service-role client when no client is injected".

## SEC-04 — tenant self-update

- **Root cause.** The policy `tenants_update_self` (056) is
  `using (user_id = auth.uid()) with check (user_id = auth.uid())`. No column restriction existed.
  The portal route writes only `email` and `phone`, but PostgREST accepts any column.
- **Exploitability.** A signed-in tenant could rename themselves, set `status = 'expired'`, change
  `id_number_ref`, or move their row to another organisation by setting `org_id`. All four
  succeeded on p0 at head 219 (red checks 25–27 and 30).
- **Fix.** A `before update` trigger, `guard_tenant_self_update()`. When the caller is the tenant
  on the row and is not also staff with property-manager access, the row compared as JSON (minus
  `email`, `phone`, `updated_at`) must be unchanged, or the update raises `42501`. A column added
  later is denied by default. Staff and the service role are unaffected.
- **Test change.** `tenants_isolation.test.sql` checks 8–9 asserted that a tenant _can_ change
  `full_name`. That was the vulnerability, so the test now edits `phone`. The refusal of the other
  columns is asserted in `security_hardening_220.test.sql` (checks 25–28).

## SEC-05 — functions callable with the public key

**Root cause.** Migration 024 and Supabase's default ACL grant EXECUTE on every new function in
`public` to `anon`, and PostgreSQL grants it to `PUBLIC` by default. Before 220, 195 functions
outside extensions were EXECUTE-able by `anon`: 95 security-definer, 63 trigger and 37 invoker
functions.

**Triage (p0 catalog plus source review).**

| Group                   | Count                    | Finding                                                                                                                                                                                | Action                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unguarded job functions | 3                        | `compliance_requirements_due_soon`, `compliance_requirements_overdue_unreminded` (**cross-org read of compliance requirements**), `expire_stale_subscription_checkouts` (state change) | Service role only                                                                                                                                                                                                                                                                                      |
| Audit writer            | 1                        | `write_lifecycle_audit_event`: no checks, **forged audit rows in any org**                                                                                                             | For client roles (`anon`/`authenticated`): the caller must belong to the org (member, tenant or owner) and may name only themselves as actor. The service role and direct database sessions are trusted. `anon` revoked; `authenticated` kept, because invoker business functions call it as the user. |
| Count leaks             | 2                        | `get_property_deletion_blockers` / `get_unit_deletion_blockers` revealed counts for any id                                                                                             | Property access required                                                                                                                                                                                                                                                                               |
| Org/property mismatch   | 2                        | `set_monthly_budget`, `set_recurring_property_cost` (see SEC-02)                                                                                                                       | Fixed                                                                                                                                                                                                                                                                                                  |
| Trigger functions       | 63                       | Not meant to be called directly                                                                                                                                                        | EXECUTE revoked from anon and authenticated (triggers still fire)                                                                                                                                                                                                                                      |
| Guarded user RPCs       | ~90 definer + 37 invoker | Check `auth.uid()` / `has_org_role` internally; fail for anon, but anon never needs them                                                                                               | EXECUTE revoked from anon and PUBLIC; authenticated keeps exactly what it had                                                                                                                                                                                                                          |
| RLS predicates          | 20                       | `has_org_role`, `has_property_access`, `caller_tenant_ids`, … Evaluated while anon queries a table; all key on `auth.uid()` and return false for anon                                  | Kept. `available_staff_seats` and `available_owner_slots` reveal a free-slot count for an org id: accepted, low.                                                                                                                                                                                       |
| Public token endpoints  | 5                        | Apply page, tenant invitation page                                                                                                                                                     | Kept                                                                                                                                                                                                                                                                                                   |

**Fail-closed default.** `alter default privileges for role postgres revoke execute on functions
from public` (global), and `… in schema public revoke … from anon`. New functions are therefore
EXECUTE-able by `authenticated` and `service_role` only. Every migration creates functions in
`public` (verified: 533 of 533).

**Regression guard.** `function_privileges_allowlist.test.sql` fails if any function outside the
explicit allow-list is EXECUTE-able by `anon`, or if any trigger function is directly executable.
It also checks that a freshly created function is closed to `anon`.

**Fixture change.** Two cemetery test files create helper functions in `pg_temp` and call them as
`authenticated`. They now grant EXECUTE on those helpers explicitly, which the new default no
longer does.

**After 220:** 25 non-extension functions are EXECUTE-able by `anon`, all on the allow-list. The
rollback restores the previous 195 exactly; verified by running it inside a rolled-back
transaction.

## Production exposure

- **Derived:** production (head 185) has all of the above except what 217 already fixed locally.
  Nothing has been deployed.
- The repository is public. These fixes stay unpushed until production is patched (see
  `docs/PILOT_ROLLOUT_PLAN.md`).
