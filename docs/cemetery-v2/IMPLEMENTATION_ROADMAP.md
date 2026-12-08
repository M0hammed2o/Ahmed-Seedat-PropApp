# Cemetery V2: implementation roadmap

Audit date: 2026-11-01. **Status: proposal for owner review. No implementation has started.**

## Basis for the estimates

- **Developer-day (dd):** one experienced full-stack developer who already knows this codebase. One dd includes
  writing the code, pgTAP, unit and Playwright tests, rehearsing the migration on the production-data copy, and
  documentation.
- **Not included:** time waiting for the client, legal review or provider approvals. Those are calendar time and are
  listed as dependencies.
- **Ranges** are low–high. The high end reflects the unknowns named in each phase. No contingency is added on top, so
  plan for it separately.
- **Calendar time** assumes about 18 productive dd per developer per month. Two developers do not halve the time;
  allow about 15% for coordination.

## Order and why it differs from the brief

The brief's four phases are kept, with two changes:

- **A short Phase 0 (foundations) is added first.**
- **GPS mapping procurement starts in week 1,** because the drone survey has a long lead time, even though the map
  build sits in Phase 2.

| Evidence from the audit                                                               | What it means for the order                                                                                   |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Any manager can switch modules and billing state on (finding 1)                       | Must be closed **before** selling a paid module                                                               |
| `main` CI doesn't run lint, typecheck, tests or build (finding 2)                     | Every later phase depends on a working gate                                                                   |
| No error tracking, health endpoint or rate limiting on public routes (findings 9, 11) | Required before any public page (certificate verification in Phase 1)                                         |
| SMS doesn't exist, and the calendar and billing both need notifications               | The messaging outbox comes early in Phase 1                                                                   |
| Certificates, transfers, refunds, expiry and marketing all depend on **legal review** | Legal review starts in week 1. The certificate engine is built in Phase 1 but issues live only after sign-off |
| The client's existing records must be imported before the system is useful            | An import tool is part of Phase 1                                                                             |

```mermaid
gantt
  dateFormat  YYYY-MM-DD
  title Indicative plan for one developer (start date illustrative)
  section Parallel, client and legal
  Legal review (client attorney)         :l1, 2026-11-16, 60d
  Drone survey procurement and capture   :d1, 2026-11-16, 75d
  Provider accounts (SMS, payments)      :p1, 2026-11-16, 45d
  section Build
  Phase 0 Foundations                    :a0, 2026-11-16, 22d
  Phase 1 Core operations                :a1, after a0, 140d
  Phase 2 Payments, maps, access         :a2, after a1, 95d
  Phase 3 Digital sales                  :a3, after a2, 75d
  Phase 4 Engagement and media           :a4, after a3, 65d
```

## Totals

| Phase                                        | Developer-days | One developer        | Two developers       |
| -------------------------------------------- | -------------- | -------------------- | -------------------- |
| 0. Foundations                               | 12–19          | ≈ 0.7–1.1 months     | ≈ 0.4–0.6 months     |
| 1. Core cemetery operations                  | 91–126         | ≈ 5.1–7.0 months     | ≈ 2.9–4.0 months     |
| 2. Payments, grave location, customer access | 59–87          | ≈ 3.3–4.8 months     | ≈ 1.9–2.8 months     |
| 3. Digital sales (website and WhatsApp)      | 47–71          | ≈ 2.6–3.9 months     | ≈ 1.5–2.3 months     |
| 4. Engagement and media                      | 42–61          | ≈ 2.3–3.4 months     | ≈ 1.3–1.9 months     |
| **All phases**                               | **251–364**    | **≈ 14–20 months**   | **≈ 8–11.6 months**  |
| **Fastest safe pilot** (see last section)    | **56–78**      | **≈ 3.1–4.3 months** | **≈ 1.8–2.5 months** |

**How the calendar times are calculated:** one developer = dd ÷ 18. Two developers = dd ÷ 36 × 1.15. For example,
251 ÷ 18 = 13.9 months and 364 ÷ 18 = 20.2 months.

