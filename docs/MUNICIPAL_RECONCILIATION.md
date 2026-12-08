# Municipal account reconciliation (migration 223, 2026-11-23)

**Status:** built and tested on the local branch `feature/whatsapp-ai-assistant`. **Not deployed.**
Every test result below comes from the disposable local `p0` database and this laptop. Production
has not been touched.

## 1. What already existed (audited before building)

| Area                            | Existing                                                                                                                                                                                                                                                                                                                                                                                                                      | Reused for                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Smart Utilities (175–183)       | Meters (`utility_meters`: role main/submeter/check, ownership municipal/private, multiplier, register digits, replacement), readings (`meter_telemetry_readings` with verification status), consumption engine (`lib/smartUtility/consumption.ts`: interpolation, rollover, reset), supply sources (borehole/solar), allocation groups, tariffs, `utility_charges`, `utility_credits`, adjustments, tenant statements, alerts | Meter evidence (municipal main/check meters only), tenant-impact suggestions, tenant credits |
| Municipal submissions (175/176) | Monthly meter-reading packs e-mailed to owner-authorised recipients, with approval, schedule and retries                                                                                                                                                                                                                                                                                                                      | Authorised municipal recipients for dispute e-mails                                          |
| Documents and OCR               | `documents` with protected storage, a malware scan before storage, Google Document AI OCR (the mock is never allowed in production), `bills`                                                                                                                                                                                                                                                                                  | Original statement storage and text extraction                                               |
| Money helpers                   | `lib/smartUtility/money.ts`: BigInt cents and 6-dp quantities                                                                                                                                                                                                                                                                                                                                                                 | All engine arithmetic                                                                        |

What did **not** exist:

- a municipal account ledger or statement history;
- payment-to-statement matching;
- any credit or overcharge detection;
- disputes;
- inbound e-mail ingestion.

**No municipal API integration exists.** None has been verified for any South African municipality,
so none is claimed.

## 2. Data model (migration 223)

| Table                                             | Purpose                                                                                                                                         | Who writes                                                                                               |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `municipal_accounts`                              | Account per property: municipality, number, services, who bears the charges, tolerances, inbound e-mail token                                   | Utility writers (RLS). Full number and token are **not client-readable**; only `account_number_last4` is |
| `municipal_statements`                            | Versioned statements with balances, extraction evidence and confidence, review issues; `needs_review` → `confirmed` / `rejected` / `superseded` | Writers while `needs_review`; confirmation through `municipal_statement_confirm()`                       |
| `municipal_statement_lines`                       | Charges, payments, adjustments, reversals, consumption, readings, rates                                                                         | Writers while the statement is `needs_review`                                                            |
| `municipal_account_payments`                      | Payments the owner made to the municipality                                                                                                     | Writers                                                                                                  |
| `municipal_findings`                              | Engine results: type, classification, certainty, amount, explanation, calculation, evidence, tenant impact, status                              | Engine (service role) only                                                                               |
| `municipal_finding_events`                        | Append-only decision log                                                                                                                        | `municipal_finding_decide()` and the engine                                                              |
| `municipal_disputes` + `municipal_dispute_events` | Draft → approved → submitted → acknowledged → resolved / rejected (or cancelled); append-only events                                            | Writers edit drafts; status only through `municipal_dispute_transition()`                                |
| `municipal_inbound_messages`                      | Received statement e-mails; idempotent on the provider message id                                                                               | Webhook (service role)                                                                                   |
| `municipal_reconciliation_runs`                   | Every run, with an input hash and counts                                                                                                        | Engine                                                                                                   |
| `utility_credits.source_finding_id`               | Links a tenant credit to the finding it came from (unique per lease)                                                                            | `municipal_finding_allocate_tenant_credit()`                                                             |

**Database-enforced rules:**

- **Confirmed statements are immutable.** Their lines too; a correction is a new version that
  supersedes the old one.
- **Decision logs are append-only.** Rows are deleted only as a cascade from the parent.
- **Findings cannot be written by clients.**
- **Disputes start as drafts.** Workflow fields cannot be pre-set, and an edit after approval
  needs approval again.
- **Tenant credits need authority.** Finance access on the property plus an org manager/principal
  or the property's real owner, and only from a confirmed credit or a resolved finding.
- **Tenant credits are bounded.** They cannot exceed the finding amount and are never duplicated
  per lease.
- **Dispute letters are visible to utility writers only.** They contain the full account number.

## 3. Statement ingestion

All paths end as a statement in `needs_review`. A person checks it against the document and
confirms it, and only confirmed statements feed the engine.

