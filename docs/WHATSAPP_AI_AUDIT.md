# WhatsApp integration and AI property-management assistant: audit and plan

Written 2026-11-21 on local branch `feature/whatsapp-ai-assistant`, which is cut from `cemetery/product` (494a4cd:
production `main` 8f62e46, plus Phase 0, plus cemetery 191–216). Nothing in this document has been pushed, merged or
deployed. No live message was sent, and no production data or configuration was read or changed.

**How to read the labels.**

- **Verified** means inspected in code or executed in this session, with the evidence named.
- **Derived** means calculated from verified inputs.
- **Likely** means a strong basis, but not executed.
- **Unknown** means the item names what would settle it.

"Production" means Render plus Supabase project `radqoboichldiucydrgy`. **No claim about production behaviour below
was observed in production.**

---

## Update 2026-11-22 (b): security hardening, WhatsApp reliability, assistant and copilot improvements

Same branch and worktree. Still **local only**: nothing committed, pushed, merged or deployed, no
live message sent, no production data read or changed. Where this section changes a status, it
wins over the sections below.

### Status changes

| ID                                                      | Was         | Now                                                                                                                                         | Evidence                                                                                                            |
| ------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| SEC-02 money data visible across properties             | Open        | **Fixed** (220), plus a **new cross-org write defect** fixed                                                                                | `security_hardening_220.test.sql` 30/30; red on p0 at 219 for 18 checks, including org B overwriting org A's budget |
| SEC-02b WhatsApp bodies readable by any viewer          | —           | **Fixed** (221: managers only)                                                                                                              | `whatsapp_outbox_consent_221.test.sql`                                                                              |
| SEC-03 rate-limit abuse with the anon key               | Open        | **Fixed** (code + 222, applied after the deploy)                                                                                            | pgTAP checks; `rateLimit.test.ts`                                                                                   |
| SEC-04 tenant self-update of any column                 | Open        | **Fixed** (220 trigger)                                                                                                                     | Checks 23–30 (tenant changed own status/org on 219)                                                                 |
| SEC-05 195 functions callable with the anon key         | Open        | **Fixed** (220): 25 allow-listed remain; unguarded compliance, checkout-expiry and audit-writer functions closed; default privileges closed | `function_privileges_allowlist.test.sql` 17/17 (red on 219 for 12)                                                  |
| WA-08 settings show WhatsApp off while sends default on | Open        | **Display fixed** (settings now show the real default); the default itself is the owner's decision (D4)                                     | `notification-settings` route + panel                                                                               |
| WA-09 tenant consent record                             | Open        | **Done** (221: `tenant_consent_events`, preferences, STOP/START recorded, portal + staff routes)                                            | pgTAP 221; integration test                                                                                         |
| WA-10 outbox / retry / dead letter                      | Open        | **Done** (221 + `lib/whatsappOutbox.ts` + cron route)                                                                                       | pgTAP 221 (claim lease, backoff, dead letter, requeue); `whatsappOutbox.unit.test.ts`                               |
| OPS-02 no alerting on job failure                       | Open        | **Done** for scheduled jobs (`system_job_runs`, stale daily run alert, dead-letter notifications)                                           | `systemJobRuns.unit.test.ts`                                                                                        |
| TD-90 media, approval notice, multi-tenancy             | Open        | **Done** (see TD-90 update)                                                                                                                 | Integration tests below                                                                                             |
| Cemetery reservation expiry pgTAP failure               | Unexplained | **Test-isolation bug** (selected sites by reference across all orgs); fixture scoped to its own orgs; 29/29                                 | `cemetery_reservation_expiry.test.sql`                                                                              |

### What was built

- **Security (220, 222).** See `docs/SECURITY_HARDENING_2026-11-22.md`. The limiter always uses
  the service-role client (38 call sites).
