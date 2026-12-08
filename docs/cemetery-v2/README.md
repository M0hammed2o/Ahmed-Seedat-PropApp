# Cemetery V2: audit and roadmap (2026-11-01)

**Status: AUDIT ONLY** (when written).

- **Update 2026-11-01:** the owner approved a focused Phase 0. It is built and tested on branch
  `phase0/security-reliability`, not deployed. See `docs/phase0/` and [PILOT_MILESTONE_PLAN.md](PILOT_MILESTONE_PLAN.md).
  The audit text below is unchanged.

- Nothing has been implemented, deployed or migrated.
- Production data and the demo dataset were not modified.
- Development must not start until the owner approves this audit.

## Documents

| #   | Document                                                               | What it answers                                                                                        |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1   | [EXISTING_SYSTEM_AUDIT.md](EXISTING_SYSTEM_AUDIT.md)                   | What exists, traced end-to-end with file paths and production evidence; critical pre-existing findings |
| 2   | [FEATURE_GAP_MATRIX.md](FEATURE_GAP_MATRIX.md)                         | 157 requested capabilities marked existing, partial, missing or blocked                                |
| 3   | [PROPOSED_ARCHITECTURE.md](PROPOSED_ARCHITECTURE.md)                   | Modules, state machines, data flows, security boundaries, roles, jobs                                  |
| 4   | [DATABASE_CHANGES.md](DATABASE_CHANGES.md)                             | Proposed tables, constraints, RLS, migration order and rollback                                        |
| 5   | [INTEGRATION_COMPARISON.md](INTEGRATION_COMPARISON.md)                 | SMS, WhatsApp, payments and debit orders, maps, video, website options, with sourced prices            |
| 6   | [LEGAL_AND_COMPLIANCE_QUESTIONS.md](LEGAL_AND_COMPLIANCE_QUESTIONS.md) | Burial-rights terminology, CPA/NCA/POPIA/ECTA/PASA/SACAA background, 23 attorney questions             |
| 7   | [IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md)                 | Phases, dependencies, developer-days, acceptance criteria, testing, rollback, pilot                    |
| 8   | [COST_ESTIMATE.md](COST_ESTIMATE.md)                                   | One-time and monthly costs for small, medium and large cemeteries; who pays what                       |
| 9   | [CLIENT_QUESTIONS.md](CLIENT_QUESTIONS.md)                             | 68 questions for the client, ready to send                                                             |
| —   | [PILOT_MILESTONE_PLAN.md](PILOT_MILESTONE_PLAN.md)                     | **Added after Phase 0 (2026-11-01):** revised pilot milestones and dates                               |

## Executive summary

1. **How much already exists?** About **30%** has a foundation: 47 of 157 capabilities are existing (19) or partial
   (28); 93 are missing and 17 are blocked on client, legal or provider input.
   - **Live today:** the cemetery register with an interactive layout, grants of rights with deposits and receipts,
     database-enforced double-sale and overpayment prevention, multiple interments, the burial register, immutable
     site history, cancellations, 12-month cemetery reporting, and per-org isolation.
   - **Absent:** SMS, a burial calendar, document upload, certificates (PDF and QR), transfers and refunds, maintenance
     billing, collections, maps and coordinates, public pages or APIs, and video.
2. **What can be reused?**
   - the cemetery core (migration 184);
   - the protected-storage and malware-scan pipeline;
   - pdfkit PDF generation;
   - the hashed-token public-access pattern;
   - the email and WhatsApp dispatcher shape and webhook ledgers;
   - the retrying outbox pattern from municipal submissions;
   - the Render cron with secret auth;
   - phone normalisation;
   - Mapbox, already a dependency;
   - the module-flag and RLS patterns.
     **Not reusable:** the rent invoicing engine. It is hard-wired to leases and tenants, and posts to Rent Income.
3. **What must be built from scratch?**
   - a channel-neutral messaging outbox with SMS, consent, quiet hours and STOP handling;
   - the burial calendar and bookings;
   - rights holders, transfers, surrenders and refunds with four-eyes approval;
   - certificates with a legal gate and public verification;
   - a separate cemetery billing ledger;
   - a per-org payment and debit-order adapter;
   - grave coordinates and maps;
   - the hosted booking page and online holds;
   - per-org WhatsApp accounts;
   - promotions and campaigns, feedback, and video sharing.