**Re-checks:**

- Phase lows: 12 + 91 + 59 + 47 + 42 = 251. Highs: 19 + 126 + 87 + 71 + 61 = 364.
- Each phase total equals the sum of its task rows. Phase 0's task lows add up to 11.5 dd, shown rounded to 12.

---

## Phase 0: Foundations and safety (12–19 dd)

> **Status 2026-11-01:** the owner approved a focused Phase 0, now built and tested on branch
> `phase0/security-reliability` but **not deployed**. It covers the organisation guard (migration 186), the `main` CI
> gate, error tracking, health and uptime (190), and fail-closed rate limiting, plus financial integrity (187, 188)
> and reservation expiry (189). Still to do from this table: the capability table, contacts and consent, per-org
> counters, and the Super Admin module toggle. See [PILOT_MILESTONE_PLAN.md](PILOT_MILESTONE_PLAN.md) and
> [docs/phase0/](../phase0/PHASE0_PLAN.md). The table below is the original plan, kept unchanged.

| Task                                                                                                                                                                        | dd    | Depends on                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------------------------- |
| Guard trigger on `organizations` module and billing-state columns; Super Admin API and UI to toggle modules (DATABASE_CHANGES §1.1)                                         | 2–3   | —                         |
| Make `main` CI gate: a format-only commit, then fix whatever lint, typecheck and test failures surface (they have not run on `main` for months, so the size is **unknown**) | 1–3   | —                         |
| Error tracking, `/api/health`, uptime monitor                                                                                                                               | 1–2   | Owner picks a tool        |
| Fail-closed rate limiting for public routes; apply it to existing `apply/*` routes                                                                                          | 1–2   | —                         |
| Cemetery capability table, helper and grant UI (DATABASE_CHANGES §1.2)                                                                                                      | 3–4   | —                         |
| Contact normalisation (E.164), preferences, consent table, encrypted identifiers (§1.3)                                                                                     | 3–4   | Vault key approach agreed |
| Per-org document counters (§1.4)                                                                                                                                            | 0.5–1 | —                         |

- **Integration costs:** none, beyond the possible error-tracking tool (see COST_ESTIMATE).
- **Risks:**
  - Turning CI on may reveal a backlog of failures.
  - The guard trigger could block a legitimate system path (daily subscription job). Test with the existing billing
    pgTAP and vitest suites.
- **Client information needed:** none.
- **Acceptance criteria:**
  - A manager session cannot change `cemetery_enabled` or `trial_ends_at` (pgTAP). A platform admin can, through the
    admin API.
  - `main` CI runs format, lint, typecheck, tests and build, all green.
  - Public routes return 429 above the limit, and when the limiter's database is unavailable.
  - Capability grants change access as specified in the role matrix (pgTAP per capability).
- **Testing:** pgTAP for the guard and capabilities; vitest for the rate limiter; full staging pipeline.
- **Deployment and rollback:**
  - Migrations 186–187 follow the 184/185 procedure: rehearse, dry-run, apply, verify, fingerprint.
  - Rollback: drop the trigger or new tables. The code is a feature-flag-free additive change.

## Phase 1: Core cemetery operations (91–126 dd)