- **WhatsApp reliability (221).**
  - **Outbox.** Every outbound message is recorded before the send, with its payload. A transient
    failure stays queued and is retried after 1, 2, 4 and 8 minutes; the fifth failure, or a
    permanent provider error (HTTP 4xx except 408/429), dead-letters it.
  - **Re-checks before each retry:** STOP, Meta's 24-hour window for free text, and template
    approval.
  - **Requeue.** A manager can re-queue a dead-lettered template.
  - **Retention.** Payloads are cleared on send, on cancellation, and after 30 days for dead
    letters.
  - **Monitoring.** Delivery and read statuses from Meta's webhooks were already tracked; they now
    also show in Conversations → Delivery.
  - **Cron:** `POST /api/v1/system/whatsapp-outbox` every 5 minutes. It also runs the health check
    (stale daily run → `ERROR_ALERT_EMAIL`; dead letters → one notification to the org's managers)
    and the payload purge.
- **Media.** A photo from a verified tenant is:
  - downloaded from Meta (Meta media hosts only, 5 MB cap, JPEG/PNG/HEIC/PDF);
  - malware-scanned, and refused if no scanner is configured;
  - stored in the private bucket and attached to the tenant's open ticket as a document.
- **Assistant.**
  - **Follow-ups:** numbered menu answers, and "what needs fixing?" for vague reports, whose answer
    becomes the ticket. A photo goes onto the ticket just created. Emergencies and "person" always
    win.
  - **isiZulu:** keyword routing (draft lists). Reply catalogue held until a first-language review.
  - **Tenancy selection:** explicit selection for a number verified for several tenancies. The
    stored menu is redacted, so no org sees another org's rentals.
  - **Tenant preferences:** language, reminders, assistant on/off, consent.
  - **Vendor-neutral classifier registry** (`lib/ai/intentClassifier.ts`).
  - **Approval notices:** fixed-wording notice to the tenant when a request is approved or declined
    (WhatsApp inside the window, otherwise in-app).
- **Copilot.**
  - **New answers:** reminder delivery status, inspections, per-property issues, portfolio summary
    (its money totals use the now property-scoped summary function).
  - **Tenant updates:** prepared for approval only. On approval: a portal announcement, plus
    WhatsApp to tenants inside the 24-hour window.
  - **Inspections:** approving a request with a date schedules it and tells the tenant.
  - **Optional automatic overdue reminders** for managers (`auto_overdue_reminders`). Still logged
    and idempotent.
- **Dashboard.**
  - **Inbox:** tenant and property context panel; phone layout where the thread replaces the list.
  - **Approvals:** tenant-update text and an inspection date picker.
  - **New tabs:** Activity (done / failed / rejected actions with results) and Delivery
    (managers: provider status, template approvals, 7-day outcomes, failed and retrying messages,
    re-queue).
  - **Settings:** new toggles (recorded consent, tenant notices, automatic reminders).

### Requirement changes that altered existing tests (no assertion was weakened)

- `whatsappDispatch.test.ts`: a provider-accepted message is now `sent` (was `queued` until Meta's
  callback).
- `whatsappDispatch.failureHandling.test.ts`:
  - a network failure is now `queued_for_retry` (outbox) instead of a final `send_failed`;
  - settling goes through `whatsapp_record_send_result`;
  - a new test covers a permanent failure being dead-lettered.
- `tenants_isolation.test.sql` 8–9: the tenant self-edit now changes `phone`. Editing `full_name`
  was the SEC-04 hole.
- `rateLimit.test.ts`: the stub is injected through `options.client` (the signature lost the
  client argument). A new test covers the service-role default.
- Two cemetery pgTAP files grant EXECUTE on their `pg_temp` helpers (default privileges changed in
  220).

### Test results (local p0 database and host; not production)

| Gate                                                                                                                                             | Result                                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript (`tsc --noEmit`, admin, clean install, no incremental cache)                                                                          | **Pass: 0 errors**                                   | The earlier "273 errors" came from a stale `zod` link and a stale `.tsbuildinfo`, not the code                                                                                                                                                                                                                                                                                                                              |
| ESLint (96 changed files)                                                                                                                        | **Pass**                                             |                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Prettier (96 changed files)                                                                                                                      | **Pass**                                             |                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `next build` (production)                                                                                                                        | **Pass** (11 min 50 s)                               |                                                                                                                                                                                                                                                                                                                                                                                                                             |
| pgTAP, whole suite at head 222 (141 files, 2,673 planned checks)                                                                                 | **140 pass, 1 fails**                                | `invoice_number_resync`: leftover data from an interrupted vitest run (environment)                                                                                                                                                                                                                                                                                                                                         |
| New pgTAP: `security_hardening_220` (30), `function_privileges_allowlist` (17), `whatsapp_outbox_consent_221` (31)                               | **Pass**; red on 219 where applicable                |                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Rollbacks 220, 221, 222                                                                                                                          | **Executed on p0 and reapplied** (twice)             | 217 rollback written, not executed                                                                                                                                                                                                                                                                                                                                                                                          |
| Vitest, targeted: every file that imports changed code or touches the changed database areas (51 files, 430 tests)                               | **50 files / 423 tests pass; 1 file / 7 tests fail** | `municipal-submissions/reporting.integration`: **fails identically at the base commit** `494a4cd` (same database, same day). Not caused by this work; likely depends on today's date relative to billing-cycle day 25 (TD-93)                                                                                                                                                                                               |
| Vitest unit (no database): assistant context, outbox, classifier registry, copilot, job health, failure handling, rate limit, intents, providers | **139/139**                                          |                                                                                                                                                                                                                                                                                                                                                                                                                             |
| UI smoke (Playwright, production build, synthetic org, 1280×800 and 390×844)                                                                     | **Pass**                                             | Inbox, thread with tenant panel, Approvals (tenant update, date picker), Activity, Delivery (status + dead letter), Settings at both sizes. On the phone the thread replaces the list and has a Back link. No console errors, no 5xx, no horizontal page overflow. The existing onboarding-tour popover covers the Approve and Re-queue buttons for a brand-new user until it is skipped (existing behaviour, noted for UX) |
| Full serial vitest suite (263 files)                                                                                                             | **Not run to completion**                            | Environment (see below); must run in CI                                                                                                                                                                                                                                                                                                                                                                                     |
| Live Meta WhatsApp                                                                                                                               | **Not tested**                                       | Supervised procedure prepared                                                                                                                                                                                                                                                                                                                                                                                               |

**Performance defect found by the tests and fixed.**

- **Cause:** the first SEC-02 version checked property access per row. Listing a 444-invoice
  organisation took 4.7 s and the API hit the 8 s statement timeout (`invoiceBalances`, both
  budget route suites and the invoice access suite failed).
- **Fix:** read policies now use set-based helpers (`caller_accessible_property_ids`,
  `caller_accessible_lease_ids`) evaluated once per statement. The same query takes 182 ms, and
  those suites pass.

### Environment blockers (not code defects)

- **Docker Desktop's CLI stopped responding** (no output even for `docker ps`; a 23-minute wait
  did not recover it). I did not restart it: other projects' containers depend on it. The
  containers kept serving, so:
  - pgTAP and migrations ran over p0's database port with a Node `pg` client;
  - vitest ran on the host with a fetch rewrite from the tests' hardcoded port 54321 (the main
    repo's stack on this laptop) to p0's 55321.
- **The full serial vitest suite (263 files) does not finish on this laptop** (8 files in 25
  minutes, then it stalled in the property-photos test). The files that exercise changed code ran
  instead (list in the results). **The full suite must run in CI before deploying.**
- **`invoice_number_resync.test.sql` fails after an interrupted vitest run.** That run left
  `INV-ORGB-<timestamp>` invoices whose numeric suffix exceeds the invoice sequence. The check
  scans every invoice in the database; on a fresh database it passes (it passed at head 220 before
  that run).

### Still not done or not verified

- **Not verified against real Meta:** nothing in this update. The supervised test is in
  `docs/PILOT_ROLLOUT_PLAN.md` §5.
- **Owner decisions:** D1–D7 in the pilot plan (deploy, selected-staff behaviour change, WhatsApp
  default, AI vendor, isiZulu review).
- **Open technical debt:** TD-91 (remaining org-level tables), TD-92 (account deletion and
  conversation data), TD-93 (isiZulu draft, UAT window caveat, full suite in CI).
- **Cost.** AI usage is still metered and budget-capped by `meteredAiCall` (204/208) for every
  vendor. Rules mode costs R0. The cost estimates in the previous update are unchanged: no new
  model calls were added, and approval notices are free-text inside the window, not paid
  templates.

---

## Update 2026-11-22: defects fixed, assistant and copilot built

Same branch and worktree, still **local only**: nothing committed, pushed, merged or deployed, no live message sent,
no production data read or changed. Sections 1–13 below are the 2026-11-21 audit and are kept as written; where this
update changes a status, the table here wins.

### Status changes

| ID                                                                         | Was          | Now                                                              | Evidence                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DATA-01 overdue never set by date                                          | Open         | **Fixed** (218 + daily job)                                      | pgTAP `overdue_and_coowner.test.sql`: before 218 the 10-day-late schedule stayed `invoiced` and the overdue sweep found nothing (8 of 14 checks failed on p0 at head 216); after 218, 19/19 pass                                          |
| COOWN-01 removed co-owner keeps access (new ID; found 2026-10-24)          | Suspected    | **Verified, fixed** (218)                                        | Same test: before 218 a removed co-owner could still select the property, its units and its leases; after 218 they cannot, the remaining co-owner keeps access, staff grants are untouched, and each removal is written to `audit_events` |
| WA-03 concurrent duplicate sends                                           | Partly fixed | **Fixed** (218 unique index)                                     | Index `whatsapp_messages_outbound_once_idx`; migration refuses to apply if duplicates already exist                                                                                                                                       |
| WA-09 no STOP handling                                                     | Open         | **STOP/START fixed** (219); per-tenant consent record still open | Integration test: STOP blocks templates (`opted_out`), START lifts it                                                                                                                                                                     |
| AI-01 assistant balance wrong                                              | Open         | **Fixed** (`lib/ai.ts` uses the invoice ledger)                  | AI route test fixture now needs a real issued invoice; the old assertion only passed because of the defect                                                                                                                                |
| WA-13 inbound never answered (§2 "Partial")                                | Open         | **Built**: tenant assistant + staff inbox (219)                  | Integration tests below                                                                                                                                                                                                                   |
| SEC-02, SEC-03, SEC-04, SEC-05, OPS-01, OPS-02, WA-08, WA-10, WA-11, WA-12 | Open         | **Still open**                                                   | Not touched this pass                                                                                                                                                                                                                     |

