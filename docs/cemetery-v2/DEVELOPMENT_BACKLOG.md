# Cemetery product: development backlog and roadmap (2026-11-08)

**Context:** this backlog replaces the pilot milestone order as the build sequence. The architecture, database design
and estimates in the other cemetery-v2 documents still apply.

**Rules for every slice:**

- an additive migration;
- pgTAP for RLS, isolation and invariants;
- a rollback script;
- no client-specific rules in code;
- mock providers only;
- nothing is deployed or merged without the owner's approval.

**Estimates** are developer-days (dd), _Assumption_, for one developer who knows the codebase.

## Starting point (verified 2026-11-08)

| Item                    | State                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production code         | `origin/main` = `8f62e46`. Migrations go up to 185. Production `/api/health` returns 404, so Phase 0 is **not deployed**                                                                                                                                                                                                                                        |
| Phase 0                 | Branch `phase0/security-reliability` holds migrations 186–190, pushed nowhere. On a fresh disposable stack, pgTAP passes in full: 111 files, 1,827 tests                                                                                                                                                                                                        |
| **Phase 0 drift**       | Phase 0 forked at `fd250a2`. `main` has 8 commits since, including the repo-wide Prettier pass, Next 16.4.5 and dependency patches. A trial merge conflicts in **16 files**: package.json, the lockfile, cemetery pages, smart-utility files and docs. The branch must be **rebased or merged onto `main` and re-verified before deployment** (estimate 1–2 dd) |
| Security defect (TD-77) | Live in production: policy `organizations_update_manager_plus` lets a manager set the module flags, status and trial dates on their own organisation. The fix is migration 186, still undeployed                                                                                                                                                                |
| Slice 1                 | Pricing catalogue (migration 191) on `feature/cemetery-pricing-catalogue`, from Phase 0                                                                                                                                                                                                                                                                         |

## Backlog

**Legend:** **Dev-block** = client input needed before building. **Live-block** = client or legal input needed before
go-live.

| #   | Slice                                                                                                                                                                                                                                       | Builds on | dd           | Dev-block               | Live-block                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------ | ----------------------- | --------------------------------------- |
| 0   | **Integrate Phase 0 with `main`**, re-verify, owner-approved deploy                                                                                                                                                                         | —         | 1–2 + deploy | —                       | Owner approval                          |
| 1   | **Pricing catalogue** (DB): price books, items, % fees, discounts, packages, VAT, quotes                                                                                                                                                    | 0         | done         | —                       | Real price list                         |
| 2   | Pricing API + tablet-friendly staff screens (books, items, packages, VAT settings, quote preview)                                                                                                                                           | 1         | 5–8          | —                       | —                                       |
| 3   | **Cemetery record import:** CSV/Excel upload → preview → row-level validation → commit as one batch → batch rollback (`cemetery_import_batches`)                                                                                            | 0         | 8–12         | Sample export (format)  | Validated data                          |
| 4   | Tenant branding: logo in protected storage, colours, registration/VAT numbers; PDF receipts and sale records from templates                                                                                                                 | 0         | 6–10         | —                       | Branding assets                         |
| 5   | Customers and families: rights holders, beneficiaries, authorised representatives, contacts with E.164 phones, consent records                                                                                                              | 0         | 6–9          | —                       | Consent wording                         |
| 6   | **Cemetery ledger:** invoices from quote snapshots, payment allocation, balances, statements, per-org numbering, credit notes and manual charges (reason + approval), idempotency keys                                                      | 1, 5      | 15–22        | —                       | Invoice wording, tax treatment          |
| 7   | Recurring maintenance billing: per-grave or per-account plans, idempotent monthly run keyed (org, account, period), suspend and close                                                                                                       | 6         | 6–9          | Billing rules           | Rules confirmed                         |
| 8   | **FNB statement import and reconciliation:** CSV/OFX parser, file and transaction de-duplication, exact-reference auto-match, staff confirmation queue. A payment is never marked received without a matched bank line or recorded evidence | 6         | 8–12         | Sample statement export | FNB export confirmed                    |
| 9   | Burial calendar: operating days, slots, capacity, exceptions, approval vs automatic mode per tenant, exclusion constraint, staff reschedule/cancel, burial-service invoice on approval                                                      | 1, 6      | 18–24        | —                       | Operating rules                         |
| 10  | Documents: upload with malware scan into private storage, death certificate verification record (staff), versions                                                                                                                           | 0         | 6–9          | —                       | Document list                           |
| 11  | Grave-rights documents: provisional and final, versioned templates, approval, gated issuance, PDF, token verification                                                                                                                       | 4, 6, 10  | 10–14        | —                       | **Attorney-approved wording and rules** |
| 12  | Messaging outbox: channel-neutral, retries, quiet hours, STOP handling, SMS adapter interface with **mock** provider; SMSPortal / Clickatell / BulkSMS adapters                                                                             | 5         | 12–18        | —                       | Provider account, sender ID             |
| 13  | Scheduled messages: payment and maintenance reminders, post-burial follow-up, anniversaries (consent-gated)                                                                                                                                 | 12        | 6–10         | —                       | Consent wording, schedules              |
| 14  | WhatsApp per tenant: per-org WABA credentials in Vault, inbound routing, templates, conversation history, human handover                                                                                                                    | 12        | 15–22        | —                       | Meta verification                       |
| 15  | AI assistant (English, isiZulu): strict tools only (price book, availability, booking request, payment status, lookup with identity level), never invents data, evals, cost cap                                                             | 1, 9, 14  | 25–40        | —                       | POPIA s72 position, escalation rules    |
| 16  | Public site API, package catalogue, availability, enquiries, holds, customer portal with OTP                                                                                                                                                | 1, 9, 6   | 20–30        | —                       | Website owner, PSP account              |
| 17  | Maps: survey/GeoJSON import, georeferenced map, navigation link, public locator (consent)                                                                                                                                                   | 3         | 14–20        | Survey data             | —                                       |
| 18  | Offline staff PWA: cached schedule and layout, queued writes re-validated by the database                                                                                                                                                   | 9         | 12–20        | —                       | —                                       |
| 19  | Operations: backup verification runbook, restore drill, retention jobs, dashboards (unpaid balances, upcoming burials, maintenance collections)                                                                                             | 6, 9      | 6–10         | —                       | Retention periods                       |
| 20  | Debit orders and payment links through a bureau or PSP, per-org credentials                                                                                                                                                                 | 6         | 25–36        | Provider choice         | Contracts                               |

