# Cemetery pilot: revised milestone plan (2026-11-01, after Phase 0)

This revises only the **pilot route** in [IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md). The full V2 roadmap
(Phases 0–4, 251–364 developer-days) is unchanged and stays the plan for everything after the pilot.

## What changed since the audit

Phase 0, as approved by the owner on 2026-11-01, is **built and tested on branch `phase0/security-reliability`**. It is
**not deployed**: production needs the owner's approval first
([docs/phase0/PHASE0_DEPLOYMENT_PLAN.md](../phase0/PHASE0_DEPLOYMENT_PLAN.md)).

| Pilot "Phase 0 essentials" (roadmap)               | Status                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------- |
| Guard on organisation module and billing columns   | Done (migration 186). The Super Admin toggle is still SQL/service role only |
| `main` CI gate                                     | Done (takes effect on merge)                                                |
| Error tracking and health                          | Done (migration 190, `/api/health`, uptime workflow)                        |
| Fail-closed rate limiting on public routes         | Done                                                                        |
| Cemetery capability table (§1.2)                   | **Not started** (moved to M1 below)                                         |
| Contacts, consent and encrypted identifiers (§1.3) | **Not started** (moved to M1 below)                                         |

Two additions came from the owner's brief: the financial integrity fixes (void, duplicates, PayFast webhook) and
reservation expiry (TD-83). The expiry work was scheduled for Phase 1; it is done.

## Milestones

**Assumptions:**

- one full-time developer, 5 developer-days (dd) a week;
- weekends excluded;
- South African public holidays excluded (16 Dec 2026, 25 Dec 2026, 1 Jan 2027);
- a two-week break from 21 Dec 2026 to 1 Jan 2027;
- start on Monday 9 Nov 2026, after Phase 0 is deployed;
- estimates are the roadmap's, unchanged.

Dates are derived from those assumptions; they are not commitments. Each milestone needs the client input listed
**before** it starts. A late input moves everything after it day for day.

| #   | Milestone                                                                                                                               | dd    | Earliest finish    | Latest finish      | Needs from the client / owner before it starts                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------------------ | ------------------ | ------------------------------------------------------------------------------------------------------- |
| M0  | Phase 0 deployed and verified in production                                                                                             | 1–2   | week of 2 Nov 2026 | week of 2 Nov 2026 | **Owner approval** of the Phase 0 results; decision on demo reservations A-030 and B-035                |
| M1  | Pilot foundations: cemetery capabilities (who may book, sell, refund) and contacts and consent (E.164 phones, SMS consent, opt-out)     | 6–8   | 16 Nov 2026        | 18 Nov 2026        | Role matrix confirmed (CLIENT_QUESTIONS roles section); Vault key approach agreed                       |
| M2  | Record import (existing registers into Proplyst) and site documents (upload, malware scan, private storage)                             | 11–17 | 1 Dec 2026         | 11 Dec 2026        | **The client's existing records** (export or spreadsheets) by 16 Nov; document types they keep          |
| M3  | Burial calendar: operating days (Wed/Fri/Sat/Sun configurable), slots, urgent-burial exceptions, double-booking refused by the database | 18–24 | 11 Jan 2027        | 29 Jan 2027        | **Signed-off operating rules**, including the urgent and religious burial process, by 1 Dec             |
| M4  | Transactional SMS (booking confirmations and reminders only), consent, quiet hours and STOP                                             | 12–16 | 27 Jan 2027        | 22 Feb 2027        | **The client's own SMS account live** (SMSPortal or Panacea) by mid-January; sender ID approved         |
| M5  | Pilot UAT, fixes and go-live                                                                                                            | 5–7   | 3 Feb 2027         | 3 Mar 2027         | Imported data validated by the client; **POPIA operator agreement signed** (LEGAL Q16); UAT users named |

**Totals:**

- **M1 to M5:** 52–72 dd.
- **With M0:** 53–74 dd.
- **Development complete:** 3 Feb – 3 Mar 2027.
- **Realistic go-live target: mid-March 2027.** This adds about two weeks of contingency for client inputs and UAT
  feedback. With two developers working in parallel, the window moves earlier by about 4–6 weeks: M2 and M3 can run
  side by side, but M4 still waits for the SMS account.

**Not in the pilot**, unchanged from the roadmap:

- certificates (8–11 dd), added as soon as the attorney approves the wording;
- rights requests and maintenance billing, which wait for the client's policies and the CPA answers;
- Phases 2–4: payments and debit orders, maps, online and WhatsApp sales, media.

## Risks to the dates

- **Client inputs** are the main schedule risk: records for import, operating rules, the SMS account, the POPIA
  agreement. None of them is in Proplyst's control.
- **December.** Little client feedback is likely between mid-December and early January, so M3 acceptance may slip
  into mid-January even if development finishes earlier.
- **Import quality.** Paper or spreadsheet registers often need cleaning. M2's upper estimate assumes one cleaning
  round with the client.
- **Phase 0 deployment** must happen first. Pilot features build on migrations 186–190 and on the repaired CI gate.