### What was built

- **Migration 218** (`20260101000218_overdue_coowner_whatsapp_dedupe.sql`, rollback in `supabase/rollback/`):
  `mark_overdue_rent_schedules()` re-runs the existing single status formula for invoiced, past-due schedules;
  triggers remove an `owner` grant when the share is deleted or moved or the owner login is unlinked, plus a one-off
  clean-up of stale owner grants; outbound one-per-(entity, template) unique index. All functions service-role only.
- **Migration 219** (`20260101000219_tenant_messaging_assistant.sql`): `tenant_messaging_settings`,
  `whatsapp_channel_blocks`, `tenant_conversations`, `tenant_conversation_messages`, `assistant_actions`; staff-only
  RLS (org role + property access to the tenant, same rule as `tenants`); writes only through the service role or five
  SECURITY DEFINER functions that check role and property access themselves; EXECUTE revoked from anon.
- **Daily job** (`lib/systemJobs.ts`): marks overdue by date first, then sends reminders using each organisation's
  settings. No settings row = the old behaviour. Overdue notices go out automatically only up to
  `overdue_notice_max_days` late (default 14), so switching on date-based overdue never mass-messages old arrears.
- **Tenant WhatsApp assistant** (`lib/tenantAssistant/`): runs only for a sender matched to exactly one tenant through
  an OTP-verified number; off by default per organisation. Intents: balance, next payment, how to pay, "I paid",
  lease details, report a repair (deduplicated, urgent → also a person), repair status, photos, documents (list +
  portal link, or 15-minute links if enabled), inspection request, latest utility statement, handover. Legal,
  dispute, complaint, hardship, lease-change and "person" always hand over. Every fact comes from a database read for
  that tenant; the model (when enabled) only picks an intent, is metered by 204/208, and is overridden by the safety
  rules. Replies use Meta's free-text window only (the tenant just wrote).
- **Staff side**: `/conversations` page (inbox, take over / hand back / close, reply inside the 24-hour window,
  approvals, settings) and APIs `GET /api/v1/conversations`, `GET|PATCH /api/v1/conversations/:id`,
  `POST /api/v1/conversations/:id/reply`, `GET /api/v1/assistant-actions`, `POST /api/v1/assistant-actions/:id/decide`,
  `GET|PUT /api/v1/organizations/:orgId/tenant-messaging-settings`.
- **Manager copilot** (`lib/managerCopilot.ts`, wired into the existing assistant drawer for staff): unpaid this
  month, overdue rent, open maintenance, leases ending in 60 days, alerts, conversations waiting, pending approvals,
  and "send overdue reminders", which only prepares a batch for a manager to approve; the approved batch uses the
  daily job's own idempotency key, so nobody is reminded twice. All reads use the staff member's own RLS client.

### Known limits of what was built

- **Photos are not downloaded.** The Meta media id is recorded against the tenant's latest open ticket. Downloading
  needs Meta's media endpoint plus the malware scanner and was not built.
- **No tenant notification when a manager approves a held repair**: outside the 24-hour window that needs the
  `maintenance_request_update` template wired with its variables; not done.
- **Unverified or ambiguous senders get no reply** (no organisation can be chosen without guessing). A generic
  "verify your number in the portal" reply is a product decision.
- **No outbox/retry queue**: a reply that fails to send is marked failed and visible in the inbox; nothing resends it.
- **English only.** The cemetery assistant's multilingual routing was not ported.
- **Manager financial totals are not offered** by the copilot while SEC-02 is open.
- **Live Meta behaviour is unverified**: all assistant tests use the mock provider (no network); the real-payload
  webhook tests cover parsing and signatures only.

### Automated tests run on 2026-11-22 (disposable p0 stack, Docker runner; not production)

