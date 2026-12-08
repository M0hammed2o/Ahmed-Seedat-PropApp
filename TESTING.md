# Testing

This document supersedes the PropVault-era `TESTING.md` entirely: the ownership model, accounting subsystem, permission model, and mobile platform have all changed (`DATABASE.md`, `ACCOUNTING.md`, `PERMISSIONS.md`, `MOBILE_ARCHITECTURE_DECISION.md`), so the test surface is rebuilt around org/tenant isolation and the double-entry ledger — the two highest-risk areas of the rebuild — rather than the single-owner CRUD surface PropVault tested.

## 0. Frameworks

| Layer                                  | Tool                                                                                                 | Where                                                                                                                                           |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit (pure logic)                      | Vitest                                                                                               | `packages/*` (validation, utils, config), plus posting-service logic wherever it lives (`supabase/functions/*` or an app-layer service package) |
| Unit/component (web)                   | Vitest + `@testing-library/react`                                                                    | `apps/web`                                                                                                                                      |
| RLS / policy                           | pgTAP-style `.sql` assertions via `supabase test db`                                                 | `supabase/tests/*` — retained pattern, extended from the existing `rls_isolation.test.sql` model                                                |
| Accounting invariants                  | Vitest (posting-service unit tests) + pgTAP (DB-level: no update/delete possible)                    | `packages/accounting` or equivalent + `supabase/tests/*`                                                                                        |
| Integration (multi-table transactions) | Vitest/Jest against a local `supabase start` instance, or pgTAP for DB-function-level transactions   | `supabase/tests/*` or `apps/web`'s integration suite                                                                                            |
| API contract                           | Vitest/Jest + `supertest`-equivalent against Next.js Route Handlers, or Playwright `request` fixture | `apps/web/app/api/**/*.contract.test.ts`                                                                                                        |
| iOS                                    | XCTest / Swift Testing, XCUITest                                                                     | `apps/ios`                                                                                                                                      |
| Android                                | JUnit/Kotlin Test, Compose `ComposeTestRule`                                                         | `apps/android`                                                                                                                                  |
| E2E (web)                              | Playwright                                                                                           | `e2e/` against a seeded multi-org staging environment                                                                                           |

`apps/mobile` (Expo) is not part of this strategy going forward — see §9.

## 1. Unit tests

Pure logic, no database, no network — the fast, always-green layer.