| Path                            | How                                                                                                                                                                                                                          | Honest limits                                                                                                                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PDF / JPEG / PNG upload         | Malware scan → protected storage → `documents` row (type `bill`) → OCR with Google Document AI when configured → deterministic text parser (`lib/municipal/parse.ts`) proposes fields and lines with confidence and evidence | Locally no scanner is configured, so uploads are **refused, and nothing is stored**. Without real OCR, the reviewer types the figures in. The mock OCR's placeholder text is never parsed |
| E-mail                          | `POST /api/v1/webhooks/municipal-statements`: provider-neutral JSON, HMAC-SHA256 signature, per-account address `statements+<token>@…`, idempotent on message id; attachments go through the upload path                     | **Not configured**: needs an inbound-mail provider or mailbox forwarder and `MUNICIPAL_INBOUND_WEBHOOK_SECRET`; without the secret it answers 503                                         |
| CSV                             | Documented columns (`CSV_COLUMNS`): one row per line with the header fields repeated; bad rows reported by number; idempotent by content hash                                                                                | No .xlsx parser: Excel users export to CSV                                                                                                                                                |
| Manual entry                    | Form for balances and lines                                                                                                                                                                                                  | —                                                                                                                                                                                         |
| Meter readings and integrations | Existing Smart Utilities readings (manual, verified, smart meters) feed the meter comparison                                                                                                                                 | —                                                                                                                                                                                         |
| Municipal portals / APIs        | Not built                                                                                                                                                                                                                    | No verified API exists                                                                                                                                                                    |

**The parser flags these for review:**

- a required field is missing;
- conflicting values on one document (confidence drops to 0.4);
- an account-number mismatch;
- lines that do not add up to the closing balance;
- no recognisable lines;
- a due date before the statement date.

Parsed evidence stores only the last four digits of the account number.

## 4. Credit and overpayment detection (deterministic engine)

The engine is `lib/municipal/engine.ts`: pure functions, BigInt cents, the clock passed in, no AI.
It runs on confirmed statements only.

**Balance convention:** a positive balance is owed to the municipality; a negative balance is a
credit.