**Go-live minimum for the first cemetery:** slices 0–10 (data, pricing, ledger, FNB reconciliation, scheduling,
documents). That is about 78–115 dd for slices 2–10, plus slice 0. Slices 11–20 follow as add-ons, in the order the client's answers
unblock them.

**Total for slices 2–20** (sum of the rows, excluding 0): low 5+8+6+6+15+6+8+18+6+10+12+6+15+25+20+14+12+6+25 = **223
dd**; high 8+12+10+9+22+9+12+24+9+14+18+10+22+40+30+20+20+10+36 = **335 dd**. _Derived_.

## Files and migration plan

| Slice | Migration                                                                  | Main files                                                                                                                                                     |
| ----- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `20260101000191_cemetery_pricing_catalogue.sql` + `rollback/…191_down.sql` | `supabase/tests/cemetery_pricing_catalogue.test.sql`, this folder's PRICING_CATALOGUE.md                                                                       |
| 2     | — (none expected)                                                          | `apps/admin/app/api/v1/cemetery/pricing/**`, `apps/admin/app/(dashboard)/cemetery/pricing/**`, `lib/cemetery/errors.ts` (new codes), `lib/cemetery/schemas.ts` |
| 3     | 192 import batches                                                         | `app/api/v1/cemetery/import/**`, `lib/cemetery/import/*` (parser; adds a CSV/XLSX dependency, to be decided in DECISIONS)                                      |
| 4     | 193 org branding                                                           | `lib/cemetery/pdf/*` (pdfkit, as in `lib/invoicePdf.ts`), receipts and sales pages                                                                             |
| 5     | 194 contacts and consent                                                   | purchaser pages, `lib/cemetery/contacts.ts`                                                                                                                    |
| 6     | 195 cemetery ledger                                                        | `lib/cemetery/ledger.ts`, invoice and statement routes and pages                                                                                               |
| 7     | 196 maintenance plans                                                      | `app/api/v1/system/daily-jobs/route.ts` (new job), `lib/cemetery/maintenance.ts`                                                                               |
| 8     | 197 bank statements                                                        | `lib/cemetery/bank/fnb.ts`, the reconciliation screens                                                                                                         |
| 9     | 198 burial calendar                                                        | calendar pages, `lib/cemetery/calendar.ts`                                                                                                                     |
| 10–20 | 199+                                                                       | per slice                                                                                                                                                      |

Each migration is additive, comes with its own pgTAP file and rollback script, and is verified on the disposable
`propvault_p0` stack: fresh reset, then the whole suite.