- **`packages/utils`**: date/currency helpers; `calculateMatchScore` (strong match, ambiguous match, no match, duplicate-proof detection — retained from PropVault, re-targeted at bank-line↔rent-payment matching per `ACCOUNTING.md` §8); file validation.
- **`packages/validation`**: every Zod schema (property, org, lease, tenant, application, journal-entry-adjacent input shapes) — valid and invalid cases, including the schemas that feed API-contract validation-failure tests (§5).
- **`packages/config`**: entitlement/feature-gating (`hasEntitlement`), plan/feature-limit logic per `DATABASE.md`'s `plans.feature_limits`.
- **Accounting posting-service functions** (highest-priority unit-test target, mirroring `ACCOUNTING.md` §1's three enforcement layers — this is layer 3, the app-level validation):
  - Balanced-entry acceptance: a `journal_lines` set where `SUM(debit) = SUM(credit)` posts successfully.
  - Balanced-entry rejection: an unbalanced set is rejected _before_ any insert — assert zero rows written, not a partial post (`ACCOUNTING.md` §1, §3).
  - Reversing-entry correctness: given an original entry, the generated reversal has exactly negated debit/credit values on every line, references the original via `reversed_by_entry_id`, and `is_reversal = true`.
  - Deposit-release gate: `POST /trust-ledgers/:id/release` (posting-service logic) is rejected when the linked lease's move-out `inspection.status != 'completed'`, accepted when it is (`ACCOUNTING.md` §4) — unit-tested at the service level in addition to the integration-level check in §3.
  - Each `source_type` (§`ACCOUNTING.md` §3 table) posts exactly the documented Dr/Cr lines for its trigger — one test per source type.
  - Ledger-class enforcement: a trust-class posting call from a non-trust workflow is rejected (§2's "never from general expense/rent posting" rule).

## 2. RLS / policy tests — highest priority for this rebuild

`supabase/tests/*.sql`, pgTAP-style, run via `supabase test db` against a local Postgres instance (`supabase start`, Docker). The existing `supabase/tests/rls_isolation.test.sql` is the model — same `set local role authenticated; set local "request.jwt.claim.sub" = ...` fixture pattern, extended from single-owner to org/role/tenant/owner scoping (`DATABASE.md` §12).

This is the single highest-priority test category in the rebuild: a multi-tenant SaaS's core promise is that Org A can never see Org B's data, and RLS is the layer of last resort even if the API layer has a bug (`ARCHITECTURE.md` — "two independent enforcement layers"). The following are non-negotiable test cases — no release ships without automated coverage of all of them:

1. **Cross-org isolation.** A member of Org A cannot `SELECT`/`INSERT`/`UPDATE`/`DELETE` Org B's `properties`, `units`, `leases`, `tenants`, `owners`, `applications`, `maintenance_tickets`, `journal_entries`, `journal_lines`, `documents`, `invoices`, `expenses`, `owner_statements` — one assertion pair (read-blocked, write-blocked) per table at minimum, run for at least two representative tables per module plus every accounting table (accounting gets full coverage, not sampling, given `ACCOUNTING.md`'s risk framing).
2. **Role-scoped write denial.** A `viewer`-role org member cannot write to _any_ table — `INSERT`/`UPDATE`/`DELETE` all rejected across at least one table per module (`PERMISSIONS.md` §2 table: viewer is view-only everywhere).
3. **Wrong-role-for-module denial.** An `accountant` cannot approve/mutate `maintenance_tickets` (accounting-only role touching an operations-only action) and, conversely, an `agent` cannot post to `journal_entries` (operations-only role touching an accounting-only write) — the role matrix in `PERMISSIONS.md` §2 is a grid, and both axes get tested, not just "can this role write at all."
4. **Tenant isolation.** A tenant can `SELECT` only their own `leases` (via `lease_tenants`), `rent_schedules`, `invoices`, `payment`-related `journal_lines`, `documents`, `maintenance_tickets`, `announcement_reads` — never another tenant's, even within the same org and even within the same property (`PERMISSIONS.md` §4, master prompt §10.2 — tenant-isolation protections are a hard rule, never waived).
5. **Owner isolation.** An owner can `SELECT` only their own `owner_statements` and only property/unit/lease summaries for properties they're linked to via `property_owners` — never another owner's statements, even a co-owner sharing the same property sees only their own row (`PERMISSIONS.md` §3).
6. **Journal/audit immutability — the sharpest test in the suite.** `journal_entries`, `journal_lines`, and `audit_events` reject `UPDATE` and `DELETE` from every role tested, including `principal` and any service-role-adjacent context available to the test harness — because `DATABASE.md` §12 and `ACCOUNTING.md` §1 both state there is **no** update/delete policy at all, for any role, on these three tables. Only the posting service's own elevated path may `INSERT` into `journal_entries`/`journal_lines`; `audit_events` is insert-only from the API layer, never from a direct client role. Test both directions: the documented insert path succeeds, and every other role/verb combination fails — not just a sample.
7. **Support-mode session scoping.** While a `support_access_sessions` row is active, the platform admin's effective access to the target org is read-only by default; any write requires the session's own escalation log — assert a platform admin without an active session cannot read/write an org's data at all (`PERMISSIONS.md` §6).
8. **Platform-admin table isolation.** An ordinary authenticated (non-platform-admin) user reads zero rows from `platform_admin_users` — retained directly from the existing test's `admin_users` case, renamed.

## 3. Accounting invariant tests

Distinct from §1's per-function unit tests: these assert properties of the _ledger as a whole_, closer to integration tests, and should run against a seeded multi-entry ledger, not single isolated postings.

- **Balanced-entry invariant**: for every posted `journal_entries` row in a seeded org, `SUM(journal_lines.debit) = SUM(journal_lines.credit)` grouped by `journal_entry_id` — no exceptions, across every `source_type`.
- **Reversal correctness**: for every `is_reversal = true` entry, its lines are the exact negation of the entry it references via `reversed_by_entry_id` (same accounts, same `property_id`/`owner_id`/`tenant_id` tags, negated debit/credit values) — and the original entry is provably unchanged (no `updated_at` column exists to check, so this is verified by re-reading the original row's lines and diffing against a snapshot taken before the reversal).
- **Trial balance always balances**: `SUM(all debits) - SUM(all credits) = 0` across an org's _entire_ ledger, not just per-entry — this is the DB-level truth behind `ACCOUNTING.md` §6's "Balanced" health check; run this as a standing assertion after every seeded-ledger integration test, since a false result here means the balanced-entry invariant was violated somewhere upstream and should fail CI loudly, not just display a UI warning.
- **Deposit release gate (integration level)**: attempt a `deduction`/`refund` posting against a trust ledger whose lease's move-out inspection is `scheduled`/`in_progress`/`awaiting_signature` → rejected; set the inspection to `completed` → the same posting succeeds. Cover this at both the service-unit level (§1) and here end-to-end through the actual API route, since `ACCOUNTING.md` §4 requires the check live in the service, not just the UI.
- **Ledger-class separation**: a seeded org's business-class and trust-class account balances never cross-contaminate — a trust deposit posting never appears in a business-class trial balance query and vice versa (`ACCOUNTING.md` §2).

## 4. Integration tests (multi-table transactions)

Target the transactions `ARCHITECTURE.md` calls out as "implemented as Postgres functions or Edge Functions wrapping an explicit transaction, never as client-side sequential API calls":

- **Application approval → tenant + lease + rent_schedule, atomically.** `POST /applications/:id/decide` with `decision=approved` creates all three rows in one transaction. Required negative case: force a failure partway through (e.g. a constraint violation on the `rent_schedules` insert via a malformed fixture) and assert the transaction fully rolls back — no orphaned `tenants` row with no `lease`, no `lease` with no `rent_schedules`. This is the single most important integration test in the leasing module because a partial failure here silently corrupts the tenant/lease relationship the rest of the system assumes is always complete.
- **Inspection completion → deposit release eligibility.** Signing both parties (or logging a tenant refusal) transitions `inspections.status` to `completed` only when the documented precondition is met (`DATABASE.md` §5 — "completion requires both signatures OR a logged refusal reason"); assert the status transition is rejected otherwise, at the transaction level, not just the UI.
- **Rent posting → journal entries.** A `rent_schedules` row reaching its due date (or manual invoice) produces exactly the documented `journal_entries`/`journal_lines` rows (`ACCOUNTING.md` §3) in the same transaction as the `rent_schedules.status` transition to `invoiced` — assert no partial state (schedule marked invoiced with no journal entry, or vice versa).
- **Owner-statement draft batching.** `POST /owner-statements/draft` skips owners who already have a draft for the period (evidenced idempotency behavior, `API_SPEC.md` §6) — assert a second call doesn't create duplicates.

## 5. API contract tests

Every endpoint enumerated in `API_SPEC.md` gets three tests at minimum, per its §10 enforcement rules:

1. **Documented success case** — valid auth, valid role, valid body → the documented response shape and status code.
2. **Documented permission-denial case** — cross-referenced against `PERMISSIONS.md`'s role matrix: a role below the endpoint's minimum (e.g. `viewer` calling any accounting-post endpoint, `agent` calling `POST /journal-entries/:id/reverse` which requires `accountant`+) → `403`. Where the resource belongs to another org, expect `404`, never `403` (`API_SPEC.md` §0 — org existence must not leak via status code); test this distinction explicitly since it's easy to implement backwards.
3. **Documented validation-failure case** — malformed/missing required fields against the endpoint's Zod schema → `400` with `field_errors`, never a generic `500` (`API_SPEC.md` §10).

Additional cross-cutting contract assertions, tested once generically rather than per-endpoint where possible:

- No endpoint accepts a client-supplied `org_id` as authoritative — a request with a spoofed `org_id` in the body for an org the caller doesn't belong to still resolves against the caller's real memberships (or 403s), never the spoofed value.
- Idempotency: a mutating endpoint accepting `Idempotency-Key` returns the original result on a repeated key + body, not a duplicate side effect (`API_SPEC.md` §0) — test at minimum on `POST /bank-transactions/:id/confirm-match` and the WhatsApp/email send paths.
- Every mutating endpoint's success case is paired with an assertion that an `audit_events` row was written in the same transaction (`API_SPEC.md` §0).
- Cursor pagination: `next_cursor` correctly `null`s at the end of a result set; offset-style query params are rejected/ignored, not silently supported.

## 6. Native mobile testing (iOS / Android)

Per `MOBILE_ARCHITECTURE_DECISION.md`, both platforms are full native rebuilds — no shared JS test suite carries over from `apps/mobile`.

**iOS (`apps/ios`)**

- XCTest / Swift Testing for view models and any business-logic-adjacent code (state machines, request-building, local validation) — never testing SwiftUI view bodies directly, matching the pattern of testing behavior, not rendering.
- XCUITest for critical flows end-to-end on-device/simulator.

**Android (`apps/android`)**

- JUnit/Kotlin Test for view models and equivalent logic.
- Compose UI testing (`ComposeTestRule`) for critical flows.

**Non-negotiable on both platforms**: no native test suite ships without covering these two flows specifically, since they're the master prompt's explicit native-app priorities (`MOBILE_ARCHITECTURE_DECISION.md` §6-7):

1. **Biometric-gated auth flow** — Face ID/Touch ID (iOS) / `BiometricPrompt` (Android) success, failure/fallback-to-passcode, and lockout state transitions; session-lock state machine (the portable _spec_ from `apps/mobile`'s `lockStateMachine`, re-implemented natively per `MOBILE_ARCHITECTURE_DECISION.md` §8).
2. **Maintenance-submission flow** — ticket creation with photo attachment, both directions (tenant submits, landlord/owner views and approves), since this is called out as the one full-flow module native apps carry (`MOBILE_ARCHITECTURE_DECISION.md` §6: "full flow both directions — this is the master prompt's explicit native-app priority").

Native-side validation (Zod-schema-equivalent rules re-expressed in Swift/Kotlin) is tested as UX-only — every native test in this category is paired with confirmation that the server remains the enforcement authority (`API_SPEC.md` §10, `MOBILE_ARCHITECTURE_DECISION.md` §8), i.e. a native test suite passing is never treated as a substitute for the corresponding API contract test in §5.

## 7. E2E tests (web)

Playwright (or equivalent), run against a **seeded multi-org staging environment** — deliberately not a single-org seed, because a single-org environment cannot surface cross-tenant leakage even if it exists (`ARCHITECTURE.md` — "verifying org A can never read org B's data is a standing staging-environment test, not a one-time check").

Critical path: org signup → property creation → lease creation (via application approval, exercising §4's atomic transaction) → rent invoice generation → bank-transaction payment match + confirm → owner statement draft + issue.

Cross-tenant leakage checks woven into the same suite, not a separate afterthought: while acting as Org A's `principal` throughout the happy path, assert at each step that Org B's seeded data (also present in the same staging environment) never appears in any list/search/dashboard response — this is what a multi-org seed buys over a single-org one, and mirrors the RLS tests in §2 but exercised through the full stack (API + UI), not just the database layer.

### 7.1 Running the browser suite reliably (2026-11-19)

**Why the old way failed.** The full suite on `next dev` took 3 hours on a 16 GB laptop: 20 passed, 72 failed, almost
all on timeouts. Docker gets half the RAM, and the dev server's on-demand compiler is the heaviest consumer. Most
requests took more than 10 s (80 of 121 logged), so the failures said nothing about the code.

**Two lanes** (`apps/admin/e2e/lanes.ts`):

1. **Production build** (`playwright.prodbuild.config.ts`). Run `next build` once, then `next start`. The server uses
   about 200 MB and compiles nothing on demand. It runs every spec except the dev-only ones, with the same blanked
   third-party keys and the same local Supabase as the base config.
2. **Development server** (`playwright.devonly.config.ts`). Only the specs that hit a deliberate production
   refusal:
   - uploads (production scans only with Cloudmersive and refuses all uploads without it; development uses a real
     local ClamAV);
   - per-test client-IP isolation;
   - cemetery portal test codes.

   The production refusals stay as they are. The suite works around them by lane; it never weakens them.

**Measured on this laptop:**

| Setup                        | Result               | Time     |
| ---------------------------- | -------------------- | -------- |
| Full suite, dev server       | 20 passed, 72 failed | 3.0 h    |
| Full suite, production build | 73 passed, 19 failed | 38.7 min |

Of the 19 failures on the production build:

- 15 hit those production refusals and moved to lane 2;
- 1 was a one-off connection reset in a file that moved anyway, for its photo-upload test;
- 3 were real selector bugs that the slow runs had hidden: text matched both a heading and the navigation link or
  Next.js's route announcer. They were fixed to target the heading.

**Commands** (in `apps/admin`, with the isolated test stack running):

```sh
NEXT_PUBLIC_DEMO_MODE= ALLOW_DEMO_MODE= NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321   NEXT_PUBLIC_APP_URL=http://127.0.0.1:3100 npx next build
npx playwright test -c playwright.prodbuild.config.ts
CLAMAV_HOST=127.0.0.1 CLAMAV_PORT=3310 npx playwright test -c playwright.devonly.config.ts
```

- ClamAV needs about 2.5 GB while loading signatures. A 1.5 GB cap stalled it.
- Never point these at the primary local stack or at any hosted project.

**CI.** `.github/workflows/e2e.yml` runs both lanes on a fresh, isolated Supabase stack with a ClamAV service. It is
manual-trigger only and needs no secrets. It exists only locally until a push is approved.

**Second run, and why reruns must start from a fresh database (2026-11-19).** Lane 1 rerun with the fixes: 27 passed,
35 failed in 2.4 h. The failures were database statement timeouts and Supabase Auth 504s, not assertions. Two causes:

- Another project's containers were busy on the same machine (one Postgres at 92% CPU). They were left running.
- **A real performance finding.** The test database keeps every organisation that earlier runs created. The dashboard,
  accounting, reports and bank-transaction pages read `rent_schedules` (and `leases`) with no `org_id` filter. RLS
  then evaluates `has_org_role(...)` and `caller_is_tenant_of_lease(...)` on every organisation's rows to return the
  caller's own.
  - Measured on an idle database, as an organisation member: 3.2 s for 1,418 rows, about 2.2 ms per row. Each helper
    costs about 0.5 ms per row.
  - The `authenticated` statement timeout is 8 s, so the dashboard failed ("Something went wrong") once the shared test
    database grew.
  - In production the same cost grows with the size of the whole platform, not one customer.
  - Not fixed in this round: it is core property code and touches tenant-isolation policies. The low-risk fix is to add
    `.eq('org_id', orgId)` to those reads, which narrows the scan without changing RLS. A set-based policy rewrite
    (like the utilities one) is the larger fix.

Rerunning only the failures (`--last-failed`) passed 29 of 35, then 2 of 6, then 1 of 4. The rest passed after a fresh
reset of the isolated database. Three more selector bugs surfaced and were fixed:

- property name matched both the heading and the route announcer;
- `getByText('101')` also matched an organisation name whose timestamp contained 101;
- the Status filter is a client-side navigation, which `networkidle` does not wait for. The test now waits for the
  URL.

**Rule:** reset the isolated test database before a full browser run, and keep the full run for CI or a quiet machine.

**Lane 2 on this laptop (2026-11-19).** The dev server is still not viable here, even for 31 tests.

- A cold `next dev` start took over 120 s; the lane now allows 10 minutes.
- Full lane 2: 3 passed, 27 failed in 1.6 h. All but one failure were timeouts or aborted requests.
- The one assertion failure was real: the cemetery demo spec predated migrations 205 and 212. It was fixed, and the spec
  then passed alone (2/2, 36 min). It covers all eleven workflows, the public site, the holder portal, a forged webhook
  signature (401), and database, audit and permission checks.
- A security-focused rerun (compliance, lease workflow, auth security): 5 of 12 passed. They were cross-organisation
  isolation, the sign-in rate limit, and three lease rules. The other 7 timed out:
  - tenant compliance scenarios A–E, including a tenant's direct-URL access to another tenant's document;
  - TOTP enrolment;
  - two lease-chain tests.
- Those 7 need the CI workflow (or a machine with more free memory). The database rules behind them are covered by
  pgTAP (135 files, 2,539 tests). MFA enforcement, MFA ordering and Super Admin separation passed in lane 1.

## 8. What CI runs on every PR vs. on-demand/nightly

Full E2E against staging is too slow (and too dependent on a persistent seeded environment) to gate every PR. Proposed split, extending the existing `.github/workflows/ci.yml` shape (`DEPLOYMENT.md` §CI: install → format → lint → typecheck → test → build → secret scan):

**Every PR:**

- Format, lint, typecheck (all packages/apps, native toolchains included where they exist).
- Unit tests (§1) — `packages/*`, posting-service logic, `apps/web`.
- RLS/policy tests (§2) — requires a local `supabase start` instance in CI (Docker-in-CI runner); this is the category most likely to catch a regression that actually matters, so it runs on every PR despite being the slowest of the per-PR categories, not deferred to nightly.
- Accounting invariant tests (§3).
- API contract tests (§5).
- Native unit/view-model tests (§6, unit portion only — XCTest/JUnit, not the UI-test portion) where `apps/ios`/`apps/android` exist and have changed files in the PR.
- `apps/web` build.

**Nightly / on-demand only:**

- Full E2E suite (§7) against seeded multi-org staging — slow, and staging-environment-dependent in a way that shouldn't block a PR merge on flakiness unrelated to the change.
- Native UI tests (XCUITest / Compose `ComposeTestRule`) — require simulator/emulator provisioning, run nightly plus on-demand for PRs touching `apps/ios`/`apps/android` UI code specifically.
- Integration tests (§4) that require a fully seeded multi-table fixture set are candidates for nightly if they prove too slow for per-PR budget once written; default assumption is per-PR unless measured otherwise, since the application-approval atomicity test in particular is high-value enough to want on every PR if it's fast.

## 9. Historical gaps — both closed 2026-07-30, kept here for the record rather than deleted

Both items previously listed here as open are now fixed and verified. Removing them silently would make it look like they were never real — they were, and here's the evidence:

- **~~`jest-expo`/Windows test-runner bug~~ — fixed.** Root cause was not Windows/Node-version-specific as originally guessed — it was a genuine upstream bug in `error-stack-parser@2.1.4` (confirmed still present in the latest published `3.0.0` too) that corrupts any file path containing literal parentheses, which this repository's own working directory (`PropValt (Property App)`) does. Fixed via a committed `pnpm patch` (`patches/error-stack-parser.patch`). Full trace and fix: `KNOWN_BUGS.md`. Verified: `pnpm --filter mobile test` → 3/3 suites, 12/12 tests pass; `pnpm test` (repo root) → 5/5 workspaces pass, the first fully-green run this project has had.
- **~~Expo Router typed-route typecheck failure~~ — fixed** (same session, earlier pass): 4 `TS2322` errors in `properties/[id]/processing.tsx`/`review.tsx`/`upload.tsx` corrected to Expo Router's typed `[id]`-segment + `params` form. Verified via `pnpm typecheck`.
- `apps/mobile` remains reference-only and not deployed to app stores (`MOBILE_ARCHITECTURE_DECISION.md`) — that architectural decision is unchanged by these fixes; fixing real, reproducible bugs in code that's still actively read/run during the native migration was worth doing regardless of the app's eventual retirement.
- **RLS test execution environment**: no longer assumed blocked without re-checking — Docker was found to actually be available in this environment (`docker ps` succeeds). Execution status against `supabase/tests/*.sql` is tracked live in `RISK_REGISTER.md` R-02 rather than duplicated here, since it was actively being re-verified as this document was last updated.

## 10. Smart Utility Monitoring (2026-10-08 — migration 20260101000175, `docs/SMART_UTILITY_ARCHITECTURE.md`)

New test files (this document records coverage only, not execution results):

- **`supabase/tests/smart_utility_metering.test.sql`** — pgTAP, `plan(34)`, run via `supabase test db`. Covers: meter role backfill/storage; telemetry duplicate detection (`(meter_id, read_at)`) and replayed gateway event ids; one active meter per device/channel, with rebinding after replacement; parent-meter type mismatch rejected; accountant with property access reads meters/telemetry; **token hashes not readable by API clients** even with property access (column-level grant); clients cannot insert telemetry or submissions directly; accountant can add recipients/settings/buildings and `record_utility_reading()` still works; viewer can read but cannot add recipients or change alert thresholds; **GAP FIX** assertions (a `selected`-mode staff member without a grant can no longer read the property's meters or monthly readings; `record_utility_reading()` refuses an accountant without property access); portal owner reads telemetry but (not being an org member) cannot change recipients; **TENANT ISOLATION** across orgs for meters, telemetry, recipients and integrations.
- **`apps/admin/lib/smartUtility/__tests__/engines.test.ts`** — pure Vitest: consumption engine (cumulative differences, suspect/duplicate exclusion, register rollover vs reset → unknown never negative, re-baselining, multiplier change without reinterpreting history, boundary interpolation and partial/insufficient data, replacement chains, hourly buckets); SAST billing periods on a configurable billing day; main-vs-submeter reconciliation (incl. submeters exceeding the main reported as data quality, not an alert about tenants); rule-based anomalies (night flow, spike, vacant unit, electricity base load, cost estimate); provider adapters (Milesight EM300-DI frames/history, network-server uplinks, Shelly Gen2 counters, generic JSON); integration token issue/parse/tamper rejection.
- **`apps/admin/lib/smartUtility/__tests__/municipalReport.test.ts`** — report snapshot (previous/current reading selection in kL, device-derived labelling, `missing` never invented, reset and rollover handling), CSV formula-injection protection and real PDF output, email template with no tenant data; submission helpers (automatic degrades to approval while `SMART_UTILITY_AUTO_SUBMISSION_ENABLED` is off, 1 h / 6 h / 24 h backoff then stop, roll-up never treats sent as accepted, `lead_days` due window); municipality directory (email submission only where a verified address exists, every entry cites a source).
- **`apps/admin/app/api/v1/integrations/meters/ingest/__tests__/smartUtility.integration.test.ts`** — Vitest against the **real local Supabase** (`http://127.0.0.1:54321`; email provider forced to mock), calling the route handlers: viewer cannot connect hardware / manager gets a one-time token; outsider cannot see or add meters; meter ownership + device binding; missing/invalid tokens rejected; duplicates counted not stored; spoofing (unknown device, another org's token, future timestamps); reset → suspect + one alert; overview/reconciliation; manual readings (viewer forbidden, 409 on duplicate time); rotation grace + revocation; replacement; reconciliation and anomaly jobs; municipal submissions (automatic refused for an app-only municipality, recipient permissions, idempotent approval-required pack containing only the municipal meter, outsider cannot approve, approval emails **only** the authorised recipient, acceptance recorded only by a person, retry backoff then stop + staff notification). Subject to the serial-file rule in `apps/admin/vitest.config.ts` and the "never run vitest and Playwright concurrently against local Supabase" rule.
- **`apps/admin/lib/__tests__/mfaPolicy.test.ts`** (addition) — `/api/v1/integrations/meters/ingest` returns `route_manages_own_aal`, but only that exact path: a sub-path and `GET /api/v1/properties/x/smart-utility` still get `step_up_if_enrolled`.

**Simulator (manual / dev exercise, not an automated test):** `apps/admin/scripts/simulate-meter-feed.mjs` pushes synthetic cumulative readings to the ingest endpoint exactly as a gateway would (`--url`, `--token pmi_…`, `--format milesight|generic`, repeatable `--device`/`--lph`, `--hours`, `--interval`, `--leak <deviceIndex>` for a night-flow alert, `--start`). Local dev only — the script's own header says never to point it at production.

### 10.1 2026-10-10 additions (migrations 20260101000176 / 177)

New test files (coverage only; counts are `it(`/`test(` cases counted in the files, not execution results; none uses `.skip`/`.only`/`.todo`):

- **`supabase/tests/smart_utilities_engine_billing.test.sql`** — pgTAP, `plan(20)` (20 assertions counted). New providers accepted / unknown rejected; `municipal_schedule_requires_approval` (schedule refused without approval, allowed with one); ≤5 CC; `scheduled` status exists; a tariff needs ≥1 block; one live charge per meter per period, re-generation after void; **`credentials_ciphertext` not selectable** (`42501`) while `provider_config` is readable; accountant adds a tariff; charges are server-written only (`42501`); a member files an integration request but not in someone else's name; viewer cannot add a tariff; **TENANT ISOLATION** for charges, tariffs and integration requests.
- **`apps/admin/lib/smartUtility/__tests__/engine.v2.test.ts`** — pure Vitest, 23 cases: ChirpStack v4 adapter (codec-less EM300-DI frame, decoded-object channels, non-uplink events acknowledged, missing devEui/data rejected); The Things Stack v3 adapter; `validateBaseUrl` SSRF guard; ThingsBoard poll adapter with mocked HTTP (API key, legacy JWT login, HTTP failures, non-UUID device id); provider registry honesty labels; credential encryption (round-trip, row-bound AAD, tamper detection, fresh IV, fails closed without a key); poll back-off (doubles, capped at 24 h); tariffs (stepped blocks + fixed charge, zero use, block order); municipal templates (default render, field toggles, approval hash changes on any sent content but not on reordering, unknown placeholders).
- **`apps/admin/lib/smartUtility/__tests__/catalogue.test.ts`** — pure Vitest, 5 cases: meter-catalogue honesty (only hardware-free paths verified/ready, no integration path for supplier-gated/unsupported entries, every price cites a supplier URL and date, monitoring-grade caveats, unique ids and coverage of both utilities for every role).
- **`apps/admin/lib/smartUtility/__tests__/evidence.test.ts`** — Vitest, 2 cases: evidence PDF embeds a JPEG photo; the municipal pack distinguishes a reviewed photo from an unreviewed one.
- **`apps/admin/lib/smartUtility/__tests__/jobs.integration.test.ts`** — real local Supabase, 3 cases: monthly snapshots (one per meter per period, only on the billing day, idempotent); approval reminders at most once a day; every job step runs and reports independently.
- **`apps/admin/app/api/v1/meter-integrations/[id]/__tests__/engine.integration.test.ts`** — real local Supabase, 7 cases: **fails closed** without `SMART_UTILITY_CREDENTIALS_KEY`; SSRF (http and private addresses rejected); credentials stored encrypted, no token returned, ciphertext hidden from API clients; poll sync stores readings once and is idempotent on re-sync; failure back-off, meters flagged and staff notified after repeated failures, recovery on reconnection; push providers refuse polled actions / poll providers refuse pushed payloads; revoke destroys stored credentials. (Also exercises ChirpStack push through the real ingest route, per its header.)
- **`apps/admin/app/api/v1/properties/[id]/municipal-submissions/__tests__/reporting.integration.test.ts`** — real local Supabase, 8 cases: unknown placeholders rejected; settings saved and preview matches what would be sent; scheduling refused before approval and approval of an outdated/draft preview refused; approval then scheduling; approval withdrawn and scheduling stopped on content change (custom message or new recipient); test send only to the signed-in user and no deliveries; without `SMART_UTILITY_AUTO_SUBMISSION_ENABLED` an approved automatic schedule still waits for approval; with the flag and a current approval the pack is scheduled and delivery sends the approved snapshot with CC.
- **`apps/admin/app/api/v1/meter-readings/[id]/__tests__/evidence.integration.test.ts`** — real local Supabase, 4 cases: person-entered readings start unverified; viewer cannot review, manager can verify, rejecting removes the reading from consumption; device readings not reviewable; evidence PDF renders for readers including viewers.
- **`apps/admin/app/api/v1/properties/[id]/utility-charges/__tests__/billing.integration.test.ts`** — real local Supabase, 6 cases: viewer can neither add tariffs nor generate charges; tariff history (new tariff closes the previous one the day before); DRAFT charges from actual consumption with the effective tariff, idempotently; approval refused without a calculated consumption; approve then DRAFT invoice (not issued) with usage and fixed lines for the right tenant; cannot invoice twice, void + regenerate.

Total counted this pass: 58 Vitest cases (23 + 5 + 2 + 3 + 7 + 8 + 4 + 6), 20 pgTAP assertions, 1 Playwright test. The integration files set `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321` and delete `RESEND_API_KEY` (engine/reporting/jobs; reporting also `RESEND_FROM_ADDRESS`) so email goes through the mock provider; the engine file deletes `SMART_UTILITY_CREDENTIALS_KEY` then sets a test key; the reporting file restores `SMART_UTILITY_AUTO_SUBMISSION_ENABLED` afterwards. `apps/admin/vitest.config.ts` runs with `fileParallelism: false`; the "never run vitest and Playwright concurrently against local Supabase" rule applies.

**Example reports:** running `evidence.test.ts` with `GENERATE_SMART_UTILITY_EXAMPLES=1` also writes `docs/examples/meter-evidence-report-example.pdf` and `docs/examples/municipal-reading-pack-example.pdf` (synthetic meter image and example data, labelled as samples). Without the variable the test writes nothing.

**Browser walk-through:** `apps/admin/e2e/smart-utilities.spec.ts` (1 Playwright test, timeout 240 s; run with `pnpm test:e2e` in `apps/admin`, i.e. `playwright test`): Utilities tab, Add Smart Meter wizard and catalogue honesty labels, a manual reading and its review, municipal template preview and approval, and a phone-width layout check. It writes 9 full-page screenshots to `docs/qa/smart-utilities-2026-10-10/` (`01-utilities-tab-empty` … `09-mobile-390px`). Its header says nothing in it sends email or uploads files.

**Blank external-service env vars when running e2e.** `apps/admin/playwright.config.ts` overrides only the demo-mode, Supabase and app-URL variables in `webServer.env`; it does not blank `RESEND_*`, `WHATSAPP_*`, `PAYFAST_*`, `CLOUDMERSIVE_API_KEY` or `GOOGLE_DOCUMENT_AI_*`, which the uncommitted `apps/admin/.env.local` defines (`SECURITY.md`, 2026-10-10 observation). Set them to empty strings in the shell that launches Playwright (e.g. `RESEND_API_KEY= RESEND_FROM_ADDRESS= WHATSAPP_ACCESS_TOKEN= … pnpm test:e2e`) so the dev server cannot reach real external services.
