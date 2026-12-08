# Phase 0: security and production reliability (plan, 2026-11-01)

**Scope** is the owner's approval of 2026-11-01, and only that. The full Cemetery V2 roadmap
(`docs/cemetery-v2/`) stays intact and is not started.

**Branch:** `phase0/security-reliability`, from `audit/cemetery-v2` (`133521c`), which sits on production `main`
`fd250a2` plus docs and tests only.

**Rules for this phase:**

- Small commits, one per item.
- Every migration is tested on a disposable database first.
- No production database change, deployment or merge to `main` without the owner's approval of the test results.
- No existing customer data is altered.

**Read-only production facts this plan relies on** (queried 2026-11-01):

| Fact                                               | Value               |
| -------------------------------------------------- | ------------------- |
| Migration head                                     | `20260101000185`    |
| Organisations                                      | 17                  |
| Organisations with the cemetery module on          | 1 (the demo)        |
| Invoices                                           | 629                 |
| Voided invoices                                    | **0**               |
| Duplicate active rent invoices per (lease, period) | **0**               |
| Duplicate active rent journals                     | 0                   |
| `billing_events` rows                              | 1 (last 2026-08-29) |

So the new unique index can be built without touching data, and no historical void needs a correcting entry.

## 1. Organisation entitlement guard (TD-77)

**Problem:** the `organizations_update_manager_plus` policy plus the table-wide UPDATE grant let any manager or
principal change any column of their own organisation through the public API. That includes `cemetery_enabled`,
`utilities_enabled`, `status`, `trial_ends_at`, `overdue_since` and `trial_reminder_sent_at`.

Three SECURITY DEFINER system functions are also executable by `anon` and `authenticated`, though only the service
role should call them:

- `expire_trials_and_suspend_overdue()`
- `apply_due_scheduled_plan_changes()`
- `create_subscription_invoice_for_payment(uuid)`

**Change:**

- **Migration `20260101000186_organization_entitlement_guard.sql`:**
  - **Trigger.** A `BEFORE UPDATE` trigger on `organizations` with an **allow-list**: when the statement runs as
    `authenticated` or `anon`, only the self-service profile columns may change. Those are the 19 fields the
    settings form sends, the organisation's own owner-statement percentages (`management_fee_pct`,
    `maintenance_reserve_pct`) and `updated_at`. Anything else is refused with SQLSTATE 42501: billing state, module
    switches, `org_type`, `commercial_setup_*`, `id` and `created_at`.
    - Because it is an allow-list, a column added later (for example a new `*_enabled` switch) is protected by
      default.
    - The service role, SECURITY DEFINER functions (`activate_trial_after_payment`, the lifecycle sweep) and
      migrations are unaffected: their `current_user` is not `authenticated`.
  - **Grants.** Revoke EXECUTE on the three system functions from `public`, `anon` and `authenticated`, and grant it to
    `service_role`.
- **Rollback:** `supabase/rollback/20260101000186_down.sql` drops the trigger and function and restores the default
  EXECUTE grants.
- **Callers checked:**
  - Every app writer of these columns uses the service-role client:
    - `lib/billing.ts` (webhook, cancel, refund);
    - `lib/superAdmin.ts` `updateOrganizationStatus`;
    - `lib/systemJobs.ts` (trial reminder stamp, lifecycle sweep, plan changes);
    - `scripts/cemetery-demo/provision.demo.ts`.
  - The only user-client writer is `PATCH /api/v1/organizations/[orgId]`, which already sends only the allow-listed
    fields.
- **Tests:** new `supabase/tests/organization_entitlement_guard.test.sql`. It covers:
  - a manager and a principal refused on every protected column;
  - the profile fields still editable;
  - the service role and the definer path allowed;
  - another org still unreachable;
  - the three system functions not executable by `anon` or `authenticated`.

  The existing billing, lifecycle and onboarding pgTAP and vitest suites must stay green.

## 2. `main` CI (TD-78)

**Problem:**

- `ci.yml` `verify` fails at `format:check` (478 files on 2026-11-01). Lint, typecheck, test, build, secret scan and
  `pnpm audit` never run.
- Even if formatting passed, `pnpm test` runs the admin vitest suite, which is mostly integration tests against a local
  Supabase, and the `verify` job has no Supabase.

**Change:**

