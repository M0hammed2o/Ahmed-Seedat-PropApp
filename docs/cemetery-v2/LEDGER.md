# Customer ledger: invoices, payments, allocations, credit notes, plans, statements (migration 193)

Status: built and tested on the disposable stack (`cemetery_ledger.test.sql`). Not deployed.

## Model

- **Invoices.** `cemetery_invoices` and `cemetery_invoice_lines` snapshot the price, VAT rate and description at issue, so a later price change never alters them. Invoice numbers come from `cemetery_next_number`:
  - `CI-` invoices
  - `CN-` credit notes
  - `CR-` receipts
  - `RD-` rights documents
- **Payments.** `cemetery_ledger_payments` require evidence: an evidence type plus a reference.
  - Receipt, slip and provider references must contain a digit.
  - A proof of payment must be a verified, current document (`DOCUMENTS.md`).
  - A bank-statement line can be cited only through confirmed bank matching (`BANK_RECONCILIATION.md`). It cannot be typed in.
  - Each evidence reference is unique per organisation and type (case- and space-insensitive).
- **Allocations** apply a payment to invoices. They cannot exceed the payment or the invoice balance.
- **Credit notes** reduce an invoice. Ledger rows are immutable, so corrections are always new rows.
- **Maintenance plans** produce periodic invoices through `cemetery_run_maintenance_billing`. The run is idempotent per plan and period. The daily job calls it (`lib/cemetery/jobs.ts`).
- **Statements.** `GET /api/v1/cemetery/purchasers/:id/statement` returns opening balance, movements and closing balance.
- **Idempotency.** Every write accepts an idempotency key, unique per organisation.

## Roles

- Accountant and above: record payments.
- Manager and above: invoices, credit notes and plans.
- Every write goes through a `SECURITY DEFINER` function that calls `cemetery_require_role`. Tables are read-only to clients.
- The service role passes only for organisations with the module enabled.

## Credit-fee clearance

`cemetery_set_credit_fee_clearance(org, cleared, reference)` records that the organisation has cleared card or credit fees with its accountant. The reference is mandatory. Clients can update only the VAT and payment-terms columns of the settings directly.

## Not built (blocked)

- Online payment links, checkout and debit orders need a payment provider, credentials and the owner's approval. None exist.
- The provider interface is documented in `PROPOSED_ARCHITECTURE.md`. No live integration exists.

Rollback: `supabase/rollback/20260101000193_down.sql`. It refuses to run while data exists.

## Plot-level maintenance and collections (migration 202, 2026-11-18)

- **Who pays is confirmed, not assumed.** A maintenance plan may name the plot it maintains. It needs an active sale on
  that plot; a `rights_holder` plan must name the current rights holder; a `nominated_payer` is another customer on
  record who agreed to pay. Plans start `pending` and are billed only after a manager confirms the payer (note
  required, audited).
- **No double billing.** One open plan per plot (unique index), plus the existing one-invoice-per-plan-per-month rule.
- **Transfers.** The billing run skips a rights-holder plan whose plot changed hands or whose sale was cancelled;
  reconciliation shows it as "holder changed" until a manager re-confirms the payer.
- **Enrolment.** `cemetery_enrol_maintenance` (dry run by default) proposes one pending plan per sold plot without one,
  and reports unsold plots, plots already enrolled and archived holders. Unsold plots are never billed.
- **Collections.** `cemetery_arrears` returns ageing buckets, promise status and a follow-up priority;
  `cemetery_collection_contacts` is an append-only call log (recorder stamped from the session).
- Screens: `/cemetery/maintenance`, `/cemetery/collections`.

## Park-wide maintenance register (migration 203, 2026-11-18)

- **Every plot is in the register**, in exactly one category:
  - customer-billable;
  - awaiting confirmation;
  - sold with no charge yet ("unassigned");
  - charge suspended;
  - exempt;
  - internal (park-maintained).
- Unsold and reserved plots are always internal and never become customer debt.
- Exempt and internal designations need a reason, are audited, and block any charge on the plot.
- A configurable **standard monthly amount** per cemetery values each category for reporting. Nothing is invented when
  it is not set. Invoices still need a confirmed payer.
- Screen: `/cemetery/maintenance` (category tiles, report, filters, bulk confirm, change payer, designate).

## Billing hardening after independent verification (migration 205, 2026-11-18)

An independent verifier failed 202-203. Every finding was reproduced and fixed, each with a regression test
(`cemetery_billing_hardening.test.sql`):

- **Plot-linked plans only.** Every new plan names its plot (derived from the sale) and starts pending. The older
  create function now needs a sale. The billing run bills only plot-linked plans.
- **Confirmation is tied to ownership.** Confirming records the sale and rights holder it was given for. A resale or
  transfer, even with a nominated payer, needs a new confirmation. Invoices carry the current sale.