| Task                                                                                                                                                                                                                                                                                             | dd    | Depends on                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- | ----------------------------------------------------------------- |
| **1a Messaging outbox + SMS** (DATABASE_CHANGES §1.5): provider interface, first SMS adapter, mock, templates with segment counter, consent and quiet hours, delivery receipts, STOP handling, retries, cost estimate; WhatsApp utility templates via the existing integration behind the outbox | 12–16 | Phase 0; client SMS account (or owner choice of platform account) |
| **1b Cemetery documents** (§1.6): bucket, scan pipeline reuse, upload and verify UI, raise the scan size limit or use the ClamAV path                                                                                                                                                            | 5–7   | Phase 0                                                           |
| **1c Burial calendar** (§2): rules, exceptions, public holidays, bookings with exclusion constraint, capacity lock, requirements checklist, day/week/month views, printable daily schedule, urgent path, completion → burial register, notifications via outbox                                  | 18–24 | 1a, 1b; client rules (CLIENT_QUESTIONS B)                         |
| **1d Rights and requests** (§3): rights backfill, holder history, transfer, surrender, cancellation, release-for-resale with four-eyes approval, refunds, new site events, UI                                                                                                                    | 12–16 | Phase 0; client policies (D)                                      |
| **1e Certificates** (§4): templates with a legal-review gate, pdfkit renderer, QR, versioning, public verification route                                                                                                                                                                         | 8–11  | 1b, 1d; **legal sign-off before live issue**                      |
| **1f Maintenance billing ledger** (§5): fee plans, accounts, items, idempotent monthly runs, charges, invoices, allocations, partial payments, credits and waivers with approval, ageing, statements PDF, reminders, maintenance-revenue dashboard                                               | 22–30 | 1a; client fee rules (E); legal answer on CPA s14                 |
| **1g Import tool:** CSV/Excel import of sites, holders, sales, payments and burials, with dry-run validation and history events dated from source                                                                                                                                                | 6–10  | Client data sample (A7)                                           |
| **1h Hardening:** security review, UAT support, documentation, training material                                                                                                                                                                                                                 | 8–12  | —                                                                 |

- **Integration costs:**
  - SMS usage on the client's account. The pilot uses well under 1,000 messages a month: about R0.29 each at WinSMS's
    lowest published tier, or about R0.24 at Panacea.
  - No setup fee unless the client wants two-way (short code R2,850 setup + R855/month).
- **Risks:**
  - Legal answers delay certificates and transfer rules: build the engine, keep issuance gated.
  - The client's burial rules (urgent burials, Qibla orientation, capacity) are more complex than assumed.
  - The import data is messy.
  - The SMS sender ID shows as a number, not the cemetery's name.
  - Phone numbers are stored in local format today; normalise them during import.
- **Client information needed:** CLIENT_QUESTIONS sections A–F, plus the attorney's answers to LEGAL Q1–Q12.
- **Acceptance criteria:**
  - A booking on a non-operating day is refused unless marked urgent and approved by another user.
  - Two overlapping bookings for one grave are impossible (pgTAP, concurrent test). Capacity is enforced under
    concurrency.
  - A booking cannot be confirmed with an outstanding required document unless the waiver is recorded.
  - Completing a booking creates exactly one `cemetery_burials` row and marks the site occupied.
  - SMS confirmations go out with a delivery status recorded. A failed send is retried and then marked
    undeliverable, with no duplicate on retry. STOP opts the contact out.
  - Marketing outside the CPA/WASPA windows is held; transactional messages follow the org window.
  - A transfer needs a second approver. Holder history keeps the previous holder. An occupied grave can't be released
    or resold.
  - A billing run for the same period twice creates charges once (pgTAP). Partial payments age correctly. A waiver
    needs approval. Maintenance revenue never appears in rental reports or owner statements (regression test on the
    Reports, dashboard and owner-statement queries).
  - Certificates: live issue is refused for unapproved templates. The PDF hash matches the stored hash. The public
    verification page shows only whitelisted fields, and a revoked or superseded certificate shows as such.
  - Import dry-run reports row-level errors; re-running an import creates nothing new.
- **Testing strategy:**
  - **pgTAP first** for every invariant: isolation, roles and capabilities, exclusion, idempotency, immutability.
  - **Vitest** for template segmenting, quiet-hours calculation, ageing and the billing calculator.
  - **Playwright** journeys on CI: booking through completion, rights transfer, billing run and payment.
  - **Demo-year provisioner** extended so the demo org shows calendar, billing and certificates, still idempotent.
  - **Live checks** on production as the demo login only.
- **Deployment and rollback:**
  - One migration per sub-feature (188–193), each with a refusing down-script.
  - Features are switched on per org through new per-feature flags, with the guard trigger in place, so code can
    deploy before a feature is enabled.
  - **Rollback:** switch the feature off; redeploy the previous commit. Data stays; down-scripts are only for unused
    features.