1. **Format-only commit:** `pnpm format` (Prettier, the repo's own config). No behaviour change; checked by typecheck,
   lint, build and tests afterwards.
2. **`.github/workflows/ci.yml`:**
   - `verify`: format, lint, typecheck, production build, secret scan, audit.
   - `database-and-tests` (replaces `pgtap`): `supabase start`, `db reset`, pgTAP, then `pnpm test` against that stack.
   - Nothing is skipped or marked `continue-on-error`.
3. **`.github/workflows/staging-verify.yml`:** add the format check now that it can pass.
4. Fix whatever lint, typecheck or test failures surface. Each fix is named in the report; none is suppressed.

## 3. Financial integrity (TD-79 in part, TD-80)

**3a. Voiding an invoice.**

- **Problem:** `void_invoice` only stamps `voided_at`. The income journal stays in the books, and the rent schedule
  stays `invoiced`.
- **Fix:** it now posts a reversing entry for the invoice's open journal through the existing `reverse_journal_entry`
  logic, and returns the rent schedule to `pending` so it can be re-invoiced. Both happen in the same transaction as
  the void.

**3b. Duplicate rent invoices.**

- **Problem:** `invoice_rent_schedule` reads the schedule without a lock, so two concurrent calls can both create an
  invoice and a journal.
- **Fix:**
  - lock the schedule row with `FOR UPDATE`;
  - add the partial unique index `invoices_one_active_rent_invoice` on `(lease_id, period) WHERE source =
'rent_schedule' AND voided_at IS NULL`. Zero duplicates exist in production, so it builds without data changes.

**3c. PayFast webhook.**

- **Problem:** the event row is inserted before processing. If processing fails, PayFast's retry hits the unique key
  and returns "already processed", so the payment is lost. Most intermediate writes also ignore their `error` result.
- **Fix:**
  - Events get a processing state:
    - `processed_at` becomes null until processing succeeds;
    - new columns `processing_started_at`, `processing_attempts` and `last_error_code`.
  - A delivery claims the event; a stale claim expires after 5 minutes.
  - On success the event is marked processed.
  - On failure it records a short error code, releases the claim and returns an error, so PayFast retries and the retry
    reprocesses.
  - Concurrent duplicate deliveries cannot both process.
  - Recurring-charge rows record `subscription_payments.provider_event_id` (unique), so a retry reuses the row instead
    of inserting a second charge.
  - Entitlement writes now fail loudly.
  - The existing event row in production keeps its `processed_at` and is treated as processed.

**Migrations and files:**

- **`20260101000187_invoice_void_reversal_and_rent_invoice_lock.sql`:** 3a and 3b.
- **`20260101000188_billing_event_processing_state.sql`:** 3c.
- **Rollback scripts** for both.
- **App:** `lib/billing.ts` (`processBillingWebhookEvent`) and `app/api/v1/billing/webhook/route.ts` (error status so
  PayFast retries).

**Tests:**

- A new pgTAP file `invoice_void_reversal_and_duplicate_guard.test.sql` covers:
  - the void posts a balanced reversal, and the net 1100/4000 for that invoice is zero;
  - the schedule returns to `pending` and can be re-invoiced;
  - voiding with active payments is still refused;
  - a second invoice for the same schedule is refused, both through the function and through a direct insert.
- `lib/__tests__/billing.test.ts` gets cases for:
  - failure then retry;
  - a duplicate delivery after success;
  - a concurrent delivery;
  - a recurring-charge retry that doesn't duplicate.
- A vitest concurrency test for two simultaneous `invoice_rent_schedule` calls.
- Existing accounting pgTAP files stay unchanged unless one asserts the old, defective behaviour. Any such case is
  named.

## 4. Cemetery reservation expiry (TD-83)

**Problem:** `cemetery_sites.reserved_until` is never acted on. In the production demo, A-030 and B-035 are still
reserved after their dates.

**Rules** (no automatic resale of anything occupied; no assumed fixed-term expiry):

- A reservation **without** `reserved_until` never expires.
- A reservation whose `reserved_until` has passed (SAST date) is **released by the daily job**, logged as a
  `reservation_expired` site event (with the date it was reserved until) and audited.
- **Protected exceptions**, which the job never releases. Instead it reports them as "expired, held":
  - a reservation with an **expiry hold** (manager+, reason required; for example "family awaiting estate funds");
  - a site with **any burial recorded** (occupied).
- A manager can **extend** a reservation (new date, reason required) before or after it lapses, as long as it is still
  reserved. The extension is logged as a `reservation_extended` event.
- **Visibility:** the site page shows "Reservation ends …", "Expired, held" or "Expires in N days". The cemetery
  overview lists reservations that expire within 14 days, plus expired held ones.

**Changes:**

- **Migration `20260101000189_cemetery_reservation_expiry.sql`:**
  - adds `cemetery_sites.reservation_hold_reason`;
  - extends the site-event types;
  - updates the logging trigger;
  - adds a trigger that clears the hold when a site stops being reserved;
  - adds `cemetery_extend_reservation`, `cemetery_set_reservation_hold` and `cemetery_expire_reservations` (service
    role only, `SKIP LOCKED`, idempotent);
  - includes `reserved_until` in the site audit.
- **Rollback script** for 189.
- **App:**
  - `lib/systemJobs.ts` (`runCemeteryReservationExpiryJob`);
  - `app/api/v1/system/daily-jobs/route.ts` (new job);
  - `app/api/v1/cemetery/sites/[id]/reservation/route.ts` (extend and hold);
  - `components/cemetery/SiteActions.tsx`;
  - the site page;
  - the cemetery overview;
  - `lib/cemetery/terms.ts` and `lib/cemetery/schemas.ts`.
- **Tests:**
  - new pgTAP `cemetery_reservation_expiry.test.sql`, covering expiry, hold, occupied, open-ended, extension,
    idempotency, roles and cross-org isolation;
  - a vitest test for the job;
  - the e2e cemetery spec extended (extend and hold).
- **Demo:** the seeder's idempotency is re-checked after the job runs. The effect on the production demo is reported
  before any deploy.

## 5. Health, error tracking and rate limiting (TD-82 in part)

- **Health:** `GET /api/health` returns 200 with a database round trip, or 503. It returns no secrets or versions and
  is never cached.
- **Uptime:**
  - `.github/workflows/uptime.yml` checks production `/api/health` every 15 minutes. The repo is public, so Actions
    minutes are free. It runs only once merged to `main`.
  - Render's health-check path is a dashboard setting for the owner.
- **Error tracking.** Self-hosted, no new vendor, R0:
  - **Migration `20260101000190_app_error_events.sql`:**
    - `app_error_events`, grouped by fingerprint with count, first and last seen, route, digest, and a redacted
      message and stack;
    - `record_app_error()` and `health_check()`.
    - All of it is service-role only; no org member can read it.
  - **App:**
    - `instrumentation.ts` `onRequestError` and `lib/errorTracking.ts`: a structured log line plus a database
      record;
    - an optional e-mail alert on a new fingerprint (`ERROR_ALERT_EMAIL`, throttled);
    - wired into the PayFast webhook and daily-job failures;
    - a read-only list on the existing Platform Admin "System" page.
- **Rate limiting:**
  - `lib/rateLimit.ts` gains a fail-closed mode: a limiter error returns 503 instead of letting the request through.
    It is used for unauthenticated public routes.
  - Limits are added to all five `apply/[token]` routes, per IP and per token, with a stricter limit for OCR
    extraction.
  - The unauthenticated auth and invitation routes switch to fail-closed.
  - Signed webhooks keep fail-open, since the provider retries.
- **Tests:**
  - vitest for the limiter (429 over the limit, 503 on limiter failure), an apply route over the limit, the health
    route, and error fingerprinting and redaction;
  - pgTAP for the privileges on the new table and functions.

## 6. Verification

1. **Disposable fresh stack** (`propvault_p0`, separate containers and ports):
   - migrations 001→190 from scratch;
   - the full pgTAP suite;
   - the full vitest suite;
   - the demo year provisioned twice (idempotency), the expiry job run, then provisioned again;
   - the cemetery e2e specs.

   Lint, typecheck, format and build run in a Linux Node 22 container (CI parity).

2. **Rehearsal on the production-data copy:** a separate database cloned from the local copy. Migrations 186–190 are
   applied with an existing-data fingerprint taken before and after, and the clone is dropped afterwards.
3. **Production, read-only:** health and the demo login checked before anything is deployed. Post-deploy checks run
   only after the owner approves the deployment.

**Not done without approval:**

- pushing this branch (the repository is **public**, and the branch describes the vulnerabilities it fixes);
- opening a PR;
- merging to `main`;
- applying 186–190 to production;
- changing Render or GitHub settings.
