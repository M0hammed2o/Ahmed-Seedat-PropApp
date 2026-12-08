# Production deployment readiness: migrations 186–232, addendum 233–241 (prepared 2026-11-23, updated 2026-12-06)

**Status: NOT approved, NOT deployed.** Nothing here has been run against production. The steps are
for the owner to approve and an operator to carry out.

**Details:**

- **Per-migration compatibility:** `docs/MIGRATION_COMPATIBILITY_186_222.md` (rows to 232).
- **Credentials and pilot:** `docs/PILOT_ROLLOUT_PLAN.md`.
- **Access model and decisions waiting for you:** `docs/SECURITY_ACCESS_MODEL.md`.

## Addendum 2026-12-06: migrations 233–243 (branch `feature/property-groups-onboarding`)

Built on top of 232 and **not** part of the 186–232 approval above. **Production head re-checked
2026-12-06 (read-only): 185.** `origin/main` is `b79eac0`, one commit (demo simulator only) that this
branch does not contain yet; merging it is conflict-free (`git merge-tree`, 2026-12-06).

**Order when approved together with 186–232:** apply 186 → 221, 223 → 243 in one push, deploy the
application, smoke-test, then apply 222 (unchanged rule). None of 233–241 depends on 222. The new
screens (rental agreements, opening balances, ownership filters) need 238–243 in the database
before the new application build serves traffic; the old build keeps working against 243 (new
columns have defaults, new guards only refuse writes the old build never makes — checked per item
below).

| Migration | What it changes in existing objects                                                                                                                                                                                                                                                                    | Old build after DB change                                                                                                                                                                              | Rollback                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| 233       | replaces `sync_unit_status_from_lease`, `archive_unit`; new occupancy tables (empty)                                                                                                                                                                                                                   | unchanged behaviour                                                                                                                                                                                    | `233_down.sql` (drops occupancy data)                                          |
| 234       | new import tables/functions                                                                                                                                                                                                                                                                            | unaffected                                                                                                                                                                                             | `234_down.sql`                                                                 |
| 235       | replaces `assistant_action_decide` (property scope)                                                                                                                                                                                                                                                    | stricter approval only                                                                                                                                                                                 | `235_down.sql`                                                                 |
| 236/237   | redacted occupancy/import audit; occupancy-aware tenant scope; revert reference checks                                                                                                                                                                                                                 | unaffected                                                                                                                                                                                             | `236_down.sql`, `237_down.sql`                                                 |
| 238       | `leases` gains agreement columns (defaults keep every lease unchanged), guard trigger, `generate_rent_schedules_for_lease` honours `recurring_rent_invoicing` (default true), `record_unit_occupancy` keeps the chosen primary unit                                                                    | unaffected (never writes the new columns)                                                                                                                                                              | `238_down.sql` — **refuses while any unsigned agreement exists**               |
| 239       | `invoices.source` allows `opening_balance`; guard triggers on `invoices`/`invoice_payments`; new cutover tables; two new `trust_ledger_entry_type` values                                                                                                                                              | unaffected (never creates opening balances)                                                                                                                                                            | `239_down.sql` — **refuses once any cutover was posted**; the enum values stay |
| 240       | audit rows follow property access (selected members see less, by design); 30 indexes on FK columns                                                                                                                                                                                                     | audit reads narrower for selected members                                                                                                                                                              | `240_down.sql` (re-opens TD-104)                                               |
| 241       | third-review fixes: `reverse_journal_entry` needs finance access to every property on the entry; `lease_tenants` writes need sight of the tenant; rent schedules cannot be inserted or re-priced through the table API; import name matching never crosses properties; agreement and cutover hardening | **checked:** no app code writes `rent_schedules` amounts/dates or inserts them through a user session (only the service role and definer functions); lease-tenant links still work for visible tenants | `241_down.sql` (re-opens the review findings)                                  |
| 242       | fourth-review follow-ups: imports never link a same-name tenant with any occupancy elsewhere; agreement schedules keep month-end dates; tenant-link helper not client-callable                                                                                                                         | unaffected                                                                                                                                                                                             | `242_down.sql`                                                                 |
| 243       | agreement schedules: switching recurring rent off and on within a month never charges that month twice                                                                                                                                                                                                 | unaffected                                                                                                                                                                                             | `243_down.sql`                                                                 |
| 244       | offline commercial arrangements (TD-112): new table with no client access, a service-role-only approval function, a third step in the lifecycle sweep for ended offline arrangements                                                                                                                   | unaffected: the old build never calls the new function, and the new sweep step matches no organisation until an arrangement exists, which only the new build can create                                | `244_down.sql` (restores the 076 sweep; drops the table and function)          |