4. **Third-party integrations:**
   - an SA SMS gateway: SMSPortal or Panacea; WinSMS for low volume;
   - a DebiCheck bureau: Netcash, Stitch or StratCol (quotes needed), plus one payment-link provider (Payfast, Ozow or
     Peach);
   - WhatsApp Cloud API with per-org accounts (Phase 3);
   - a video host: Bunny Stream or Mux;
   - map tiles: own drone orthomosaic on R2, or a Mapbox basemap;
   - a drone survey from a SACAA-certified operator;
   - error tracking.
     The cemetery contracts the payment, SMS, WhatsApp and drone providers directly, and Proplyst holds no funds.
5. **Biggest risks:**
   - **Legal:**
     - certificates must not imply land ownership or look like a Home Affairs burial order;
     - refund, transfer and expiry rules vary by municipality, and the CPA s17/s14 limits apply;
     - instalment plans with fees may trigger NCA registration;
     - POPIA covers ID documents, religion-revealing section allocation, public grave search, offshore hosting and the
       operator agreement;
     - marketing needs consent, legal time windows and registration with the National Consumer Commission's opt-out
       registry (new since April 2026);
     - drone filming of mourners raises consent issues and the SACAA 50 m rule;
     - the Wednesday/Friday/Saturday/Sunday schedule conflicts with urgent religious burials.
   - **Technical:** there are pre-existing production issues, found in this audit and **not caused by the cemetery
     module**:
     - **any org manager can switch on paid modules and change their trial or billing state** (verified);
     - `main` CI runs only pgTAP, because the format check fails first;
     - there is no error tracking and no rate limiting on public routes;
     - a CORS-related auth gap would matter for a future public API.
6. **Recommended architecture:**
   - stay inside the existing Next.js and Supabase app as an optional module;
   - one authoritative inventory and sales engine for office, web and WhatsApp, with conflicts decided by database
     constraints;
   - a separate cemetery ledger;
   - per-org provider credentials in Vault;
   - private-by-default data, with token-based public links and minimal fields;
   - capability-based roles instead of new global roles;
   - legal gates in the data model.
7. **How long will it take?**
   - **All phases:** 251–364 developer-days, about 14–20 months for one developer or about 8–12 months for two.
   - **Fastest safe pilot:** 56–78 developer-days, about 3–4.5 months for one developer or about 2–2.5 months for two.
   - Legal review, provider onboarding and the drone survey run in parallel from week 1.
8. **Monthly operating costs** (excl. VAT, modelled; see COST_ESTIMATE):
   - **The cemetery pays directly** about **R4,600 / R16,600 / R60,800** for small, medium and large operations. That
     is mostly debit-order and card fees, about 3.6–5.3% of maintenance billed. Messaging is about R410 / R1,756 /
     R6,572.
   - **Proplyst's own incremental infrastructure** is about **R60–R1,240 a month**, plus support time (1–4
     developer-days a month).
   - **Development:** R1.0m–R2.9m for all phases at illustrative day rates of R4,000–R8,000.
9. **What we need from the client:** the 68 questions in CLIENT_QUESTIONS. The critical ones:
   - burial rules and urgent-burial process;
   - purchase agreement and certificate wording (via its attorney);
   - fee, refund, transfer and expiry policies;
   - merchant or bureau account;
   - SMS needs and basic-phone share;
   - existing records for import;
   - website platform;
   - maps and plans;
   - its POPIA Information Officer.
10. **Fastest safe route to a pilot:**
    1. Fix the pre-existing security and CI issues (Phase 0).
    2. Ship the burial calendar, SMS confirmations, document upload and the record import (56–78 dd).
    3. Add certificates the moment the attorney approves the wording.
    4. Follow with rights requests and maintenance billing once the client's policies are confirmed.
    5. Defer payments, maps, online sales and media to later phases.