| Gate                                                                                                                                                                                                                              | Result                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pgTAP, new: `overdue_and_coowner` (19), `tenant_messaging_assistant` (24), `job_function_privileges` (13, SEC-01 from 2026-11-21)                                                                                                 | All pass at p0 head 219. The 218 test was run against head 216 first and failed 8 of 14 checks, proving both defects                                                                                                                                                                                                                                                                                                                           |
| pgTAP, whole suite (138 files, 2,567 planned checks)                                                                                                                                                                              | 137 files pass. `cemetery_reservation_expiry` errors on existing p0 data ("grave site A-003 is reserved"); it touches no object changed by 217–219, so this is **Likely** p0 data left by earlier cemetery e2e runs, not a regression. Not re-verified on a reset stack                                                                                                                                                                        |
| vitest, 13 files (WhatsApp dispatch, webhook route with real Meta payloads + HMAC, failure handling, batching, reminder outcome, AI routes, daily jobs, LLM, tenant assistant intents / model step / end-to-end, copilot routing) | **176/176 pass**, run one file at a time with 60 s timeouts. Run in parallel with the default 5 s timeouts, 17 DB-backed tests timed out on this laptop (same files, no assertion changes)                                                                                                                                                                                                                                                     |
| eslint on every changed file                                                                                                                                                                                                      | 0 errors                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| prettier on every changed file                                                                                                                                                                                                    | clean                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tsc --noEmit` (apps/admin)                                                                                                                                                                                                       | **Partial only.** In the runner it timed out twice (25 and 58 min), and then the Docker engine stopped answering. On the host it completed with 273 errors, **0 in any changed file**. All 273 cascade from `zod` not resolving inside `packages/*` on the host install (17 × TS2307 "Cannot find module 'zod'", then 202 × TS18046 'unknown' in untouched utility routes). A clean full type check still has to run in CI or a healthy runner |

Test changes made, and why:

- `whatsappDispatch.failureHandling.test.ts`: the fake database client learned the new STOP-list table (it throws on
  unknown tables by design).
- `ai/__tests__/assistant.route.test.ts`: staff answers now come from the copilot (new wording asserted, plus the
  tenant name), and the tenant fixture gained the issued invoice that the ledger balance needs (AI-01).
- No assertion was removed or weakened.

### Estimated monthly running cost (assumptions stated; not measured)

**AI.** Anthropic list prices as stored in `ai_model_prices` (cached 2026-11-03, **re-check before go-live**),
R16.69/US$. Both assistants send the model one short classification request per message (the model never writes
replies), so the copilot now uses Haiku, not the Sonnet tool-use design §10 assumed.

| Portfolio   | Tenant messages (6 per unit, Haiku: 800 in / 60 out) | Copilot questions (Haiku: 500 in / 10 out) | AI total    |
| ----------- | ---------------------------------------------------- | ------------------------------------------ | ----------- |
| 100 units   | 600 × R0.0018 ≈ R1.10                                | 300 ≈ R0.28                                | **≈ R1.40** |
| 1,000 units | 6,000 ≈ R11.02                                       | 1,000 ≈ R0.92                              | **≈ R12**   |

In "rules" mode the AI cost is R0. Budgets, hard limits and rate limits from 204/208 cap any organisation.

**WhatsApp (Meta).** **Likely, not confirmed on Meta's own rate card:** South African utility templates were reported
at US$0.0095 per delivered message from 1 Oct 2026 (≈ R0.16), and service replies inside the 24-hour window are free for
the first 1,000 per phone number per month, then charged. Because Proplyst uses **one shared number for all
organisations**, that 1,000 allowance is shared platform-wide. Templates at ≈ 1.4 per unit per month (rent reminder,
some overdue notices, lease expiry): **≈ R22 / month for 100 units, ≈ R222 for 1,000 units**. Assistant replies:
free up to the shared 1,000, then the service rate (**Unknown**: settle from WhatsApp Manager → pricing for ZA).

---

## 1. Executive summary

1. **Critical security defect, fixed on this branch (SEC-01).**
   - **What:** four `security definer` job functions are executable by the public `anon` key. They return every
     organisation's rent schedules, leases and trial organisations.
   - **Verified on the disposable p0 stack:** an anon call returned 16 rows across 13 organisations.
   - **Production:** the same migrations are applied there (head 185), so it is **Derived** that production is exposed
     too. It was not tested.
   - **Fix:** migration 217. It needs owner approval to deploy (§12).
2. **WhatsApp is a working one-way notification channel with real reliability gaps.** Seven gaps are fixed on this
   branch (WA-01 to WA-07); none of them needs Meta credentials.
3. **WhatsApp cannot hold a two-way conversation today.** These pieces don't exist:
   - a reply path (`sendFreeformMessage` has no caller);
   - a conversation or handover model;
   - STOP / opt-out handling;
   - per-tenant consent;
   - a 24-hour-window tracker.

   The cemetery module on this branch already built all of these (migration 197), but its tables are keyed to cemetery
   customers. The plan (§8) is to generalise that design rather than build a third stack.

4. **An AI assistant already exists, but it is a keyword mock.**
   - There is no model call, and its write path is hard-disabled.
   - The tenant balance it shows is computed differently from the tenant's own payments page (D4).
   - A metered, deny-by-default AI layer and an Anthropic Haiku intent provider exist on this branch (204/208), built
     for the cemetery assistant.
   - The plan reuses that layer. The model only chooses an intent; every figure in a reply comes from authorised
     database tools. That design is what makes invented balances impossible by construction.
5. **The blockers to a live AI assistant are decisions, not code.** All of them are the owner's:
   - choosing the AI vendor and approving offshore processing of tenant personal information (POPIA s72);
   - updating the privacy notice and processor list;
   - an API key;
   - Meta template approvals for any new outbound messages.

---

## 2. Existing architecture (Phase 1)

**Verified** by reading the code. Two read-only audit agents did the module-by-module tracing; every finding below
that this document relies on was re-checked directly, as noted.

| Layer      | What exists                                                                                                                                                                                                                                                                                                                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App        | Next.js monorepo, `apps/admin`: staff dashboard, tenant portal `(tenant)/*`, owner portal, platform admin, ~300 API routes under `app/api/v1`. Native Android (Kotlin) and iOS (SwiftUI, branch `ios/native-app`) clients call the same API.                                                                                                          |
| Data       | Supabase Postgres, RLS everywhere, 216 migrations on this branch (185 in production).                                                                                                                                                                                                                                                                 |
| Identity   | Four session resolvers: staff `resolvePortalSession`, tenant `resolveTenantSession` (several tenancies, cookie-pinned), owner `resolveOwnerSession`, platform admin (AAL2). RLS helpers: `has_org_role` (021/055/057/115), `has_property_access` (063/064), `has_tenant_property_access` (101).                                                       |
| Domain     | Properties/units, tenants, leases + rent schedules, invoices with a ledger as the source of truth (158/159), tenant payment reports, bank/cash reconciliation, maintenance tickets, inspections (staff only), Smart Utilities (175–183), documents with protected storage (171/172).                                                                  |
| Jobs       | One manually configured Render cron POSTs `/api/v1/system/daily-jobs` (cron secret). It runs subscription lifecycle, rent-schedule generation, compliance reminders, rent-due/overdue/lease-expiry WhatsApp reminders, owner monthly summaries, Portfolio Intelligence (rules engine) and Smart Utility jobs. The schedule is not in version control. |
| Messaging  | Email via Resend (or mock). WhatsApp via Meta Cloud API directly (`lib/providers/whatsapp.ts`, `lib/whatsappDispatch.ts`), one shared platform number, 13 approved templates.                                                                                                                                                                         |
| AI         | `lib/ai.ts` (context assembly), `lib/providers/llm.ts` (mock only), `/api/v1/ai/*`, `AssistantDrawer` in the staff and tenant layouts. On this branch also `lib/ai/costControl.ts` (204/208) and the cemetery assistant (206/212/213).                                                                                                                |
| Monitoring | `console.*` and `audit_events`. Phase 0 (on this branch) adds `/api/health` and `app_error_events`. No alerting.                                                                                                                                                                                                                                      |

### Functionality status

**Confirmed working in code and tests:**

- rent ledger and invoices;
- payment reports;
- maintenance (tenant + staff);
- tenant portal reads;
- daily jobs;
- outbound WhatsApp template dispatch with idempotency, preference checks, the template-approval gate and the UAT
  redirect;
- the inbound webhook with signature check, sender resolution and delivery-status tracking;
- Smart Utility statements.

"Confirmed" means unit/integration tests exist and pass in earlier recorded runs (TESTING.md); none of it was
re-observed against a live Meta account.

**Partial:**

- Leases: no renewal flow, and no automatic expiry (a lease stays `active` after `end_date`; D11).
- Rent: "overdue" status is only set when a payment is recorded, never by date (D3).
- Inspections: staff-only, thin UI, `inspection_photos` unused.
- The AI assistant: mock.
- Inbound WhatsApp: recorded, never answered.

**Broken (fixed on this branch):** see §6 (WA-01 to WA-07) and §7 (SEC-01).

**Missing:**

- an online rent payment link (PayFast is used for subscriptions only; tenants pay by EFT and report it);
- inspection reminders;
- tenant utility-reading requests;
- daily staff summaries;
- WhatsApp STOP / opt-out and tenant consent;
- a two-way WhatsApp conversation;
- human takeover;
- inbound media download;
- per-org automation rules.

---

## 3. Findings by severity

The IDs are used throughout this document.

| ID      | Severity     | Status                        | Finding                                                                                                                                        |
| ------- | ------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| SEC-01  | **Critical** | Fixed (migration 217)         | Job/listing functions are executable by anon and leak every org's data                                                                         |
| WA-01   | High         | Fixed                         | Mock provider's webhook signature check returns true in production builds                                                                      |
| WA-02   | High         | Fixed                         | Only the first message/status of a batched Meta delivery is processed                                                                          |
| SEC-02  | High         | Open                          | Financial-summary RPCs ignore selected-property restrictions (D2)                                                                              |
| DATA-01 | High         | Open                          | "Overdue" rent is never set by date, so overdue reports and reminders under-count (D3)                                                         |
| AI-01   | High         | Open                          | Existing assistant's tenant balance disagrees with `/my-payments` (D4)                                                                         |
| WA-08   | High         | Open                          | Org settings UI shows WhatsApp "off" by default while the dispatcher sends by default                                                          |
| WA-09   | High         | Open (planned, migration 218) | No STOP/opt-out handling and no tenant WhatsApp consent record; tenants without a portal account cannot opt out at all                         |
| WA-03   | Medium       | Fixed                         | Message recorded only after the send: duplicate sends after a DB error, and a wide race window                                                 |
| WA-04   | Medium       | Fixed                         | `.maybeSingle()` idempotency check re-sends once any duplicate exists                                                                          |
| WA-05   | Medium       | Fixed                         | Status/inbound DB write errors ignored after the idempotency row is written, so the event is lost permanently; transient failures answered 400 |
| WA-07   | Medium       | Fixed                         | Reminder "sent" markers stamped even when the send failed                                                                                      |
| SEC-03  | Medium       | Open                          | `check_rate_limit` is anon-executable with any bucket key, so anyone can lock another user out of rate-limited actions                         |
| SEC-04  | Medium       | Open                          | `tenants_update_self` lets a tenant rewrite any column of their own row through PostgREST (D7)                                                 |
| SEC-05  | Medium       | Open                          | 114 of 245 `security definer` functions are anon-executable; most check `auth.uid()` internally, but none have been triaged                    |
| OPS-01  | Medium       | Open                          | Dashboard/accounting/reports read without an `org_id` filter or paging: mixed totals for multi-org users, silent truncation at 1,000 rows (D6) |
| OPS-02  | Medium       | Open                          | No alerting on daily-job failure; cron schedule not in version control                                                                         |
| WA-06   | Low          | Fixed                         | `provider_event_at` recorded our time, not Meta's; Meta error codes dropped                                                                    |
| WA-10   | Low          | Open                          | `PLATFORM_WHATSAPP_NUMBER` is a placeholder (`+27000000000`) on every stored row                                                               |
| WA-11   | Low          | Open                          | One global template language (`en_US`); no per-tenant language                                                                                 |
| WA-12   | Low          | Open                          | Cemetery and property modules have separate WhatsApp webhooks; a single Meta app has one callback URL                                          |

D-numbers refer to the core-domain audit (the agent report, re-checked as noted in §7).

---

## 4. WhatsApp integration findings (Phase 2)

These are the 15 points the brief asks about.

| #   | Check                                 | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Meta app config, webhook verification | GET handshake (`hub.verify_token`) and POST HMAC-SHA256 (`X-Hub-Signature-256`, timing-safe) are implemented and tested with real Meta-shaped payloads (`webhooks/whatsapp/__tests__/route.test.ts`). **Unknown** whether production's Meta app is configured: a code comment says Render "now carries real Meta credentials", but PUBLIC_UAT_REPORT.md recorded it as undetermined with 0 `whatsapp_messages` rows. Settled by checking the Render env and the Meta dashboard. |
| 2   | Incoming messages                     | Recorded in `whatsapp_webhook_events` (always) and `whatsapp_messages` (when the sender resolves to exactly one entity). Before this branch only the first message per delivery was handled (WA-02, fixed), and media arrived as empty bodies (fixed: `[image] caption`, media id kept).                                                                                                                                                                                        |
| 3   | Outgoing delivery                     | `dispatchWhatsApp` is the single send path: template only, idempotent per (entity, template), org + user preference checks, approval gate, UAT redirect with a two-key production guard. Reliability defects WA-03/04 fixed.                                                                                                                                                                                                                                                    |
| 4   | Templates, 24-hour window             | 13 templates in `whatsappTemplates.ts`, all marked approved (owner-confirmed 2026-08-27). Free-text sending exists in the provider but has **no caller**, and nothing tracks the customer-service window. Required for AI replies (§8).                                                                                                                                                                                                                                         |
| 5   | Phone matching, identity              | Identity comes only from `verified_phone_numbers` (OTP flow, migration 106), never from message content. Exactly one match resolves; 0 or 2+ are recorded but not attributed. **Correct and conservative.** Older comments claimed the OTP flow didn't exist; corrected on this branch.                                                                                                                                                                                         |
| 6   | Property and lease association        | A resolved sender maps to a tenant entity only; the lease/property is not attached at inbound time. The assistant must resolve the tenancy from the tenant id the same way `resolveTenantSession` does, including multiple tenancies.                                                                                                                                                                                                                                           |
| 7   | Multi-tenant (org) isolation          | One shared number for all orgs (WHATSAPP.md §0). Rows are org-scoped with RLS (`has_org_role`); the sender lookup function is service-role only (revoked from anon in 040). Cross-org and same-org resolution are tested. The cemetery module instead uses a per-org number (197); see WA-12.                                                                                                                                                                                   |
| 8   | Delivery status tracking              | Forward-only status ranking with timestamp columns. Fixed on this branch: all statuses in a batch (WA-02), Meta's own timestamp and error code (WA-06), and no lost update on a DB error (WA-05).                                                                                                                                                                                                                                                                               |
| 9   | Retry, dedup, idempotency             | Inbound: `whatsapp_webhook_events (provider_name, provider_event_id)` unique. Outbound: check-then-insert, now record-before-send (WA-03). There is **no outbound retry queue**: a failed send is retried only if its trigger fires again (daily reminders now do, WA-07). Concurrent duplicates are still possible until migration 218 adds a unique index.                                                                                                                    |
| 10  | Media                                 | Inbound media is labelled and its Meta media id kept in the ledger payload. **Not downloaded**: that needs Meta's authenticated media endpoint plus the existing malware scanner (ClamAV, not configured in production). Outbound media: none.                                                                                                                                                                                                                                  |
| 11  | Opt-in/out, preferences               | `notification_preferences.whatsapp_enabled` (needs a portal account) and an org-level setting. **No STOP keyword, no tenant consent record** (WA-09). Applicants have a consent table (135); tenants do not. UI/dispatcher default mismatch (WA-08).                                                                                                                                                                                                                            |
| 12  | Errors, monitoring                    | Send failures are logged and now leave a visible `failed` row; webhook DB failures now return 500 so Meta redelivers. No dashboard or alert on failure rates (OPS-02).                                                                                                                                                                                                                                                                                                          |
| 13  | History, conversation storage         | `whatsapp_messages` holds both directions per org. There is no conversation entity or thread, and no UI to read inbound messages.                                                                                                                                                                                                                                                                                                                                               |
| 14  | Scheduled notifications               | Rent due (3 days), overdue, lease expiry (30 days), owner monthly summary: all through the daily job. Before WA-07 a failed send used up the reminder permanently.                                                                                                                                                                                                                                                                                                              |
| 15  | Human takeover, escalation            | **None** on the property side. Cemetery has `state in ('assistant','handover','closed')` with staff takeover (197).                                                                                                                                                                                                                                                                                                                                                             |

**Can the existing infrastructure carry two-way AI conversations without duplication?**

- **Partly.** Webhook verification, sender resolution, status tracking and the dispatcher are sound foundations and
  should be kept.
- **Missing pieces:**
  - a conversation record with a state (assistant / handover / closed);
  - the last-inbound time, for the 24-hour window;
  - a free-text reply path through the dispatcher;
  - STOP handling;
  - an outbox with retries.
- **Recommendation:** generalise the cemetery module's outbox, STOP and handover design (197) into platform-level
  `messaging_*` tables. The property module would then be its first non-cemetery user, and the cemetery tables would
  migrate onto it later, rather than a third WhatsApp stack being created.

---

## 5. What was fixed on this branch, and how it was tested

| ID     | Change                                                                                                                                                                             | Files                                                                                    | Tests added                                                                                |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| WA-01  | Mock signature check returns `false` when `NODE_ENV=production`.                                                                                                                   | `lib/providers/whatsapp.ts`                                                              | `providers/__tests__/whatsapp.batching.test.ts`                                            |
| WA-02  | `splitWebhookPayload()` yields one payload per message/status, keeping Meta's envelope and metadata; the processor loops; `alreadyProcessed` only if all events were already seen. | `lib/providers/whatsapp.ts`, `lib/whatsappDispatch.ts`, `packages/types/src/whatsapp.ts` | batching unit tests; two DB-backed route tests (batched statuses, batched inbound + photo) |
| WA-03  | `queued` row inserted before calling Meta; provider id attached after; a provider failure marks the row `failed` with a generic reason; a unique violation answers `already_sent`. | `lib/whatsappDispatch.ts`                                                                | four new cases in `whatsappDispatch.failureHandling.test.ts`                               |
| WA-04  | Idempotency check uses `.neq('status','failed').limit(1)`.                                                                                                                         | `lib/whatsappDispatch.ts`                                                                | same file                                                                                  |
| WA-05  | Status/inbound write errors undo the ledger row and throw; route answers 400 only for non-JSON bodies, 500 otherwise, and no longer echoes DB errors.                              | `lib/whatsappDispatch.ts`, `app/api/v1/webhooks/whatsapp/route.ts`                       | existing 400 test still applies                                                            |
| WA-06  | Meta status timestamp used for `provider_event_at` and transition columns; failure reason recorded as `code: title`.                                                               | same                                                                                     | DB-backed batched-status test                                                              |
| WA-07  | Reminder markers stamped only when sent or permanently unsendable; staff notified once per entity (`notifyPropertyStaff({ onceOnly })`); counters count real sends.                | `lib/systemJobs.ts`, `lib/notify.ts`                                                     | `lib/__tests__/reminderOutcome.test.ts`                                                    |
| SEC-01 | Revoke EXECUTE from public/anon/authenticated on the four job functions; service role keeps it.                                                                                    | `supabase/migrations/20260101000217_revoke_public_job_functions.sql`                     | `supabase/tests/job_function_privileges.test.sql` (13 checks, including a real anon call)  |

**Portability.** The WhatsApp and job fixes are application code only. The property WhatsApp files on this branch
are identical to production `main` apart from one `export`, so they can be cherry-picked onto `main` independently of
the undeployed cemetery and Phase 0 work. Migration 217 is numbered after cemetery's 216. Deploying it ahead of
186–216 would need `supabase db push --include-all`, or a renumbering decision (§12).

---

## 6. Security and data-isolation findings

### SEC-01 (Critical): job functions callable with the public key

**Verified on p0** (head 216):

- `has_function_privilege('anon', …, 'execute')` is true for `rent_schedules_due_soon`,
  `rent_schedules_overdue_unreminded`, `leases_expiring_unreminded`, `trials_expiring_soon` and `check_rate_limit`.
- In a rolled-back transaction as `anon`:
  - `rent_schedules_due_soon(3650)` returned 16 rows from 13 organisations;
  - `trials_expiring_soon(3650)` returned 52 rows of organisation ids and legal names.

**Root cause:** migration 024's default privileges grant EXECUTE on every future function to anon and authenticated.
`revoke … from public` (used in 098/104/121/155) does not remove those direct grants.

**Impact:** anyone with the anon key can call `POST /rest/v1/rpc/rent_schedules_due_soon`. The anon key ships in every
browser bundle and app build. The response exposes cross-tenant lease ids, rent amounts, due dates and customer
organisation names.

**Fix:** migration 217 for the four listing functions. `expire_trials_and_suspend_overdue` is _not_ anon-executable on
p0 (one agent's claim was checked and found wrong).

**Production:** not tested. It is **Derived** to be exposed, because these grants come from migrations 024/076/106
and nothing up to 216 revokes them.

### Other security findings

- **SEC-03 (Medium):** `check_rate_limit` is anon-executable with any bucket key, so an attacker can exhaust a victim's
  `ai-message:<uid>` or `phone-verify-request:<id>` bucket.
  - **Why it was not fixed here:** about 40 routes pass the user's own session client to `rateLimitOrRespond`, so
    revoking needs the limiter to switch to the service-role client first. The existing unit tests stub the passed
    client.
  - **Recommended:** change `rateLimitOrRespond` to use `getServiceRoleClient()`, update its tests, then revoke.
- **SEC-02 (High, open):** `owner_financial_summary` / `owner_portfolio_financial_summary` (170) check
  `has_org_role(…,'viewer')` only. Staff restricted to selected properties can read every property's figures.
  - The AI manager assistant must not expose these until fixed.
  - Source: the agent report, file references checked.
- **SEC-04 (Medium, open):** the `tenants_update_self` policy is `using (user_id = auth.uid()) with check (user_id =
auth.uid())` (056:104-107). **Verified.** No column grant or guard trigger was found.
  - A tenant can change `full_name`, `status`, `id_number_ref` and `org_id` directly through PostgREST.
  - Fix: a `before update` trigger that allows only the profile columns the route allows.
- **SEC-05 (Medium):** 114 of 245 `security definer` functions in `public` are anon-executable (**Verified**, p0
  catalog query). Many legitimately check `auth.uid()`. They need a one-off triage and a pgTAP test that fails on any
  new anon-executable definer function that is not on an allow-list.
- **AI isolation:** the existing assistant reads through the caller's own RLS-bound client, which is correct. Its
  tenant RLS (109) does not check tenancy status, so ended tenants can still use it.

---

## 7. Recommended AI assistant architecture (Phase 3–4)

### Principles

These carry over from the cemetery assistant, which has passed six verifier rounds.

1. **The model never states a fact.**
   - It returns a validated intent with arguments (JSON schema, structured outputs).
   - The reply is a reviewed template filled by a database tool running under the requester's permissions.
   - Balances, dates, statuses and payment confirmations therefore cannot be invented.
   - A model answer that fails validation falls back to the deterministic keyword router.
2. **Deny by default and metered.** Every call goes through `meteredAiCall` (204/208). An org without a budget, or
   over its hard limit or rate limit, gets the rules router, never an error.
3. **Permission-scoped tools.**
   - Tenant tools run as the resolved tenant: WhatsApp sender → `verified_phone_numbers` → tenant →
     `getTenancyLeaseIds()`.
   - Manager tools run with the staff user's own Supabase client, so RLS and `has_property_access` apply; there is no
     service-role read path.
   - A tool that the role cannot use is never offered to the model.
4. **Actions are proposals.**
   - Anything that writes is stored as a pending action. It is executed by the existing API route for that action, as
     the confirming human, after an explicit confirmation.
   - This is the existing `/api/v1/ai/messages/[id]/confirm` design, currently disabled.
   - Financial adjustments, refunds, lease changes, legal notices, contractor spend, tenant record changes and bulk
     sends outside policy always need manager approval; they are never auto-executed.
5. **Prompt-injection posture.**
   - Tenant text is untrusted data. It never reaches a system prompt, and it can at worst change which intent is
     chosen.
   - Tool arguments are validated with regex and an allow-list.
   - The model never sees other tenants' data, because the tools cannot return it.
   - Replies the assistant sent are not fed back to the model, since they can contain balances.
6. **Human handover** is an intent, plus the conversation state `handover`. While in handover the assistant stays
   silent and staff reply from a conversation inbox. Grief, disputes, legal matters, complaints, payment disputes and
   "speak to a person" always hand over.

### Model choice

| Route                                     | Model                                                            | Why                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Tenant WhatsApp intent routing            | `claude-haiku-5-5`, effort low, thinking off                     | Short classification task; ≈R0.002 per message (§10).                          |
| Manager dashboard questions with tool use | `claude-sonnet-5-5`                                              | Multi-step questions over several tools; still inexpensive at manager volumes. |
| Escalation (monthly report narrative)     | `claude-opus-5-5`, only when a manager asks for a written report | Highest quality where a human reads a long text; never on the tenant path.     |

The provider is configured per environment (`*_AI_PROVIDER` = mock | anthropic) and the model per org. Prices live in
`ai_model_prices`.

### Tenant-facing intents → existing data sources

| Intent                 | Source (reuse, do not rebuild)                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| balance / outstanding  | `loadInvoicesWithBalances` (`lib/invoicing.ts:127`). **Not** `assembleTenantContext` (AI-01) and **not** `rent_schedules.status='overdue'` (DATA-01).     |
| next payment date      | `rent_schedules` for the tenant's leases, next unpaid due date                                                                                            |
| payment link           | **No rent payment gateway exists.** Answer with the org's EFT details and the portal "report a payment" link; a real payment link is a product decision   |
| lease expiry / renewal | `leases.end_date`; renewal → handover to a manager (no renewal feature exists)                                                                            |
| report maintenance     | Proposal → existing `tenant-portal/maintenance-tickets` POST semantics, deduplicated (same unit + open ticket with similar text within 24 h → link to it) |
| maintenance status     | tenant-visible `maintenance_tickets` (RLS 049)                                                                                                            |
| inspection             | handover (tenants have no inspection access today)                                                                                                        |
| utility statement      | `tenant-portal/utility-statements` (approved/sent statements only; tenants cannot read meters or prepaid balances)                                        |
| documents              | tenant-visible `documents` + `createProtectedSignedUrl` (short-lived link)                                                                                |
| rules / FAQ            | staff-approved answers, generalised from cemetery 212                                                                                                     |
| human                  | handover                                                                                                                                                  |

### Manager-facing questions → existing sources

| Question                               | Source                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Which tenants haven't paid this month? | `properties/[id]/tenant-payment-status` logic, ledger-based (per property; aggregate over accessible properties)               |
| Send reminders to overdue tenants      | Proposal → bulk `dispatchWhatsApp` of the approved `rent_overdue_notice` template, after confirmation, idempotent per schedule |
| Outstanding maintenance                | `maintenance_tickets` via the user's client                                                                                    |
| Leases expiring within 60 days         | `leases` via the user's client (not the service-only `leases_expiring_unreminded`)                                             |
| Income and outstanding                 | `owner_portfolio_financial_summary` (**only after SEC-02 is fixed**)                                                           |
| Which properties need attention?       | `portfolio_insights` (rules engine)                                                                                            |
| Monthly portfolio report               | `ownerSummary.ts` + financial summary; optional Opus narrative over those numbers only                                         |

### Automated workflows

All of these run through the existing daily job and the outbox. Each is idempotent by (entity, template, period).

- **Already scheduled:** rent-due, overdue and lease-expiry reminders, payment confirmations.
- **Planned:**
  - date-based overdue detection (fixes DATA-01);
  - inspection reminders;
  - tenant utility-reading requests (only for meters without telemetry);
  - daily and monthly manager summaries (in-app/email first: no Meta template needed).
- **Per-org configuration:** an `automation_rules` table (enabled, offset days, channel, escalation after N days),
  editable by managers, with the platform's approved templates as the only content.

---

## 8. Database changes required

All additive. Nothing is dropped or rewritten.

| Migration | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Status                        |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 217       | Revoke anon/authenticated EXECUTE on the four job functions (SEC-01)                                                                                                                                                                                                                                                                                                                                                                                                   | Written, not applied anywhere |
| 218       | WhatsApp foundation: unique partial index on outbound `whatsapp_messages (related_entity_type, related_entity_id, template_name) where direction='outbound' and status<>'failed'` (pre-check for existing duplicates first); `whatsapp_channel_blocks` (STOP/START per number); `whatsapp_conversations` (number, org, tenant, state assistant/handover/closed, `last_inbound_at`, assigned staff); tenant WhatsApp consent (generalise `applicant_whatsapp_consents`) | Planned                       |
| 219       | `messaging_outbox` (channel-neutral, claim with `FOR UPDATE SKIP LOCKED`, retries with backoff, quiet hours), generalised from cemetery 197                                                                                                                                                                                                                                                                                                                            | Planned                       |
| 220       | `assistant_settings` (per org: mode off/rules/ai, model, handover message), `assistant_faq` (approved answers), `assistant_actions` (pending proposals: kind, payload, requested_by, approved_by, executed_at, idempotency key)                                                                                                                                                                                                                                        | Planned                       |
| 221       | `automation_rules` + date-based overdue marking function (DATA-01)                                                                                                                                                                                                                                                                                                                                                                                                     | Planned                       |
| 222       | SEC-02 fix (property access in the financial-summary functions), SEC-03 revoke after the limiter change, SEC-04 tenant self-update guard                                                                                                                                                                                                                                                                                                                               | Planned                       |

The AI usage ledger, budgets, prices and alerts already exist (204/208).

## 9. API endpoints and background jobs required

| Endpoint / job                                           | Purpose                                                                                                                    |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/webhooks/whatsapp` (existing)              | After recording an inbound message from a resolved tenant, enqueue an assistant turn (not inline: Meta expects a fast 200) |
| `POST /api/v1/system/assistant-turns` (cron/queue)       | Process pending turns: understand → tool → reply through the outbox                                                        |
| `POST /api/v1/system/messaging-outbox` (cron, 1 min)     | Drain the outbox with retries; needs a Render cron entry                                                                   |
| `GET/PATCH /api/v1/conversations[/id]`                   | Staff inbox, take over, hand back, close                                                                                   |
| `POST /api/v1/conversations/[id]/reply`                  | Staff free-text reply inside the 24-hour window; template outside it                                                       |
| `GET/PUT /api/v1/organizations/[orgId]/assistant`        | Assistant settings and approved FAQ                                                                                        |
| `GET/PUT /api/v1/organizations/[orgId]/automation-rules` | Automation rules                                                                                                           |
| `POST /api/v1/ai/actions/[id]/approve` / `reject`        | Manager approval of proposed actions (replaces the disabled confirm route)                                                 |
| Platform admin → AI usage (exists on this branch)        | Budgets, spend, refusals                                                                                                   |

## 10. Estimated operating costs

### AI

Anthropic first-party list prices (cached 2026-11-03, **re-check before go-live**), at R16.69/US$ (`ai_cost_settings`).

| Route                        | Tokens per unit (assumption)            | US$ per unit                       | R per unit |
| ---------------------------- | --------------------------------------- | ---------------------------------- | ---------- |
| Tenant message, Haiku 5.5    | 800 in / 60 out                         | (800×0.10 + 60×0.50)/10⁶ = 0.00011 | ≈R0.0018   |
| Manager question, Sonnet 5.5 | 12,000 in / 1,200 out (two tool rounds) | (12,000×2 + 1,200×10)/10⁶ = 0.036  | ≈R0.60     |
| Monthly report, Opus 5.5     | 20,000 in / 3,000 out                   | (20,000×4 + 3,000×20)/10⁶ = 0.14   | ≈R2.34     |

**Monthly cost by portfolio size.** Volumes are assumptions; the client has given none.

| Portfolio   | Tenant messages (6/tenant) | Manager questions | Reports   | AI total / month |
| ----------- | -------------------------- | ----------------- | --------- | ---------------- |
| 100 units   | 600 → ≈R1                  | 300 → ≈R180       | 5 → ≈R12  | **≈R190**        |
| 1,000 units | 6,000 → ≈R11               | 1,000 → ≈R600     | 20 → ≈R47 | **≈R660**        |

- **Second-method check.** R0.0018 × 600 = R1.08, and R0.60 × 300 = R180. Prompt caching of the stable system prompt
  and tool definitions would lower the manager figure further; none is assumed.
- **Takeaway:** the manager assistant, not tenant WhatsApp, drives AI cost. A per-org budget with a hard limit is
  already enforced by 204/208.

### WhatsApp (Meta)

- **Likely**, from Meta's per-message pricing model as last known, not checked today:
  - replies inside a customer-service window that the tenant opened are free;
  - utility templates sent inside an open window are free;
  - template messages outside a window are charged per message, by category (utility vs marketing) and by the
    recipient's country.
- **Unknown:** the current South African rates. Settled by Meta's current rate card for ZA in the WhatsApp Manager.
- An AI that answers tenant-initiated questions mostly incurs _no_ Meta charge. Scheduled reminders are charged
  utility templates, as they already are today.

## 11. Implementation priorities

1. **Now (owner approval to deploy):**
   - SEC-01 (217), plus a production privilege check before and after.
   - Cherry-pick WA-01 to WA-07 onto `main`.
2. **Next, still no AI vendor needed:**
   - 218 (STOP, consent, conversations, outbound unique index) and WA-08 (one default for WhatsApp, decided by the
     owner);
   - SEC-02/03/04, DATA-01 and AI-01 (switch the existing assistant to the ledger balance).
3. **Then:**
   - outbox 219 and staff conversation inbox (human takeover works before any AI);
   - property assistant in rules mode (deterministic intents above), behind `assistant_settings.mode`.
4. **AI mode, after the decisions in §13:**
   - Haiku intent routing for tenants;
   - Sonnet manager assistant with read-only tools;
   - then approval-gated actions.
   - Evaluation set of at least 100 tenant conversations, including injection and hallucination probes, before any
     org is switched on (the cemetery eval harness `lib/cemetery/messaging/eval` is the template).
5. **Automation rules** and the new scheduled workflows.

## 12. Automated test results

This section records the state when the document was written. See WORKLOG.md for the final run.

- **Written:**
  - 3 new test files: provider batching/media/signature; reminder outcome; job-function privileges (pgTAP).
  - 2 new DB-backed route tests.
  - 5 new failure-handling cases.
  - Existing tests kept: one fake client was updated to the new query chain; no assertion was removed or weakened.
- **Run: BLOCKED.**
  - The laptop's Docker engine (which hosts the disposable p0 Supabase stack and the Linux runner used for tsc,
    eslint and vitest) stopped answering API calls mid-session, with free RAM at 31–170 MB.
  - The host cannot substitute: `packages/validation` lacks `zod` on the host, and 127.0.0.1:54321 on the host is the
    owner's primary stack, which must not be used for tests.
  - **To unblock:** restart Docker Desktop (this also restarts other projects' containers, so it needs the owner's
    go-ahead), then run, in `p0-runner`: `bash /gates.sh "<changed files>" "<test files>"`, and the pgTAP runner after
    applying 217 to p0.
- **What was executed:** the p0 catalog privilege queries and the rolled-back anon calls that verify SEC-01, before
  Docker stopped responding.

## 13. External configuration, credentials and decisions required

| Item                                                                                                                                               | Who                           | Blocks                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------ |
| Approve deploying migration 217 (and its numbering ahead of 186–216, or bundle with them)                                                          | Owner                         | SEC-01 in production           |
| Confirm whether Render production has `WHATSAPP_ACCESS_TOKEN` / `PHONE_NUMBER_ID` / `WEBHOOK_SECRET`                                               | Owner (Render dashboard)      | Knowing whether WA-01 was live |
| Real platform WhatsApp number to replace `+27000000000`                                                                                            | Owner                         | WA-10                          |
| WhatsApp default for orgs that never saved settings (on or off)                                                                                    | Owner (product/POPIA)         | WA-08                          |
| AI vendor choice and written approval for offshore processing of tenant personal information (POPIA s72), privacy-notice and processor-list update | Owner + legal                 | Any AI mode                    |
| `ANTHROPIC_API_KEY` in Render, and an approved paid evaluation budget                                                                              | Owner                         | AI mode, real evaluation       |
| Meta template approval for any new outbound message (assistant handover notice outside the window, inspection reminder, utility-reading request)   | Owner (Meta WhatsApp Manager) | Those workflows                |
| Render cron entries for the outbox and assistant-turn jobs                                                                                         | Owner (Render)                | Outbox, assistant              |
| Rent payment link (gateway, or keep EFT + report)                                                                                                  | Owner (product)               | "Approved payment links"       |
| ClamAV in production                                                                                                                               | Owner (Render)                | Downloading inbound media      |