## Phase 2: Customer payments, grave location and access (59–87 dd)

| Task                                                                                                                                                                                                                                    | dd    | Depends on                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | --------------------------------------------------------- |
| **2a Payments adapter:** per-org credentials in Vault, payment links (one provider), per-org webhooks, in-transaction event processing, reconciliation UI                                                                               | 10–14 | Client merchant account; provider sandbox                 |
| **2b Debit orders / DebiCheck** through a bureau: mandate capture (provider-hosted), collection runs, unpaid and dispute handling (60-day window), reconciliation to cemetery invoices                                                  | 15–22 | 1f; bureau contract (Netcash / Stitch / StratCol quotes)  |
| **2c Maps:** coordinate and polygon import (GeoJSON/CSV), capture and verify UI with accuracy and source, map view (Leaflet or MapLibre) with orthomosaic layer, navigation deep link, public locator with consent flags, mobile layout | 14–20 | Drone orthomosaic and digitised plots (client / surveyor) |
| **2d Customer access links:** statement, certificate, payment, grave location; rate-limited public pages                                                                                                                                | 6–9   | Phase 0 rate limiting; 1e                                 |
| **2e Optional GL posting** to dedicated cemetery accounts, plus a system posting path                                                                                                                                                   | 5–8   | Owner decision (ARCHITECTURE §10.3)                       |
| **2f Retention purge job and POPIA tooling** (access-request export)                                                                                                                                                                    | 3–5   | Client retention schedule                                 |
| **2g Testing / UAT**                                                                                                                                                                                                                    | 6–9   | —                                                         |

- **Integration costs:**
  - Provider fees, paid by the cemetery:
    - DebiCheck through the Direct Debit bureau: R1,079/month + R5.75 per debit (published, possibly stale);
      others are quote-only.
    - Payfast card 3.2% + R2.00, instant EFT 2.0%.
  - Drone survey: quote required.
  - Map tiles on R2: about $0–5/month.
- **Risks:**
  - Bureau onboarding (FICA) takes weeks.
  - Provider sandboxes differ from production.
  - Mandate authentication fails for basic-phone users (USSD timeouts).
  - Survey accuracy or imagery is out of date.
  - A public locator could expose sensitive data if consent isn't modelled carefully.
- **Client information needed:** E29–E36 (payments), G44–G47 (maps), legal Q13 and Q19.
- **Acceptance criteria:**
  - A webhook replay creates nothing new.
  - A forged signature is rejected and audited.
  - A paid link updates the right invoice or sale exactly once.
  - An unpaid debit order raises a follow-up.
  - Every mapped grave shows its accuracy source.
  - The public locator shows only consented burials.
  - Access links expire and are revocable.
- **Testing:** provider sandboxes; replay and forgery tests; pgTAP on public functions (whitelisted columns only);
  Playwright on phone viewports.
- **Deployment and rollback:** per-feature flags. Payment providers start in sandbox mode for the demo org, then live
  for the client after a supervised first collection.

## Phase 3: Digital sales (47–71 dd)

| Task                                                                                                                                                                                           | dd    | Depends on                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | -------------------------------------------------------- |
| **3a Holds engine + online orders + hosted booking page:** branded inventory, hold expiry, checkout through a payment link, optional approval, `refund_required` path                          | 15–20 | 2a, 1e                                                   |
| **3b Public API (option C, optional):** org API keys, CORS allowlist, documentation, cookieless bearer auth                                                                                    | 6–10  | Only if the client's developer needs it                  |
| **3c WhatsApp sales:** per-org WhatsApp Business account (Embedded Signup or a BSP), inbound handling of every event in a batch, conversation linking to the hosted page, human-handover inbox | 18–28 | Client's WhatsApp Business account and Meta verification |
| **3d Fraud and abuse controls, monitoring**                                                                                                                                                    | 3–5   | —                                                        |
| **3e Testing / UAT**                                                                                                                                                                           | 5–8   | —                                                        |

