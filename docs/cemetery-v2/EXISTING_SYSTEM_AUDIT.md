# Cemetery V2: audit of the existing system

Audit date: 2026-11-01. Audit only: nothing was changed in production, no migration was applied, and no account or
demo record was modified.

## How this audit was done

**Code inspected:**

- Worktree `<cemetery worktree>`, branch `audit/cemetery-v2`.
- It was created from `feature/cemetery-management` at `4612628`. That is production `main` `fd250a2` plus
  deployment notes and two live test specs.
- Paths below are relative to that worktree. `A/` = `apps/admin/`, and `M###` =
  `supabase/migrations/20260101000###_*.sql`.

**Production checks** were read-only SQL through `supabase db query --linked` against project `radqoboichldiucydrgy`,
plus anonymous HTTP requests to `https://proplyst.co.za`. All were run on 2026-11-01.

**Local test:**

- One write test ran on the **local disposable copy** of production data (`supabase_db_propvault_su`) inside a
  transaction that was rolled back (§1, finding 1). The rollback was confirmed by re-reading the row.
- Nothing was written to production.

**Labels** for each workflow:

- **Traced end-to-end:** UI or trigger → API → database → persistence → read-back.
- **Partially wired:** some links are missing.
- **Table/UI only:** objects exist but no working flow.
- **Absent.**