- **Index creation (240)** runs inside the migration transaction (not `CONCURRENTLY`), briefly locking
  writes on the 20 tables involved; production row counts are small (seconds expected, not measured).
- **Rollback order:** 244 → 243 → 242 → 241 → 240 → 239 → 238 → 237 → … → 233, each in its own transaction. 238 and
  239 refuse when data created through them exists; in that case correct forward instead.
- **Production schema parity (read-only fingerprint, 2026-12-06):** a fresh local build at 185 matches
  production on every public column (1,871), policy (280), trigger (173) and index (486), on PostgreSQL
  17.6. One object exists only in production: the dashboard-level event trigger `ensure_rls` with function
  `public.rls_auto_enable()`, which enables RLS on every new public table. It was reproduced locally for the
  upgrade test; it changes nothing for 186–243 (every table they create enables RLS itself, and after the
  upgrade all 237 public tables have RLS on).
- **Upgrade test (local p0, 2026-12-06):** database reset to 185, production's event trigger installed,
  synthetic data seeded through the 185 functions (2 organisations, 6 leases, 12 rent schedules, R30,000.00
  invoiced, R6,000.00 paid, 54 audit rows), then `supabase migration up` applied 186 → 243 in one run (exit 0).
  The seeded state was unchanged afterwards (leases, schedules, invoiced, paid, journal balance, occupied
  units, audit rows), existing leases read `agreement_basis = 'standard'` with recurring rent on, schedule
  generation, payments and member scoping still worked.
- **Also verified locally:** fresh replay 001 → 243 with the full pgTAP and vitest suites, browser E2E of the
  new journey at desktop/tablet/phone and of 6 existing journeys (see WORKLOG 2026-12-06). Not verified:
  production itself (no production write was made).

## 1. Order (strict)

1. **Freeze** writes from scripts and demo provisioning for the window.
2. **Back up the database:** a Supabase point-in-time restore point plus a `pg_dump` of the
   affected tables (§3). Confirm the backup restores to a scratch project.
3. **Apply 186 → 221, then 223 → 244, holding 222 back,** with the procedure in §1a. A plain
   `supabase db push` from the release branch would apply 222 in order, so the file must be kept out of
   the first push. None of 223–244 depends on 222: no later migration references `check_rate_limit`
   (checked 2026-11-24, re-checked 2026-12-07 and 2026-12-08).
4. **Deploy the application** built from the same commit. **Publication gate:** the release tree documents weaknesses that are fixed only once
   steps 3 and 6 are applied, so nothing may be pushed to the public repository before step 3 has finished. If pushing to
   `main` triggers the deploy, that push is this step.
   - The 226 runner, the 228 deletion step and the TD-96 page reads need their migrations.
   - The new dispatcher needs 221.
5. **Smoke-test** (§5) with the new code live.
6. **Apply 222** (§1a, step 5), which revokes `check_rate_limit` from clients. It must come after the code
   deploy: the new `rateLimitOrRespond` calls it through `getServiceRoleClient()` (verified in
   `lib/rateLimit.ts`); the old code calls it as the user and would get permission errors.
7. **Re-run** the post-deployment checks.

## 1a. Holding 222 back with the real CLI (verified 2026-12-07)

**2026-12-08:** the release now ends at migration 244 (TD-112, offline commercial arrangements; no dependency on 222). The
counts below were re-verified on 244 on 2026-12-08 with the real CLI 2.111.0: the dry run listed exactly 58 files
(186–244, no 222), the push reached head 244 without 222, the plain push of 222 was refused, `--include-all` listed and
applied only 222, all 238 public tables have RLS, and the seeded-data snapshot was identical before and after. After the deploy, set
`RENTAL_SCHEDULE_IMPORT_MODE` (and `RENTAL_SCHEDULE_IMPORT_ORG_IDS`) on the web service: unset means nobody can stage a
workbook on the production build (`lib/rentalScheduleImport/rollout.ts`).

Run this on the local p0 stack against a database reset to 185, with production's `ensure_rls` event
trigger reproduced and synthetic data, using Supabase CLI 2.111.0. Every step below was observed there.

1. **Database URL:** set it once as `DATABASE_URL` in the session environment, never typed into a command, so the
   password stays out of shell history.
2. **Deploy folder:** export the release tree, `git archive release/property-groups-2026-12 | tar -x -C
   <dir>`, then move `supabase/migrations/20260101000222_*.sql` out of `<dir>`. Keep
   `supabase/config.toml` and `supabase/templates/` beside the migrations, because the CLI reads them.
3. **Dry run:** `supabase db push --db-url "$DATABASE_URL" --dry-run` must list exactly 58 files: 186–221 and
   223–244, and no 222.
4. **Push:** `supabase db push --db-url "$DATABASE_URL"`. Afterwards `select max(version)` returns
   `20260101000244`, and no row exists for `20260101000222`.