- **Integration costs:**
  - WhatsApp: marketing about R0.63 per message, utility about R0.16. Service replies beyond 1,000 a month are charged
    from 1 October 2026 (_Likely_, from a BSP and the press).
  - A BSP fee if one is used (quote).
- **Risks:**
  - Meta onboarding and template approval delays.
  - A race between an expired hold and a late payment (handled by `refund_required`).
  - The client's website platform limits.
  - WhatsApp Payments is unavailable in SA, so payment must be a link.
- **Client information needed:** H48–H52, I53–I54.
- **Acceptance criteria:**
  - Two simultaneous buyers can't both hold or buy one grave.
  - An expired hold frees the grave.
  - An order paid after expiry on a grave already resold ends in `refund_required`, never a double sale.
  - The website, WhatsApp and office all show the same availability within one request.
- **Testing:** concurrency tests on holds; a load test of the public inventory; a Meta test number.
- **Deployment and rollback:** the public booking page is behind a per-org flag; it can be switched off instantly.

## Phase 4: Engagement and advanced media (42–61 dd)

| Task                                                                                                         | dd    | Depends on                         |
| ------------------------------------------------------------------------------------------------------------ | ----- | ---------------------------------- |
| **4a Promotions engine,** auto-applied in billing runs, no stacking unless allowed                           | 8–12  | 1f                                 |
| **4b Campaigns:** segmentation, scheduling, approval, NCC-registry list cleaning import, reporting           | 10–14 | 1a; client registered with the NCC |
| **4c Post-burial feedback:** delayed request, private form, rating, escalation, reporting                    | 5–7   | 1a, 1c                             |
| **4d Drone video:** host integration (Bunny Stream or Mux), upload, consent record, family shares, retention | 10–14 | Video host account; legal Q20      |
| **4e Enhanced reporting**                                                                                    | 5–8   | —                                  |
| **4f Testing / UAT**                                                                                         | 4–6   | —                                  |

- **Integration costs:** video storage and delivery about R260–R2,604 a year for 100–1,000 videos (Bunny); campaign
  messages at the rates above.
- **Risks:**
  - Bereavement-sensitive messaging: a wrong delay or wording damages trust.
  - Mourner consent for footage.
  - Marketing compliance (POPIA s69, CPA, NCC registry).
- **Acceptance criteria:**
  - A feedback request is never sent before the configured delay, or to an opted-out contact.
  - A promotion applies once.
  - Videos are playable only through valid, expiring links.
  - Campaigns are held outside the legal windows.
- **Deployment and rollback:** per-feature flags; campaigns need an approver.

---

## Fastest safe route to a production pilot (56–78 dd)

**Scope:**

| Item                                                                                                                                      | dd        |
| ----------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| Phase 0 essentials: guard trigger and admin toggle, CI gate, error tracking and health, rate limiting, capabilities, contacts and consent | 10–14     |
| 1a SMS outbox (transactional only)                                                                                                        | 12–16     |
| 1b Documents                                                                                                                              | 5–7       |
| 1c Burial calendar                                                                                                                        | 18–24     |
| 1g Import                                                                                                                                 | 6–10      |
| Pilot testing and UAT                                                                                                                     | 5–7       |
| **Total**                                                                                                                                 | **56–78** |

**Not in the pilot:**

- **Certificates (1e):** added as soon as the attorney approves the wording (+8–11 dd).
- **Rights requests (1d) and maintenance billing (1f):** follow next, because they need the client's policies and the
  CPA answers.
- **Phases 2–4.**

**Why this order:**

- It delivers what the client asked for first: managing burials and messaging families without smartphones.
- It uses only internal systems plus one SMS account, so no payment-provider onboarding is needed.
- It stays clear of the open legal questions.

**Pilot entry conditions:**

1. Phase 0 is deployed and verified.
2. The client signs off its operating rules.
3. The SMS account is live.
4. Imported data is validated by the client.
5. A POPIA operator agreement is signed (LEGAL Q16).