Static code reading (three parallel read-only code audits plus the auditor's own reading) is distinguished from
executed evidence (production queries, CI runs, live tests).

**Not checked:**

- Render and Cloudflare dashboards (no API access from this machine).
- Meta, Resend and PayFast account settings.
- The client's website (unknown).
- Mobile apps on devices.

---

## 1. Critical findings (fix or decide before V2)

| #   | Finding                                                                                                                                                                                                                                                  | Evidence                                                                                                                                                                                                                                                                                                                           | Severity                                                                     | Affects                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------ |
| 1   | **Any org manager can change their organisation's module switches and billing state**: `cemetery_enabled`, `utilities_enabled`, `status`, `trial_ends_at`, `overdue_since`                                                                               | Production catalog, _Verified_: `authenticated` holds UPDATE on these columns; the policy is `organizations_update_manager_plus` (`has_org_role(id,'manager')`); there is no guard trigger. Local copy: a manager session set `cemetery_enabled=true` and `trial_ends_at=2036-11-01` on its own org, `rows_updated=1`, rolled back | **High** (billing and entitlement bypass, own org only; no cross-org access) | All 17 orgs                    |
| 2   | **`main` CI never runs its real gates.** `ci.yml` `verify` fails at the first step (`format:check`, about 464–468 unformatted files), so lint, typecheck, unit tests, build, secret scan and `pnpm audit` never run on `main`. Only the `pgtap` job runs | `gh run list --branch main`: `fd250a2`, `0e0df7f` and `919215c` all failed; failing step "Format check" (_Verified_). Staging CI (`staging-verify.yml`) does run lint, typecheck, build, pgTAP, vitest and Playwright                                                                                                              | High (process)                                                               | Every deploy                   |
| 3   | **Rent schedules never become "overdue" over time.** Status is recomputed only on payment events, so overdue notices (`rent_schedules_overdue_unreminded`, M106:531) rarely fire                                                                         | `recompute_rent_schedule_status` M159:54-86; no sweep in `A/lib/systemJobs.ts` (static)                                                                                                                                                                                                                                            | Medium                                                                       | Rental orgs                    |
| 4   | **The PayFast billing webhook records the event before processing it.** If processing throws, PayFast's retry is treated as "already processed" and the payment is lost                                                                                  | `A/lib/billing.ts:968-983` then 1014/1095 (static)                                                                                                                                                                                                                                                                                 | Medium                                                                       | Proplyst subscription billing  |
| 5   | **Voiding an invoice doesn't reverse its journal,** and leaves the rent schedule `invoiced`                                                                                                                                                              | `void_invoice` M158:644-685 (static)                                                                                                                                                                                                                                                                                               | Medium                                                                       | Accounting, tax pack           |
| 6   | **Invoicing a rent schedule has no row lock or unique period key.** Two concurrent clicks can create two invoices and two journals                                                                                                                       | `invoice_rent_schedule` M038:87-139; no unique `(lease_id, period)` on `invoices` (static)                                                                                                                                                                                                                                         | Medium                                                                       | Rental orgs                    |
| 7   | **Org WhatsApp setting default mismatch.** Settings GET shows WhatsApp _off_ when no row exists, but dispatch treats a missing row as _on_                                                                                                               | `notification-settings/route.ts:66-67` vs `whatsappDispatch.ts:351` (static)                                                                                                                                                                                                                                                       | Medium (consent/UX)                                                          | Orgs that never saved settings |
| 8   | **Failed reminder sends are lost.** Rent and lease reminder markers are stamped outside the try block, so failures are never retried                                                                                                                     | `systemJobs.ts:508-512,555-559,600-604` (static)                                                                                                                                                                                                                                                                                   | Medium                                                                       | Rental reminders               |
| 9   | **Public `apply/*` routes have no rate limit,** including OCR (Google cost) and uploads; the limiter lets requests through when it errors                                                                                                                | `A/app/api/v1/apply/[token]/*`; `A/lib/rateLimit.ts:31-37` (static)                                                                                                                                                                                                                                                                | Medium                                                                       | Applicant intake               |
| 10  | **The Origin check is skipped for any `Authorization` header,** while the server client falls back to cookies for non-Bearer values. This becomes exploitable if a credentialed CORS booking API is ever added                                           | `A/proxy.ts:189`, `A/lib/supabase/server.ts:32-37` (static)                                                                                                                                                                                                                                                                        | Low today, **High for Phase 3**                                              | Future public API              |
| 11  | **No error tracking or alerting,** and no health endpoint                                                                                                                                                                                                | No Sentry etc. (static); `GET /api/health` and `/api/v1/health` return 404 (_Verified_)                                                                                                                                                                                                                                            | Medium (ops)                                                                 | All                            |

These are pre-existing issues. **None was introduced by the cemetery module**, and none was fixed during this audit.
Findings 1, 2, 10 and 11 are prerequisites in [IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md) Phase 0.

---

## 2. Existing cemetery module (migration 184)

**Deployment:** live since 2026-10-27, `main` `fd250a2`. It is enabled for exactly one org, the demo (_Verified_:
`cem_on = 1`).

### 2.1 Database objects (`supabase/migrations/20260101000184_cemetery_management.sql`)

| Object                                                                                                                                                                                                      | Lines                     | What it provides                                                                                                                                                                                                             | Gaps for V2                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `organizations.cemetery_enabled`                                                                                                                                                                            | 30                        | Module switch, default false                                                                                                                                                                                                 | Can be changed by any manager (finding 1); no admin UI                                                                             |
| Enums `cemetery_tenure_model` (`burial_rights`, `land_sale`), `grave_sale_status` (available/reserved/sold/unavailable), `grave_burial_status` (unused/occupied), `cemetery_sale_status` (active/cancelled) | 42-45                     | Sale status and burial status kept separate                                                                                                                                                                                  | `land_sale` is legally risky (LEGAL §1); there are no rights statuses                                                              |
| `cemeteries`                                                                                                                                                                                                | 51-69                     | Name, address, tenure, optional `rights_term_years`, `is_demo`                                                                                                                                                               | Term is informational only (shown on the sale page); no entrance location or map layer                                             |
| `cemetery_sections`                                                                                                                                                                                         | 71-87                     | Code, name, `sites_per_row` (schematic)                                                                                                                                                                                      | No geometry                                                                                                                        |
| `cemetery_purchasers`                                                                                                                                                                                       | 89-104                    | Name, phone, email, address, next of kin                                                                                                                                                                                     | Phone is free text (not E.164); **no ID number, consent or channel preference**                                                    |
| `cemetery_sites`                                                                                                                                                                                            | 106-140                   | Reference, row/position, dimensions, `site_type` (single/double/child/cremation), `max_interments`, status, list price, reservation (`reserved_for_purchaser_id`, `reserved_until`)                                          | **No latitude/longitude or polygon** ("not a survey or cadastral map", line 113); `reserved_until` is display-only, with no expiry |
| `cemetery_sales` + `cemetery_sales_one_active_per_site`                                                                                                                                                     | 145-172                   | Grant of rights / sale; **one active sale per site**; price, purchaser and site immutable (trigger 381-397)                                                                                                                  | The purchaser cannot change, so transfers need a new structure; no instalment schedule or due dates                                |
| `cemetery_payments`                                                                                                                                                                                         | 176-195                   | Append-only receipts (`GR-`); deposit flag; the trigger refuses overpayment, payments before the sale date and future dates (408-445)                                                                                        | **No refunds or reversals**; sequences are global across orgs                                                                      |
| `cemetery_burials`                                                                                                                                                                                          | 197-218                   | Interment register: deceased, dates, `interment_number`, `burial_order_number`, undertaker                                                                                                                                   | **Future dates refused** (460-474), so it cannot hold bookings; no status, time, contacts or documents                             |
| `cemetery_site_documents`                                                                                                                                                                                   | 222-236                   | Document _metadata_ (type, reference)                                                                                                                                                                                        | **No file storage** (comment at 220-221; route says so)                                                                            |
| `cemetery_site_events`                                                                                                                                                                                      | 242-260, triggers 482-597 | Immutable dated site history; chronology enforced against `cemetery_today()`                                                                                                                                                 | Fixed event-type list; must be extended for V2                                                                                     |
| `cemetery_sale_balances` view                                                                                                                                                                               | 269-279                   | Paid and balance per sale (security_invoker)                                                                                                                                                                                 | Needs refunds                                                                                                                      |
| `cemetery_org_ids(min_role)` + RLS                                                                                                                                                                          | 657-724                   | Read accountant+, write manager+, payments accountant+; support sessions excluded; explicit grants; no DELETE                                                                                                                | No finer roles (coordinator, customer service)                                                                                     |
| `cemetery_audit_trigger`                                                                                                                                                                                    | 605-647                   | Audit with column whitelist (no names in `audit_events`)                                                                                                                                                                     | Reuse for every V2 table                                                                                                           |
| Workflow RPCs                                                                                                                                                                                               | 732-1053                  | `cemetery_generate_sites`, `reserve_site`, `release_reservation`, `set_site_unavailable`, `cancel_sale`, `record_sale` (with deposit), `record_payment`, `record_burial` (requires an active sale and a free interment slot) | No transfer, surrender, refund, booking, hold or expiry functions                                                                  |

### 2.2 App layer

**API routes** (`A/app/api/v1/cemetery/`):

- `cemeteries` POST
- `purchasers` POST, `purchasers/[id]` PATCH
- `sales` POST, `sales/[id]/cancel` POST, `sales/[id]/payments` POST
- `sites/[id]` PATCH, `sites/[id]/reservation` POST/DELETE, `sites/[id]/availability` POST, `sites/[id]/burials` POST,
  `sites/[id]/documents` POST (metadata)

**Plumbing** (`A/lib/cemetery/http.ts:13-49`):

- every route returns 403 `cemetery_unavailable` when the module or role doesn't allow it;
- known database error codes are mapped in `A/lib/cemetery/errors.ts`.

**Pages** (`A/app/(dashboard)/cemetery/`):

- register: `page.tsx`, with the interactive schematic `CemeteryLayoutGrid`;
- `new`;
- `sites/[id]`, with history;
- `sales`, `sales/new` and `sales/[id]` (a printable grant record in the browser, not a PDF; land disclaimer at
  line 118);
- `receipts/[id]` (printable);
- `purchasers`, with new / detail / edit;
- `burials` (register);
- `reports` (12 months or year, month drill-down).

**Elsewhere:**

- the dashboard panel `CemeteryDashboardSection`;
- navigation in `A/app/(dashboard)/layout.tsx`, gated by `getCemeteryContext()` (`A/lib/cemetery/access.ts`).

### 2.3 Workflows (traced end-to-end, with executed evidence)

**Traced, with executed evidence:**

- set up cemetery and sections → generate sites;
- reserve → release;
- grant of rights with deposit → receipt;
- payment → receipt;
- refusals: double sale (409), overpayment (409), out-of-order and future dates;
- cancel sale (money already received is retained);
- withdraw / return a site;
- burial (an active sale and a free slot are required);
- 12-month reports and month drill-down;
- dashboard separation from rent;
- module off → 404 / 403;
- cross-org isolation.

**Evidence:**

- **pgTAP:** `supabase/tests/cemetery_management.test.sql` 68/68.
- **Staging CI** run `40490208536`: Playwright 93/93, pgTAP 1,724, vitest 1,618.
- **Production checks on 2026-10-27, as the demo login:**
  - `A/e2e-demo/cemetery-live.spec.ts`: dashboard, properties, 120 sites, history and reports, refusals,
    reserve/release.
  - `A/e2e-demo/cemetery-existing-org.spec.ts`, as an existing org: no cemetery access; property pages load.
  - The same day, a read-only check impersonated each of the 12 active members of existing orgs: each saw **0**
    cemetery rows.

**Not traced:** document upload (not built). Printing is browser print only.

### 2.4 Requested V2 capabilities already present

| Requested capability                          | What already exists                   |
| --------------------------------------------- | ------------------------------------- |
| Double-sale prevention                        | Database-enforced                     |
| Multiple interments                           | `max_interments`, `interment_number`  |
| Immutable site history                        | Status changes are recorded           |
| Reservations                                  | With holder and optional "until" date |
| Cancellation                                  | Deposit retained                      |
| Separate cemetery reporting                   | —                                     |
| Burial-rights terminology and land disclaimer | —                                     |
| Per-org module switch and RLS                 | —                                     |
| Burial register                               | Completed interments only             |

---

## 3. Demo account and dataset (production, read-only, 2026-11-01)

Organisation "Proplyst Property & Cemetery Demo", login `cemetery.demo@proplyst.co.za`. The last sign-in was
2026-10-30 06:29 UTC, which matches the client presentation.

| Check                                                              | Result                                                                                                                                                                                                               |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sites                                                              | 120                                                                                                                                                                                                                  |
| Status matrix                                                      | available/unused 30 · reserved/unused 10 · sold/unused 48 · sold/occupied 28 · unavailable/unused 4                                                                                                                  |
| Sales / receipts / burials / holders                               | 79 / 225 / 29 / 56 (all 56 holders have a phone)                                                                                                                                                                     |
| Site events                                                        | 140. One event after the 27 Oct verification: `returned_to_sale` for **A-019**, dated 2026-10-29, made by the demo login (presumably demo preparation). It explains 29 → 30 available and 5 → 4 unavailable          |
| Integrity: sold without an active sale / occupied without a burial | 0 / 0                                                                                                                                                                                                                |
| Documents                                                          | 0 (upload not built)                                                                                                                                                                                                 |
| **Reservations past their "until" date still marked reserved**     | **2: A-030 (until 2026-10-04) and B-035 (until 2026-10-19).** This demonstrates the gap: no expiry or lapse job. A-030's date had already passed when the demo year was seeded, so it is also a demo-plan data quirk |
| Invoice numbering after migration 185                              | Sequence 2486; 0 duplicate numbers; no invoices created by other orgs since 2026-10-27 (none since 2026-09-08 before that)                                                                                           |

The dataset was not modified.

---

## 4. Billing, accounting and payments

| Workflow                            | Status                                                    | Evidence                                                                                                                                                                                                                                       |
| ----------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rent schedule generation            | Traced end-to-end                                         | Render cron → `POST /api/v1/system/daily-jobs` → `A/lib/systemJobs.ts:214-226` → `generate_rent_schedules_for_lease` (M143:29-78). **Production:** 51 schedules generated in the last 7 days; last generated 2026-10-31 06:02 UTC (_Verified_) |
| Rent invoice creation               | Traced, **manual only**                                   | `rent-schedules/[id]/invoice` → `invoice_rent_schedule` (M038:87-139): Dr 1100 / Cr **4000 Rent Income**. No bulk or scheduled invoicing                                                                                                       |
| Manual invoices                     | Traced                                                    | `create_manual_invoice` M152, `issue_manual_invoice` M154 (also posts to 4000)                                                                                                                                                                 |
| Payment allocation                  | Traced                                                    | `record_invoice_payment` M158:347-469: row lock, no overpayment, partial payments; reversal M158:487                                                                                                                                           |
| Escalations                         | Table/UI only                                             | `lease_preparations.annual_escalation_pct` (document only). Schedules always copy `rent_amount` and are always monthly                                                                                                                         |
| Credit notes, write-offs, discounts | Absent                                                    | Line items require `unit_price >= 0` (M152:35-36)                                                                                                                                                                                              |
| Ageing and tenant statements        | Absent                                                    | Arrears are plain totals (`layout.tsx:447-478`)                                                                                                                                                                                                |
| Owner statements                    | Traced                                                    | `rent_collected` sums all `payment` journal debits per property (M156:70-75)                                                                                                                                                                   |
| Payment providers                   | PayFast only, **for Proplyst's own subscription billing** | Platform-wide credentials (`A/lib/providers/payfast.ts:53-64`). ITN: signature + `/validate` postback, **no source-IP or merchant-ID check**. No customer-to-org payments, mandates or debit orders. Card data: token + last 4 only (M113)     |
| Encrypted secrets                   | Table only                                                | `encrypted_secrets` (M027) is never written (TD-18). Production does have `supabase_vault 0.3.1` installed (_Verified_)                                                                                                                        |
| Module pricing                      | Absent                                                    | `cemetery_enabled` / `utilities_enabled` are plain columns, not linked to plans or add-ons                                                                                                                                                     |
| Promotions                          | SaaS-only                                                 | Referral attribution (M147); super-admin `discount_pct` and credits. No coupons or customer promotions                                                                                                                                         |

**Why the rent engine can't be reused for maintenance fees:**

- **The schema forces a lease.** `invoices.lease_id` and `tenant_id` are NOT NULL (M037:187-188), as are
  `rent_schedules.lease_id` and `leases.unit_id`.
- **Postings are hard-coded.** They use account `'4000'` / `rent_invoice` (M038:117, M154:154).
- **Reports and summaries read every invoice and schedule without filtering:**
  - dashboard KPIs (`dashboardKpis.ts:154-179`, `dashboard/page.tsx:913,1046`);
  - Reports monthly table (`reports/page.tsx:379-384,505-522`);
  - owner portfolio summaries (M166/M167);
  - owner statements (M156:70-75).
- **Consequence:** fake leases, units or tenants would appear in occupancy, plan limits, reminders and owner
  statements.

**Conclusion:** a separate cemetery billing ledger ([DATABASE_CHANGES.md](DATABASE_CHANGES.md) §5).

---

## 5. Communications

| Channel or feature              | Status                                   | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Email (Resend)                  | Traced end-to-end                        | `dispatchEmail` (`A/lib/emailDispatch.ts:578-688`): duplicate check, suppression list, preferences for 4 templates, audit. Svix-signed webhook with forward-only status (`:714-826`). **Templates are hard-coded TypeScript**, one platform sender, no retries. Production: 8 emails in 60 days; the 6 bounces all went to the test domain `uat-proplyst.invalid` (_Verified_)                                                                                |
| WhatsApp (Meta Cloud API v21.0) | Outbound traced; inbound partially wired | `dispatchWhatsApp` (`A/lib/whatsappDispatch.ts:316-463`); 13 approved templates hard-coded in `whatsappTemplates.ts:64-195`. **One platform-wide number** (env); `from_number` stored as the placeholder `+27000000000`. Signature-checked webhook, but only the first event per batch is processed. No STOP handling; failures not saved or retried. Production: **1 WhatsApp message ever** (2026-09-09) (_Verified_)                                       |
| SMS                             | **Absent**                               | No provider, table, env var or enum value                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Phone normalisation             | Partially wired                          | `normalizePhoneToE164` (`A/lib/phone.ts:16-31`) is used only by profile completion; tenant and purchaser phones are free text                                                                                                                                                                                                                                                                                                                                 |
| In-app notifications            | Traced (staff only)                      | `notifications` (M039), `notifyPropertyStaff`. Push: token registration only, nothing sends                                                                                                                                                                                                                                                                                                                                                                   |
| Announcements                   | In-app only                              | No email/WhatsApp, no segmentation beyond one property, no scheduling                                                                                                                                                                                                                                                                                                                                                                                         |
| Consent and preferences         | Partially wired                          | Per-user `notification_preferences` and per-org settings. **No contact-level consent** for people without a login (cemetery purchasers have none); no unsubscribe links; quiet-hours columns never read                                                                                                                                                                                                                                                       |
| Scheduling                      | Traced                                   | One Render Cron Job (dashboard-configured) → `daily-jobs`, `CRON_JOB_SECRET` bearer with constant-time compare. **Production:** `system_jobs.daily_run` audited daily at about **06:02 UTC (08:02 SAST)**; latest 2026-11-01 06:01 UTC (_Verified_). That corrects the docs, which say about 02:00 SAST. No pg_cron or pg_net in production (_Verified_: extensions are btree_gist, citext, pg_stat_statements, pgcrypto, plpgsql, supabase_vault, uuid-ossp) |
| Retrying outbox                 | Municipal packs only                     | `municipal_submission_deliveries` (M175:648-669): attempts, backoff 60/360/1440 minutes, claim step. **The pattern to reuse**                                                                                                                                                                                                                                                                                                                                 |
| Message metering                | Absent                                   | `usage_type` has `email_sent` / `whatsapp_sent`, but nothing writes them                                                                                                                                                                                                                                                                                                                                                                                      |

---

## 6. Storage, documents and PDFs

| Area                   | Status            | Evidence                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storage                | Traced end-to-end | One private bucket `documents` (M015; 25 MB; PDF/JPEG/PNG/HEIC/WebP/DOCX). Client writes removed (M171); `storage_path_in_org()` CHECKs (M172). Server-side upload → **Cloudmersive scan (3.5 MB free-tier cap; 413 above it)** → `storeScannedUpload` (`A/lib/protectedStorage.ts:147-190`). Signed URLs 300–600 s. **No signed upload URLs** (forbidden by a guard test) |
| `documents` table      | Traced            | `property_id` NOT NULL (M008), so it cannot hold cemetery documents without a schema change                                                                                                                                                                                                                                                                                |
| Retention and deletion | Absent            | No document delete route or retention job; account deletion anonymises the person but keeps files                                                                                                                                                                                                                                                                          |
| PDF generation         | Partially wired   | pdfkit (Helvetica) for tenant invoices, subscription invoices, utility statements and municipal reports. Leases are DOCX only. **Cemetery sale record and receipts are browser print, not PDF.** No QR library, verification endpoint or e-signature                                                                                                                       |
| Video                  | Absent            | No video types; 25 MB cap; uploads buffered in server memory                                                                                                                                                                                                                                                                                                               |

---

## 7. Auth, roles, RLS, public access and external API

**Roles:**

- `organization_member_role`: principal, manager, agent, accountant, viewer (M016:10).
- `has_org_role`: about 563 references across 109 migration files.
- Property roles (M063) and admin roles (M002) also exist.
- Owners and tenants are separate identities, invited with 7-day hashed tokens.
- **There is no permission or capability table.**
- An unknown role fails safe to viewer level.

**Feature flags:** set only in SQL, with no Super Admin UI. Any manager can change them (finding 1).

**Public token pattern:** traced end-to-end for applicant intake.

- `create_application_access_token` (M132:239-283) uses 32 random bytes, stores only the SHA-256, expires in 14 days,
  and revokes on re-issue.
- Lookups are SECURITY DEFINER functions returning only the needed columns.
- **This is the pattern to reuse for grave-location, certificate-verification, feedback and media links,** with rate
  limiting added (finding 9).

**External API: confirmed absent.** A client website cannot call Proplyst today:

- no CORS headers;
- the Origin check blocks cross-site cookie POSTs;
- `X-Frame-Options: DENY` and `frame-ancestors 'none'` rule out embedding;
- no API keys or OpenAPI spec.

The only machine-to-machine entry point is meter ingest (`pmi_` bearer tokens with rate limits), which is a pattern to
reuse for org API keys.

**Support sessions** are read-only and excluded from cemetery data.

---

## 8. Maps, mobile and other

**Maps:**

- `mapbox-gl` is used only for the property map (`A/components/dashboard/PropertyMap.tsx`).
- Mapbox geocoding fills `properties.latitude/longitude numeric(9,6)` (M061).
- The Mapbox token is a public `NEXT_PUBLIC_` value; it should be restricted to Proplyst's domains.
- PostGIS is not installed.

**Mobile:**

- `apps/android`: native Kotlin, 43 screens, no Play release yet.
- `apps/ios`: SwiftUI on branch `ios/native-app`, not on a device.
- `apps/mobile`: reference only.
- **None of them has cemetery screens.** Burial coordinators would use the responsive web app in Phase 1.

---

## 9. Production health (read-only, 2026-11-01)

| Check                                                               | Result                                                                                    |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `/`, `/login`, `/privacy`, `/terms`                                 | 200, 0.30–0.88 s                                                                          |
| Cemetery API without a session (`POST /api/v1/cemetery/purchasers`) | 401, as expected                                                                          |
| Migration head / orgs / cemetery enabled                            | `20260101000185` / 17 (16 customer + demo) / 1                                            |
| Daily job                                                           | Ran today 06:01 UTC; 51 rent schedules generated in 7 days; last rent reminder 2026-10-29 |
| Invoice numbering                                                   | Sequence 2486, no duplicates                                                              |
| Email / WhatsApp                                                    | All recent bounces are to the deliberate test domain; WhatsApp barely used                |
| `main` CI                                                           | Failing at the format check since at least 2026-09-21 (finding 2)                         |
| Health endpoint / error tracking                                    | None (finding 11)                                                                         |

**Not verified:** Render service health and logs, Cloudflare settings, backup status. Backups were last checked
2026-10-27: 8 daily, PITR off.

---

## 10. What V2 could break, and how to avoid it

| Risk                                                                                      | Where                                                | Mitigation                                                                                        |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Cemetery charges leaking into rent reports, owner statements or the tax pack              | Reusing `invoices` / `rent_schedules` / account 4000 | Separate cemetery ledger; dedicated accounts if posted (DATABASE_CHANGES §5)                      |
| Changing shared enums (`organization_member_role`, `notification_category`, `usage_type`) | All orgs                                             | Capability table; no shared-enum changes in V2                                                    |
| Shared WhatsApp number and email domain reputation hit by cemetery marketing              | Rental reminders of every org                        | Per-org WhatsApp Business account before marketing; SMS on the client's own gateway account       |
| "Fixing" the WhatsApp settings default                                                    | Silently turns off rental reminders                  | Decide explicitly; out of V2 scope                                                                |
| Longer daily job (one sequential HTTP request)                                            | All jobs time out together                           | A separate cemetery job endpoint and cron schedule; the outbox processes in batches               |
| Duplicate-send race (select-then-insert)                                                  | Messages                                             | Unique `(org_id, idempotency_key)` in the new outbox                                              |
| Public endpoints with no rate limit or monitoring                                         | New public pages and APIs                            | Rate limiting + error tracking + a health endpoint in Phase 0                                     |
| Credentialed CORS combined with the Origin-bypass rule (finding 10)                       | Booking API                                          | Use a hosted booking page (no CORS) first; any API uses cookieless bearer keys on a separate path |
| `main` CI not gating                                                                      | All deploys                                          | Make the format check pass (format-only commit) or move it after the gates, in Phase 0            |