5. **After the application deploy and smoke checks,** put 222 back in the folder:
   - `supabase db push --dry-run` is **refused**: "Found local migration files to be inserted before
     the last migration on remote database". This is expected;
   - `supabase db push --dry-run --include-all` lists only 222;
   - `supabase db push --include-all` applies it. The result: 244 versions applied, including 222,
     and `check_rate_limit` is no longer executable by `anon` or `authenticated`.
6. **Observed on the p0 database:** the snapshot of seeded leases, rent schedules, invoices, payments
   and permissions was identical before and after; all public tables have RLS (237 at 243, 238 at 244); the behaviour
   checks passed.

## 2. Pre-deployment checks (read-only, production)

- **Migration head:** `select max(version) from supabase_migrations.schema_migrations` must be
  `20260101000185`. Anything else: stop and re-plan.
- The data facts listed in §4 of the compatibility report (duplicate invoices for 187, WhatsApp
  duplicates for 218, owner `property_access` rows for 218, selected-property members for 220/225/227).
- **Row counts recorded** before and after: `invoices`, `rent_schedules`, `payments`, `leases`,
  `tenants`, `utility_charges`, `utility_credits`, `whatsapp_messages`, `audit_events`,
  `cemetery_*` ledgers. No migration in 186–232 deletes rows from these tables. 218 removes
  owner `property_access` rows by design; list them first.
- **Selected-property members:** read who has `property_access_mode = 'selected'`. Their visibility
  narrows under 220, 225 and 227. Tell those organisations before go-live.

## 3. Data preservation

| Migration    | Rows changed in existing tables                                                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 187          | Fails if duplicate active rent invoices exist; check first                                                                                                                                 |
| 218          | Deletes redundant owner `property_access` rows (listed in §2); adds a de-duplication index (fails if duplicates exist)                                                                     |
| 220          | Policies, functions and grants only. A tenant self-update trigger narrows tenant updates to email and phone                                                                                |
| 223–225, 227 | New tables, columns and policies only                                                                                                                                                      |
| 226          | Backfills `reconcile_last_success_at` from completed runs; stamps `reconcile_input_changed_at` (no data loss)                                                                              |
| 228          | Adds a nullable column and functions. **No redaction runs at migration time.** Redaction happens only on a future account deletion, or for organisations that later set a retention period |
| 229          | Column default only (`clock_timestamp()`); existing rows unchanged                                                                                                                         |
| 230, 231     | Function bodies only (billing lock; organisation-scoped redaction). No rows changed                                                                                                        |
| 232          | One new function and six policy expressions. No rows changed; visible rows identical (§8)                                                                                                  |

## 4. Rollback

- **Scripts:** every migration 186–232 has `supabase/rollback/<version>_down.sql` (checked
  2026-11-24). Apply in **reverse** order, and only as far back as needed.
- **Pair with the code:** roll back the application to the previous release first whenever the
  rolled-back migration's code depends on it (226 and 228 do).
- **Executed on p0:** the scripts for 223–232 were each run (apply, roll back, re-apply). For 230 the
  rolled-back function was confirmed lock-free with grants unchanged; for 232 the six original policy
  expressions came back and the helper was dropped, then the re-applied migration passed its test.
- **Destructive rollbacks:** 223 drops reconciliation data, and 224 drops tariff schedules. Export
  first.
- **Last resort:** restore from the point-in-time backup taken in step 2.

## 5. Post-deployment verification

- **Security:**
  - No `SECURITY DEFINER` function is executable by `anon` beyond the allow-list
    (`supabase/tests/function_privileges_allowlist.test.sql` logic, run as a query).
  - `anon` cannot `select` from `municipal_*`, `tenant_conversation*` or `municipal_tariff_schedules`.
  - `authenticated` cannot read `municipal_accounts.account_number` or `inbound_token`.
  - No policy sub-queries `organization_members` directly (232): `select count(*) from pg_policies
where coalesce(qual,'') || coalesce(with_check,'') ilike '%organization_members%'` returns 0.
- **Jobs:** one manual daily-jobs run (`POST /api/v1/system/daily-jobs` with the cron secret)
  returns 200 with every job `success: true`. `system_job_runs` gets a completed row. Check the
  per-job durations against the baseline in §8.
- **App smoke:**
  - sign in;
  - dashboard;
  - leases, units, tenants and documents lists (scoped reads, TD-96);
  - one property's Utilities tab (the Municipal section renders, with an integration status that
    matches the configured credentials);
  - Conversations;
  - a rent schedule page.
- **Rate limiting:** after 222, a rate-limited route still answers 429 when exceeded, not 500.
- **Logs:** no new error spikes in tracked errors for 30 minutes.

