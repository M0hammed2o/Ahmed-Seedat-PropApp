# Municipal reconciliation: controlled pilot script

**Data.** Synthetic until the owner authorises real, redacted statements. Every figure below is
invented for the walkthrough; no real account numbers are used.

**Nothing leaves the system.** Disputes are recorded as manual submissions or sent through the
e-mail mock. No deployment, no live e-mail, no WhatsApp.

**Automated rehearsal.** `apps/admin/scripts/municipal-pilot-walkthrough.mjs` runs the same ten steps
against a production build pointed at a local stack, with screenshots at desktop and phone widths
(§ Rehearsal results).

## Before the pilot (owner decisions)

| Item                     | Needed for                         | Status (2026-11-23)                                                    |
| ------------------------ | ---------------------------------- | ---------------------------------------------------------------------- |
| Deploy 186–225           | Anything outside a laptop          | Not approved. 222 goes after the code deploy.                          |
| Malware scanner          | PDF and photo uploads              | Cloudmersive (production). Without it, use manual entry or CSV.        |
| Google Document AI       | Automatic reading of uploads       | Optional. Without it, staff type the figures in.                       |
| Inbound mail provider    | Statements by e-mail               | Not chosen. Optional for the pilot.                                    |
| Real redacted statements | Parser validation per municipality | Not provided. Start with manual entry.                                 |
| Tariff verification      | Published-tariff checks            | 5 schedules loaded, unverified. A named person checks each before use. |
| Pilot organisation       | Smart Utilities enabled            | Choose a demo or pilot org (utilities are enabled per org).            |

## Walkthrough

| #   | Step                         | Where                                                                   | Synthetic input                                                                                                                                        | Expected result                                                                                                                                                                                                                                      |
| --- | ---------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Add property and account     | Properties → (property) → Utilities → Municipal → Add account           | eThekwini, account `5009998877`, holder "Pilot Owner", services water + refuse, responsibility "Shared"                                                | The account shows `•••• 8877`. The full number never appears in the page.                                                                                                                                                                            |
| 2   | Import a statement           | Statements → Upload (PDF/photo), CSV, or Add manually                   | Statement 1: period 25 Aug–25 Sep 2026, opening R850, water 20 kL at R30 = R600, refuse R250, payment −R2,850 (5 Sep), closing −R1,150                 | The statement lands **To review**, with confidence and any issues listed. Nothing counts yet.                                                                                                                                                        |
| 3   | Review extracted fields      | Statements → Review                                                     | Compare with the document; correct any field; Save corrections                                                                                         | Corrections are kept (including tariff code, readings and multiplier).                                                                                                                                                                               |
| 4   | Confirm                      | Statements → Confirm                                                    | —                                                                                                                                                      | Status **Confirmed** and locked. A correction becomes a new version. Reconciliation runs.                                                                                                                                                            |
| 5   | Detect credit or discrepancy | Findings                                                                | Statement 2: period 25 Sep–25 Oct, opening **R0**, water R600, refuse R250 **twice**, closing R1,100. Payment of R500 on 8 Oct recorded under Payments | **Confirmed credit R1,150** (statement 1); **credit of R1,150 not carried forward**; **refuse charged twice** (R250); **payment of R500 not on the statement**. Managers get a notification. The estimate tile stays separate from confirmed credit. |
| 6   | Review the calculation       | Finding → Calculation and evidence                                      | —                                                                                                                                                      | The figures, statement and line ids, and explanation, plus "Next step". Estimates say they are estimates.                                                                                                                                            |
| 7   | Ask the assistant            | Conversations → manager assistant                                       | "Do I have municipal credit?" / "Which payments did the municipality not allocate?"                                                                    | Answers from stored records, within the user's access, saying confirmed versus estimated. A tenant gets no municipal data.                                                                                                                           |
| 8   | Prepare a dispute            | Findings → tick → Prepare dispute (or ask the assistant to prepare one) | Tick "not carried forward" and "refuse twice"                                                                                                          | A **draft** with the evidence. Nothing is sent.                                                                                                                                                                                                      |
| 9   | Approve the draft            | Disputes → Open → Approve (manager/owner)                               | A manager or the real owner approves. An accountant or viewer cannot.                                                                                  | **Approved**, tied to the exact text (any edit needs re-approval).                                                                                                                                                                                   |
| 10  | Track the result             | Disputes → Submit (record manual submission) → Acknowledged / Resolved  | Submit as **manual** (pilot). When the municipality really replies, record its reference and outcome.                                                  | Acknowledged and Resolved each need the municipality's reference or document. **Never type a reference that did not come from the municipality.** An agreed credit becomes available to pass to tenants (approval required).                         |

## Stop rules during the pilot

- Do not confirm a statement that does not match the document.
- Do not mark a dispute acknowledged or resolved without the municipality's reference or document.
- Tenant credits only by an authorised person, only from confirmed or agreed credit. They are never
  automatic.
- Any finding that looks wrong: dismiss it with a reason, and report it to the developers with the
  statement.

## Rehearsal results

Filled in from the automated run. See `docs/MUNICIPAL_RECONCILIATION.md` §17 for the full results.