- **Never billed:**
  - archived payers;
  - designated plots;
  - plans whose confirmation no longer matches.
    The register shows these as "awaiting confirmation", using the same rule as the billing run.
- **Designations and charges** cannot coexist on any write path. Both triggers lock the plot row.
- **Call list:**
  - an instalment arrangement parks a customer only while it is up to date;
  - do-not-call applies only while it is the latest outcome;
  - promise status comes from the latest promise;
  - "kept" needs payments at least equal to the promised amount;
  - contacts can be logged at most 30 days late.
- **Rollbacks** restore the previous function bodies verbatim. The chain 205 → 203 → 202 was run, and each earlier
  test suite passed after each step.
- **Screens.** The register has Suspend/Resume/End per plan, Designate is offered for suspended plans, and the
  enrolment amount is empty until a standard is set.

## Monthly statements (migration 207, 2026-11-18)

- **What a statement is.** One per customer per ended month, for customers with a balance or activity. It is a frozen
  snapshot of `cemetery_statement`: opening balance, every invoice, credit note and payment in the month, and the
  closing balance.
- **Re-running a month** adds only customers still missing.
- **Statements are append-only.** Payments recorded later appear on the next statement.
- **Channel:**
  - the preferred channel, if its address is on record;
  - otherwise SMS when a phone number exists (works on any phone);
  - otherwise e-mail;
  - otherwise the **print list**.
    SMS is a two-segment summary; WhatsApp and e-mail list the lines.
- **Delivery** goes through the outbox as a transactional message (STOP respected, retries with backoff).
- **Fallback.** A statement whose message ends failed or blocked gets one alternative: WhatsApp/e-mail → SMS,
  SMS → e-mail, otherwise print. The daily job queues these; staff can also trigger them.
- Screen: `/cemetery/statements` (preview, produce, resend undelivered, delivery state), with a printable statement per
  customer.
- **Not automatic yet.** Producing a month is a staff action (manager+), so the client controls when every customer
  is messaged.

## Round-2 verifier fixes (migration 208, 2026-11-18)

- An instalment arrangement parks a customer only while the instalments not yet due cover what is still owed. Money
  paid before the arrangement no longer counts as instalments paid.
- A maintenance charge can only name the plot's active sale. The previous buyer of a resold plot cannot be billed
  through an old sale.
- A live charge on a plot whose sale was cancelled shows as awaiting confirmation (reconciliation:
  `plan_on_unsold_plot`).
- Promise dates must fall within 90 days of the call. The collections page lists one organisation only
  (`cemetery_arrears_for_org`).

## Round-3 verifier fixes (migration 209, 2026-11-18)

- Each statement opens at the customer's previous closing balance. `cemetery_statement_items` records exactly what
  each statement counted.
- The next statement lists every item not yet counted. Items dated in an earlier month are marked "earlier month",
  for example a payment received at month end and captured after statements went out.
- Each counted invoice or credit note voided since the last statement gets a "voided" reversing line.
- Nothing can fall between statements, and each closing is the next opening.
- A statement whose fallback channel is also blocked or fails goes on the print list. Statement tables cannot be
  truncated.

## Round-4 verifier fixes (migration 210, 2026-11-18)

- A month earlier than a customer's latest statement is never stated for that customer. Such customers are skipped
  and reported, and their late items appear on their next statement. The balance chain cannot split, and one
  customer cannot fail the whole run.
- A first statement's opening balance is the sum of exactly the items it records as counted, read in one query.
- A void is marked "earlier month" only when it happened before the statement's period.

## Scheduled monthly statements with approval (migration 214, 2026-11-19)

- Each organisation sets: on or off, the day of the month (1 to 28, SAST), and whether a manager must approve each
  run. Approval is required by default. Managers change this under Statements, "Automatic monthly statements".
- On or after the chosen day, the daily job proposes last month's run once. It stores a dry run showing how many
  statements would go out, by channel. Nothing is produced or sent at this point.
- A signed-in manager approves or rejects the run and must give a reason. Approving produces and queues the
  statements through the normal statement run. Rejecting sends nothing. The service role cannot approve, and an
  accountant can view but not decide.
- Each organisation gets one proposal per month. A decided proposal cannot be changed or deleted, and schedules
  and decisions go to the audit trail.
- With approval switched off, the job produces the run directly and records it as "sent automatically", including
  what was sent.
- Rollback: `supabase/rollback/20260101000214_down.sql`, run with the pre-214 app code. It refuses while any proposal
  exists, because proposals record what was approved and sent. Statements already produced are untouched. To stop
  automatic runs without rolling back, switch the schedule off.
- Tests: `supabase/tests/statement_scheduling.test.sql` passes 13/13 at UTC and at Etc/GMT-14.