## 6. Credentials and integrations

| Needed for                  | What                                                                             | Status                                             |
| --------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------- |
| Statement uploads           | Malware scanner (Cloudmersive)                                                   | Configured in production per earlier notes. Verify |
| Reading uploaded statements | Google Document AI                                                               | Optional                                           |
| Statements by e-mail        | Inbound provider, `MUNICIPAL_INBOUND_WEBHOOK_SECRET`, `MUNICIPAL_INBOUND_DOMAIN` | Not chosen. The route refuses everything until set |
| Tenant WhatsApp             | Meta app, number and approved templates                                          | Live behaviour never tested; mocks only            |
| AI copilot and assistant    | Anthropic key and AI usage caps (204/208)                                        | Rules-first works without it                       |
| Tariff checks               | A named person to verify each schedule                                           | 5 loaded unverified locally; none in production    |

## 7. Go / no-go

All must be **yes**:

- [ ] CI green on a fresh database: format, lint, typecheck, build, pgTAP and the full vitest suite.
      Not yet run in CI from this branch (the branch has never been pushed).
- [ ] The e2e workflow (`e2e.yml`) green on the release commit. For the local production-build lane
      run against the p0 stack, see `WORKLOG.md` 2026-11-24.
- [ ] Production head confirmed at 185, and the §2 data facts checked, with no duplicates.
- [ ] Backup taken and a test restore done.
- [ ] Selected-property organisations told about the narrower visibility (220/225/227).
- [ ] Owner approved this deployment, the 222 timing and the rollback owner for the window.
- [ ] Post-deployment checks (§5) assigned to a named person.

**No-go triggers:**

- any failing migration or pgTAP check;
- head ≠ 185;
- duplicate data for 187 or 218;
- no tested backup;
- the daily job reports any failed job after deploy (roll the code back and investigate before 222).

## 8. Performance and expected production resource usage (local p0, 2026-11-23/24)

| Measurement                                                           | Before               | After              |
| --------------------------------------------------------------------- | -------------------- | ------------------ |
| Daily job, whole run                                                  | 22.0 s               | 7.6–13.1 s         |
| Daily job, municipal step                                             | 3.7 s                | 0.2–0.3 s          |
| Rent schedule list read (page query, 0 visible rows, 5 000-row table) | 2 585 ms             | 4 ms               |
| Leases list (EXPLAIN ANALYZE as a member)                             | 1 165 ms             | 0.13 ms            |
| Units list                                                            | 548 ms               | 1.7 ms             |
| Tenants list                                                          | 282 ms               | 0.5 ms             |
| Subscription lookup on every dashboard page load (232)                | 206 ms               | 5.7 ms             |
| Slowest statement in a full 66-page UI sweep (mean)                   | 2 133 ms             | 37 ms              |
| Smart Utility due-submissions step (13–15 properties in window)       | 342 ms / 41 requests | 30 ms / 3 requests |
| Statement timeouts in a 66-page UI sweep                              | 10–12 per run        | 0                  |

The whole-run range is 7.6 s (after a reboot, quiet machine) to 13.1 s (previous session, under load).
Treat the range, not either number, as the baseline.

**Why the old reads were slow, and why it matters more in production:** a query relying on RLS alone
makes Postgres evaluate the per-row policy for every row of the table across ALL organisations, so its
cost grows with the whole platform, not with the caller. 232 removed the same effect from six
membership policies. Production has more organisations than p0, so these reads were worse there.

**Resource effects of 186–232 (from each migration's DDL):**

- **No new background workers or extensions.** The daily job stays one HTTP-triggered run.
- **Locks:** 230 adds a transaction-scoped advisory lock per organisation and month in maintenance
  billing; 207/211 already lock per organisation for statements; 223/224 take row locks
  (`FOR UPDATE`) only on the one statement, finding or dispute being changed. All are released at
  commit; none is held across requests.
- **Concurrency:** the daily job runs at most three lanes at once, and cemetery work at most four
  organisations at once (`CEMETERY_ORG_CONCURRENCY`), so peak database connections from the job rise
  by a handful, not with the number of organisations.
- **Writes:** 226 adds one trigger write (`reconcile_input_changed_at`) per confirmed municipal input
  change; 228/231 write only on an account deletion or a configured retention period.
- **Storage:** the new tables in 223–228 are per-organisation and grow with use (statements, findings,
  conversation messages). No migration copies or rewrites an existing large table.

**Slowest jobs now:** portfolio intelligence (3.6 s over 207 organisations) and Smart Utility (3.3 s
inside the full run; about 1.4 s for all steps run alone). Per-step profile: no step over 450 ms; the
health sweep and alerts scale with meters that change state, not with the portfolio.