| #   | Detection                                       | Rule                                                                                                                                                                                                                        | Classification                                                           | Certainty                                                                        |
| --- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| 1   | Confirmed credit                                | The latest confirmed statement closes below −tolerance                                                                                                                                                                      | `confirmed_credit`                                                       | confirmed                                                                        |
| 2   | Potential overpayment                           | Recorded payments since the latest statement exceed its amount due                                                                                                                                                          | `unapplied_payment`                                                      | possible                                                                         |
| 3   | Payment missing                                 | A recorded payment has no matching statement payment line (exact cents; line date within −3/+45 days, else within the statement period) on a statement dated ≥ paid date + lag (default 10 days). Each line is matched once | `unapplied_payment`                                                      | likely                                                                           |
| 4   | Credit not carried forward                      | The previous closing balance is a credit and the next opening is higher; also explicit "credit c/f" exceeding "credit b/f"                                                                                                  | `suspected_error`                                                        | likely                                                                           |
| 5   | Incorrect opening balance                       | Opening ≠ previous closing beyond tolerance (direction stated)                                                                                                                                                              | `suspected_error`                                                        | likely                                                                           |
| 6   | Duplicate charge                                | The same service, description, amount, quantity, tariff and meter appears more than once on one statement                                                                                                                   | `suspected_error`                                                        | likely                                                                           |
| 7   | Reversed adjustment / agreed credit not applied | A reversal line matches an earlier credit adjustment; or a resolved dispute's agreed credit is missing from statements 45+ days after the outcome                                                                           | `suspected_error` / `refund_due`                                         | likely                                                                           |
| 8   | Possible tariff error                           | Quantity × rate ≠ amount (more than 1% or the tolerance); a rate rise over 25% for the same tariff outside the July tariff change                                                                                           | `estimated_overcharge` (or `suspected_error` when in the owner's favour) | possible                                                                         |
| 9   | Excess consumption                              | Billed consumption exceeds verified meter consumption beyond the tolerance (excess × billed average rate); usage over 2× the recent median                                                                                  | `estimated_overcharge` / `suspected_error`                               | likely when the bill was estimated and the readings complete; otherwise possible |
| 10  | Unexplained difference                          | Lines do not add up to the closing balance; gaps or overlaps between periods; charges up 50%+ with usage steady within 10%                                                                                                  | `suspected_error`                                                        | likely / possible                                                                |

**Never presented as available credit:**

- An estimate is never a refund or available credit. Only detection 1 is money the municipality
  itself shows.
- The UI, the portfolio totals and the copilot keep the classes separate and never add them
  together.
- Tenant credit can come only from a confirmed credit or a finding a person marked resolved.

**Re-runs are idempotent.** The key is unique `(account, dedupe_key)`.

- New findings open.
- Active findings refresh their figures.
- Decided findings keep the person's decision.
- Findings no longer detected become `cleared`, and come back if detected again.
- Identical input produces no new rows. The run hash shows `unchangedInput: true`.

## 5. Meter reconciliation

Each confirmed statement period is compared with consumption from the property's **municipal-owned
main/check meters**, using `consumptionForPeriod()`.

| Factor                       | Handling                                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reading dates vs period      | Boundary values are interpolated between readings up to 120 h apart (`complete`); otherwise the nearest readings inside the period are used (`partial` → certainty "possible") |
| Units and multipliers        | Readings store `value` already multiplied; water litres are converted to kL                                                                                                    |
| Estimated vs actual          | An estimated bill reading against complete meter data raises certainty to "likely"; the recommendation is to submit an actual reading                                          |
| Replacements and resets      | A meter decommissioned or replaced mid-period, or a reset in the period: **no comparison**                                                                                     |
| Insufficient readings        | **No comparison**, and nothing is assumed                                                                                                                                      |
| Borehole and solar           | Excluded: not municipal supply (they are `utility_supply_sources`, not municipal meters)                                                                                       |
| Common area                  | Included: the municipal main meter measures it, as the bill does                                                                                                               |
| Shared meters and allocation | Tenant impact is split in proportion to each lease's `utility_charges` for the same service and period (largest-remainder, exact to the cent); suggestion only                 |
| Landlord- vs tenant-paid     | `municipal_accounts.responsibility`: landlord → no tenant impact; tenant or shared → suggestion                                                                                |
| Vacant periods               | **Not modelled** (TD-94). High usage is reported as "possible: leak, occupancy change, estimate or billing error"                                                              |
| Tolerances                   | Per account: balance (R1), meter vs bill (10%), unusual-usage ratio (2×), payment lag (10 days)                                                                                |

A usage discrepancy is reported as an estimate with caveats, never as proof of overcharging.

## 6. Dashboard

**Property → Utilities → "Municipal accounts & reconciliation":**

- account tabs showing the latest confirmed balance, open findings and statements to review;
- tiles for confirmed credit, payments not applied, estimated overcharges, agreed credit
  outstanding, items to investigate and statements to review;
- **Findings:** classification, certainty and status badges; explanation and next step;
  calculation and evidence; Investigate, Dismiss (note), Record outcome (note), Reopen, select for
  dispute, and "Credit tenants" (approval rights);
- **Statements:** upload, CSV paste, review editor for fields and lines with a link to the original
  document, Confirm and Reject;
- **Payments:** record and remove;
- **Credit history:** month by month from confirmed statements;
- **Disputes:** edit draft, approve (manager/owner), submit by e-mail (authorised recipients only)
  or record a manual submission, record acknowledgement (reference required), resolution or
  rejection (note and reference);
- **Settings:** tolerances and responsibility.

**Utilities portfolio page → "Municipal accounts":** per-account rows and separate totals, linking
to the property.

## 7. Copilot

`lib/municipal/copilot.ts` adds seven intents to the manager copilot:

- municipal credit;
- overpaid;
- unusual charges;
- unallocated payments;
- credit carried forward;
- evidence for an overcharge;
- prepare a dispute.

Every answer is built from stored statements and findings read with the **signed-in user's own
client**, so RLS and selected-property access apply. The model only routes; it never calculates or
states a balance.

- **Wording:** "Confirmed (shown on the municipality's confirmed statement)" is kept apart from
  "not confirmed".
- **Disputes:** "prepare a dispute" creates a draft only. It needs utility write access, then
  approval and an explicit Submit.
- **Tenants:** the tenant assistant discloses no municipal account data.

## 8. Security

- **Property and organisation isolation.** RLS uses the Smart Utilities set-based predicates
  (`utility_read_property_ids` / `utility_write_property_ids`). Routes resolve the account through
  the caller's client, so other orgs get a 404, and they check that Smart Utilities is enabled.
- **Account numbers.** The full number is readable only by the service role after a write check.
  Clients get the last four digits. Parsed evidence is masked, and dispute letters are writer-only.
- **Documents.** They go through the existing malware scan and protected storage; signed URLs come
  from the existing documents route.
- **Function privileges.** No new function is callable by `anon` and no trigger function is
  directly callable. The `function_privileges_allowlist` test passes at head 223.
- **Permission gap found and fixed during this build.**
  - **Cause:** `has_property_access(p,'owner')` is also true for the `administrator` property role,
    which every "all properties" member receives automatically.
  - **Effect:** an org-level accountant could have approved money outcomes and disputes.
  - **Fix:** a new `municipal_is_property_owner()` checks the real owner role.
  - **Evidence:** the pgTAP check failed with the first rule and passes with the fix.

## 9. Tests (local, 2026-11-23)

| Suite                                                                                         | Result                  |
| --------------------------------------------------------------------------------------------- | ----------------------- |
| `lib/municipal/__tests__/engine.test.ts` (worked examples, below)                             | 25/25                   |
| `lib/municipal/__tests__/parse.test.ts`                                                       | 10/10                   |
| `lib/municipal/__tests__/copilotRouting.test.ts` (the 7 brief questions + no hijacking)       | 8/8                     |
| `lib/smartUtility/__tests__/submissionPeriod.test.ts` (date fix, below)                       | 5/5                     |
| `supabase/tests/municipal_reconciliation_223.test.sql`                                        | 52/52                   |
| `municipal-accounts/__tests__/municipal.integration.test.ts` (routes → DB → engine → copilot) | 10/10                   |
| `municipal-submissions/__tests__/reporting.integration.test.ts`                               | **9/9** (was 7 failing) |

**Whole-suite checks (same day, local):**

| Check                                                                                                   | Result                              |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| tsc (full)                                                                                              | 0 errors                            |
| ESLint and Prettier (34 changed files)                                                                  | Clean                               |
| `next build` (production)                                                                               | Pass (20 min under memory pressure) |
| pgTAP, all 142 files at head 223                                                                        | 141 pass                            |
| Related DB suites (billing, estimates, pilot, email dispatch, notification preferences, Resend webhook) | 43/43                               |
| UI smoke (production build, 1280×800 and 390×844)                                                       | Pass                                |

**Notes on the checks:**

- **pgTAP.** The one failure is `invoice_number_resync`: leftover `INV-ORGB-<timestamp>` rows from
  the proof-of-payment vitest suite on this reused database. It is pre-existing and passes on a
  fresh database. The 223 file failed once in the full run because of its own test-isolation bug
  (lookups by dedupe key only); now scoped and passing.
- **Related DB suites.** The pilot suite timed out while the build ran in parallel; it passed 5/5
  alone.
- **UI smoke.** The Municipal section and the portfolio panel: findings, statements and the review
  editor, payments, credit history, the dispute draft and settings. No console errors, no 5xx, no
  horizontal overflow; the masked number is shown and the full number never appears in the page.

**Worked examples (engine tests; exact cents):**

- **Confirmed credit.** R850 charged, R2 000 paid → closing −R1 150 → confirmed credit R1 150.00.
- **Credit lost.** The next statement opens at R0 → "credit not carried forward" R1 150.00.
- **Unallocated payment.** A R500 payment on 2026-10-08 is missing from the 2026-10-28 statement
  → payment missing R500.00. A payment 8 days before the statement is not flagged (lag).
- **Meter excess.** 30 kL billed on an estimate vs 18 kL verified → estimated overcharge R360.00
  (12 kL × R30), certainty "likely". Within 10%, or with insufficient readings or a replaced
  meter, nothing is reported.
- **Tariff arithmetic.** 400 kWh × R3.50 = R1 400 but R1 500 charged → possible tariff error
  R100.00. A rate rise from R30 to R45 outside July → R300.00 estimated; across July → nothing.
- **Duplicate charge.** Refuse removal twice → R250.00.
- **Reversal.** A R400 credit adjustment, reversed the next month → R400.00.
- **Agreed credit outstanding.** A R700 agreed credit missing 45+ days after the outcome →
  `refund_due` R700.00.
- **Tenant split.** R100.00 over three equal leases → R33.34 / R33.33 / R33.33.

## 10. The municipal reporting failures (TD-93), fixed

- **Root cause (application defect).** The preview and approval picked the billing period with
  `nextSendDate()`, which rolled over to the _following_ period once the send date was a day past.
  The daily job (`duePeriod()`) keeps the current period until one day after the billing day.
  - With billing day 25 and 5 lead days, between the 21st and the 25th the owner approved one
    period while the job prepared another.
  - **Consequences:** the approval never matched, packs waited forever, and the preview showed the
    wrong readings.
  - The base-commit run on 2026-11-22 shows it: the preview's "previous reading" was that day's
    reading.
- **Fix.** `upcomingSubmission()` in `lib/smartUtility/reporting.ts` applies the job's rule
  (including the one-day grace), and the preview uses it.
- **Regression test.** It reproduces 2026-11-22 and compares the preview with the job at every
  6-hour step for two years, for billing days 1/15/25/28 and lead times 0–10: more than 10 000
  agreeing comparisons.
- **Test-fixture defect.** The fixture placed readings relative to the calendar period, which breaks
  in the grace day. It now places them relative to the period the preview will show.
- **Cascade.** The other six failures followed from the first: no preview hash, so the approval
  returned 400; the token was left as the viewer, giving 403s; and no approval left
  `pending_approval`.
- **Result.** 9/9 pass on 2026-11-23, inside the window where the bug occurred.

## 11. Outstanding (updated 2026-11-23, after migrations 224–225)

- **E-mail ingestion.** Not live. Needs an inbound-mail provider or mailbox forwarder, plus
  `MUNICIPAL_INBOUND_WEBHOOK_SECRET` and `MUNICIPAL_INBOUND_DOMAIN`. The route, sender checks and
  retry handling are built and tested (§14).
- **OCR.** Needs the Google Document AI configuration (already used for bills). Without it, staff
  type the figures in during review.
- **Malware scanner.** Uploads need Cloudmersive. Without a scanner they are refused with a 503 and
  nothing is stored.
- **Parser on real statements.** Checked on two public municipal samples (§13). No real redacted
  statement has been processed yet. No municipality is "supported" on the strength of the samples.
- **Tariffs.** 5 official schedules are transcribed and load **unverified** (§15). A named person
  has to check each one before the engine will use it.
- **Not modelled.** Vacancy periods; fixed and service charges in tariff schedules; `.xlsx` import
  (CSV only).

## 12. Independent financial review and fixes (2026-11-23, engine 1.1.0, migration 224)

A separate reviewer, given only the code, examined the engine, the runner and the 223 functions. It
reported 1 high, 10 medium and 9 low/uncertain issues and reproduced 11 of them against the old
engine. I confirmed each one in the code before fixing it.

Regression tests:

- `lib/municipal/__tests__/engine.review.test.ts` (19). **18 fail on engine 1.0.0, 19 pass on 1.1.0.**
  The one that passes on both is a guard ("never apply a schedule to another code").
- `supabase/tests/municipal_hardening_224.test.sql` (24). Against the 223 allocation function,
  checks 4, 5, 8 and 12 fail.

| #   | Severity | Defect                                                                                                                                            | Fix                                                                                                                                                                                           |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | High     | Any finding marked "resolved" (an estimate, or the owner's own missing payment) could be passed to tenants as credit, up to its estimated amount. | 224: tenant credit only from a confirmed credit, or from a credit the municipality **agreed** on a resolved dispute. The agreed amount is shared by every finding on that dispute and locked. |
| 1b  | —        | Credit on a landlord-only account could go to tenants.                                                                                            | 224 refuses it, matching the documented design.                                                                                                                                               |
| 2   | Medium   | One "credit:current" row for life, so old allocations blocked later credits.                                                                      | One finding per credit episode (`credit:<first statement of the run>`).                                                                                                                       |
| 3   | Medium   | A run could overwrite a decision a person made while it ran.                                                                                      | Updates are conditional on the status read at the start; a row decided meanwhile is skipped.                                                                                                  |
| 4   | Medium   | Two runs on one account could interleave.                                                                                                         | Run lock: status `running` plus a partial unique index. A second run gets 409; a stale lock is released after 15 min.                                                                         |
| 5   | Medium   | Lines and payments read without paging (1,000-row cap) could produce false findings.                                                              | Paged reads.                                                                                                                                                                                  |
| 6   | Medium   | VAT-inclusive lines flagged as overcharges.                                                                                                       | Matches quantity × rate excluding or including VAT (15%, configurable).                                                                                                                       |
| 7   | Medium   | Stepped blocks compared with the wrong block; July detection missed bi-monthly and start-less periods.                                            | Blocks paired by code and position; 1 July detected by date range.                                                                                                                            |
| 8   | Medium   | A long duplicate-charge key exceeded 300 characters and broke every later run.                                                                    | Keys use stable line identities.                                                                                                                                                              |
| 9   | Medium   | A correction with a different period end left both versions confirmed.                                                                            | Confirm also supersedes the statement named in `supersedes_id`.                                                                                                                               |
| 10  | Medium   | Correcting a statement reset every decision on it and allowed a second dispute.                                                                   | Keys follow the first version (`identityId`, `<root>#<line no>`).                                                                                                                             |
| 11  | Medium   | Split payments flagged missing; a dishonoured debit order treated as received.                                                                    | 2–3 lines on one statement can match one payment; reversals are netted, giving "payment reversed by the municipality". Closest date wins.                                                     |
| 12  | Medium   | Agreed credit applied as two lines, or before the outcome was recorded, gave false alarms; one credit could settle two disputes.                  | Lines are summed; a 60-day look-back; each line used once; SAST dates.                                                                                                                        |
| 13  | Low      | "Credit not carried forward" claimed the whole gap, not the credit.                                                                               | Claims only the credit; the remainder is a separate opening-balance finding.                                                                                                                  |
| 14  | Low      | Free basic electricity credits flagged.                                                                                                           | Negative lines are not checked as charges.                                                                                                                                                    |
| 15  | Low      | Meter multipliers ignored.                                                                                                                        | Multiplier on lines (224). An unprinted multiple of 10× or more gives a "confirm the multiplier" finding with no amount; a 2× difference is still priced.                                     |
| 16  | Low      | Main and check meters added together.                                                                                                             | Main meters only; check meters only when there is no main.                                                                                                                                    |
| 17  | Low      | Last day of inclusive-end periods not counted.                                                                                                    | End-of-day when periods run end → next day.                                                                                                                                                   |
| 18  | Low      | Quantities read from step ranges; thousands separators misread.                                                                                   | Ranges and bracketed limits are ignored; `1,234.5` vs `3,2795` are distinguished.                                                                                                             |
| 19  | Low      | Overpayment while already in credit not reported; reversal pairing reused lines.                                                                  | Both fixed. Two identical same-day payments without a reference are still refused by the 223 unique index: record a reference.                                                                |

**Left as designed:** CSV import does not flip signs by line type, and the arithmetic check
catches a wrong sign. Statement corrections keep the parse in `extraction`, but saving corrections
replaces the line-level `evidence`.

**Also fixed (found while testing):** "Save corrections" on the review screen dropped tariff code,
meter number, readings and multiplier, because the form did not load them. It now round-trips them.

## 13. Statement extraction on public municipal samples

Fixtures are public material published by the municipalities, with no account data. They live in
`lib/municipal/__tests__/fixtures/`, and the harness is
`lib/municipal/__tests__/statementSamples.test.ts`.

| Sample                                                         | Source                                                                                     | Extracted (confidence)                                                                                                                                                                                                                                                                                                             | Needs review                                                                                                   | Reconciliation                                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| eThekwini "ELECTRICITY ACCOUNT SAMPLE"                         | Energy Management Tariff Booklet 2025/26, official PDF text layer                          | Statement date 2025-08-21 (0.6, value under the label); due 2025-09-12 (0.9); period 2025-07-18 to 2025-08-15 (0.85); opening R1,035.11 (0.9); total R625.28 (0.7, letter-spaced "To t a l", decimal comma); payment −R1,100.00 ("Cr"); VAT R90.02 (once); energy 183 kWh at R3.2795 = R600.15, readings 24556 → 24739, constant 1 | Account number: the sample prints `xxxxxxxxxx`, so none is invented. Overall confidence 0.                     | Lines add up exactly. No findings, including against the published Scale 4 rate of 327.95 c/kWh excluding VAT. |
| Johannesburg sample invoice ("Understand Your Municipal Bill") | City guide; **image** only, so the lines were transcribed by eye and digits may be misread | Date 2025-09-02; due 2025-09-30; reading period 2025-07-27 to 2025-08-28; previous balance R7,707.35; payment −R7,707.35; VAT R936.03; total R8,275.06; only the total of current charges (R7,339.03, confidence 0.3)                                                                                                              | Account number; individual charges ("Only the TOTAL of current charges was recognised"); readings with no line | Adds up; nothing to claim. Per-service checks need the charges entered.                                        |
| City of Tshwane, City of Cape Town                             | None found                                                                                 | —                                                                                                                                                                                                                                                                                                                                  | —                                                                                                              | **Not tested.** No sample statement is published by either city. Real redacted statements are needed.          |

**Before the harness**, the parser:

- read the label "VAT Number" as the account number, with 0.9 confidence;
- missed the date, the total, the payment and the energy line;
- recorded VAT twice.

**Fixes:**

- column layouts, where the value sits under its label;
- account numbers must contain digits;
- `Cr` with no space, and trailing `*`;
- letter-spaced labels and spaced decimals;
- `payable by` due dates;
- quantity, rate and reading blocks (eThekwini and Johannesburg formats);
- the VAT footnote is not counted twice;
- "Excl. VAT" lines are not treated as VAT lines;
- a current-charges total is used only when no detail exists, and is then flagged.

Regression tests are in `parseRegressions.test.ts`.

## 14. Ingestion reliability and integration status

- **Files.**
  - The type must match the file's signature (`%PDF-`, PNG and JPEG magic bytes), or it is refused
    with a 415 before any scanning or storage.
  - With no scanner, or the scanner down, the response is 503 (`scan_unavailable`, temporary) and
    nothing is stored. A file the scanner refuses gets a 422.
  - OCR text is parsed only from the real provider.
- **E-mail** (`app/api/v1/webhooks/municipal-statements`, `lib/municipal/inbound.ts`).
  - Requires the HMAC signature and the account address token.
  - A DMARC fail, or SPF and DKIM both failing, is refused.
  - Senders outside the account's verified domains are refused when a list is set. Without a list,
    a message is accepted for review only, and the reason is written onto each statement.
  - Temporary failures are stored as `failed` and answered 503, so the relay retries (attempts are
    counted). A retry imports nothing twice, because statements are idempotent on content hash.
  - After 5 attempts the route answers 200 and the daily job notifies managers, once per message.
- **Scheduled reconciliation** (`lib/municipal/jobs.ts`, daily job step 8).
  - Re-runs every active account whose confirmed inputs changed: statements, payments, verified
    readings, outcomes and verified tariffs.
  - Unchanged inputs are detected by input hash and nothing is written.
- **Notifications.** New or reopened significant findings notify managers and principals with
  access to the property, once each (`type = municipal_finding`):
  - confirmed credit;
  - agreed credit outstanding;
  - payment not applied (likely);
  - anything of R500 or more that is not merely "possible".
- **Status shown on the screen** (Settings → Integrations): scanner, OCR, statements by e-mail (the
  inbound address is shown to utility writers only), municipal API (**none**), and verified
  tariffs. No secret values are returned.

## 15. Tariff schedules (migration 224, `scripts/municipal-tariffs/`)

- **Storage.** `municipal_tariff_schedules` holds effective-dated stepped blocks per municipality,
  service and tariff code, with VAT basis, threshold basis (period or daily), and source title, URL
  and page.
- **Access.** Read-only to signed-in users; written only by the service role.
- **When the engine uses a schedule.** Only when all of these hold:
  - it is **verified**;
  - it belongs to **the account's own municipality**;
  - its tariff code **equals the line's code**;
  - it covers the **whole period**.
- **Without one.** Rate findings say "arithmetic check … not a check against the published tariff".
- **Transcribed from official documents**, loaded unverified:
  - Cape Town domestic water, 2025/26 and 2026/27;
  - Cape Town domestic electricity energy charge, 2026/27;
  - Tshwane domestic standard electricity, 2025/26 (gazette p. 103);
  - eThekwini Scale 3/4 electricity, 2025/26.
- **Left out** because the VAT basis or units could not be confirmed: Tshwane water, Johannesburg
  water, eThekwini water (no approved schedule found).
- **Still to confirm before verifying:** whether block limits are pro-rated by days.
- **Import:** `node scripts/municipal-tariffs/import-municipal-tariffs.mjs`. Running it twice gave
  5 created, then 5 updated (p0).
- **Verify (a named person only):** `… --verify <municipality>:<service>:<code>:<from> --by "<name>"`.

## 16. Security checks (2026-11-23)

- **Approval roles.**
  - Financial outcomes need write access, finance-write and a manager or the **real** owner (223).
    An all-properties accountant is refused (223 regression).
  - Tenant credit additionally needs confirmed or agreed money (224).
  - Accountants, viewers, other organisations and tenants are all refused (pgTAP 223 and 224, plus
    the API test).
- **Assistants.**
  - The only municipal write any assistant can make is a dispute **draft**, under the user's own
    session; the database forces `draft` on insert.
  - No assistant code calls transitions or allocations, or writes credits.
  - The model only classifies intent.
- **Documents and account numbers.**
  - The full number is never client-readable (column grants); disputes are writer-only.
  - The inbound token is shown only to writers; parsed evidence is masked.
- **Property isolation (TD-91).**
  - `utility_responsibility_settings` leaked across properties: a selected-property accountant read
    and changed another property's settings (3 red checks). **Fixed in 225.**
  - `property_expected_categories` was already isolated indirectly (its policy queries
    `properties`, which is RLS-scoped). 225 makes that explicit.
  - Still org-level, needing product decisions: `announcements`, `bank_transactions`,
    `tenant_invitations`, `whatsapp_messages` (manager-wide), and the anon-executable
    `available_staff_seats` / `available_owner_slots`. Re-verified on p0.
- **Conversation retention (TD-92).** Still open. Account deletion (174) does not anonymise:
  - `tenant_conversation_messages.body`;
  - `whatsapp_messages` bodies;
  - `tenant_consent_events`.

  There is no retention period either. What to erase versus keep as the landlord's business record,
  and for how long, is a POPIA decision for the owner. It was not implemented.

## 17. Test results (2026-11-23 evening, local p0 stack, this laptop)

| Check                                                                                                           | Result                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TypeScript (`tsc --noEmit`)                                                                                     | 0 errors                                                                                                                                                                                                                                                                                                                                                     |
| ESLint and Prettier, every changed file                                                                         | Clean                                                                                                                                                                                                                                                                                                                                                        |
| Municipal unit tests (engine, review regressions, samples, parser, inbound, copilot routing, submission period) | 86/86                                                                                                                                                                                                                                                                                                                                                        |
| Red-then-green proofs                                                                                           | Engine review: 18/19 fail on 1.0.0. pgTAP 224: 4 checks fail on the 223 rule. pgTAP 225: 3 checks fail without 225. Carried-forward answer: the old wording is captured in the rehearsal log                                                                                                                                                                 |
| Full pgTAP (144 files)                                                                                          | **144/144 files, 2,757 checks** (includes 224, 225 and the corrected invoice-number test)                                                                                                                                                                                                                                                                    |
| Municipal API integration                                                                                       | 13/13                                                                                                                                                                                                                                                                                                                                                        |
| Smart Utilities, daily-job and reporting suites (37 files)                                                      | 290 passed, 19 skipped. Failures: 2 `daily-jobs/route.test.ts` tests time out at 20 s. They also time out with the committed route (no municipal step), so it is the whole job over this reused database. **Not verified on a fresh database (CI).** `financialAudit` and `pilot` failed during setup while the build ran in parallel; alone they pass 19/19 |
| Production build (pointed at p0)                                                                                | Passes                                                                                                                                                                                                                                                                                                                                                       |
| Pilot rehearsal (`scripts/municipal-pilot-walkthrough.mjs`, 10 steps, desktop 1280 and phone 390)               | 10/10. 0 console errors, 0 5xx responses, 0 px horizontal overflow, masked number shown, full number never in the page                                                                                                                                                                                                                                       |

**Not run:**

- The full serial vitest suite across all packages, and the Playwright e2e lanes. Both are wired in
  `.github/workflows/ci.yml` (`supabase db reset` → `supabase test db` → `pnpm test`) and
  `e2e.yml`, but have not been run there.
- Live inbound mail, real OCR, a real malware scanner, and any real municipal statement.

**Daily job budget.** Accounts are processed in a fixed order within a 60 s budget, so a very long
list could defer the same tail for several days. It is reported as `deferred`.

## 18. Continuation (2026-11-23, late): scheduling, privacy, partial payments

- **Scheduling (migration 226).**
  - Re-reconciliation is driven by change stamps (triggers) and `municipal_due_accounts()`: least
    recently attempted first, interleaved across organisations.
  - Backoff after a failure is 1 h, then 2 h, and so on up to 24 h. After 8 consecutive failures
    an account is parked, reported to managers once, and rejoins as soon as a manual "Reconcile
    now" succeeds.
  - A success is stamped with the time the attempt **started**, so a change made during a run
    keeps the account due.
  - The daily step went from 3.7 s to 0.2 s when nothing has changed.
  - Tests: pgTAP `municipal_scheduling_226` (14 checks) and the API integration test.
- **Daily job orchestration.**
  - Three concurrent lanes; the whole run went from 22.0 s to 13.1 s on the local database.
  - The two route tests that timed out at 20 s now pass, without any timeout being raised.
- **Partial allocation (engine 1.2.0).**
  - When exactly one smaller payment line falls within 3 days of a recorded payment, only the
    shortfall is reported ("Only R600.00 of the R1 000.00 payment…").
  - With two or more candidate lines nothing is assumed, and the whole payment is reported.
  - The version bump changes the input hash only. Accounts re-run when their inputs next change.
- **Copilot.** "What needs attention" and "what is waiting for approval" now include municipal
  work: dispute drafts, approved but unsent disputes, statements to review, and open findings.
  Confirmed credit, unconfirmed payments and estimates are listed separately and never added
  together. An outsider sees none of it.
- **Large accounts.** 120 statements, 4,800 lines and 120 payments are reconciled twice in about
  0.6 s (`engine.performance.test.ts`, which fails above 2 s).
