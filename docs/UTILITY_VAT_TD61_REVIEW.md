# Utility recharge VAT and ledger posting: TD-61 review

**Date:** 2026-12-06 · **Code reviewed:** branch `feature/property-groups-onboarding`, commit `ca785e6` (migrations up to 243)
**Type:** read-only review. No code, migration or data was changed. The only output is this document.
**Readers:** the developer, and the client's accountant / tax practitioner.

This document has three parts:

- **Part A: technical facts, verified in the code.** What the system does today, with file:line references.
- **Part B: accounting policy decision required (not decided).** The options, standard South African practice
  described as options, and the questions only the accountant can answer.
- **Part C: can a safe, configurable mechanism be built now?** The exact change list, the risk, and a
  recommendation.

Nothing in Part B is a decision. Every VAT-law point in it is labelled for the accountant to confirm.

References are written `file:line`. Migration files are shortened to their number, for example
`220:526` means `supabase/migrations/20260101000220_security_hardening.sql` line 526. `billing.ts` means
`apps/admin/lib/smartUtility/billing.ts`. Later migrations replace earlier `create or replace` definitions,
so every function below is cited at its **latest** definition.

---

## Summary

1. **Every utility recharge invoice posts its full VAT-inclusive amount to 4000 Rent Income.**
   `issue_manual_invoice()` (latest `220:526-592`) posts one entry, debit 1100 and credit 4000, both for
   `invoices.amount` (`220:573-586`). No VAT line is posted anywhere. Rent invoices do the same (`187:30-87`).
2. **VAT is only calculated on the utility charge, never on the invoice.** It is computed per tariff line
   from the tariff's own VAT settings (`money.ts:55-69`), stored on `utility_charges.vat_amount`, and appears
   on the invoice only as text inside the line description ("incl. VAT R…", `billing.ts:1509-1510`).
   Invoices and invoice lines have no VAT columns (`152:30-39`).
3. **`vat_ledger_split_pending` is a warning label only.** It is added to a charge's `review_flags` when the
   organisation has a VAT number and the charge carries VAT (`billing.ts:261-277`). It is read in exactly
   one place, the staff billing screen (`BillingSection.tsx:131`, `737-738`). No posting, report or SQL
   function reads it.
4. **The default chart of accounts has no VAT account and no utility income account** (`051:27-48`).
5. **A configurable split is technically contained.** Only `issue_manual_invoice()` has to change to post
   the split. Payments, payment reversals and voids work without change: payments move the gross amount
   between 1000 and 1100, and voids mirror whatever lines were posted. Part C has the full change list.
6. **Recommendation:** build the parts that post nothing now (a read-only utility VAT report, line
   tagging, closing the gaps in flag coverage). Build the posting split **after** the accountant decides,
   because that decision fixes which accounts are used and on which VAT basis (Part C.4).

---

## Part A: technical facts (verified in code)

### A1. Where utility charges come from

All metered and recharge billing goes through `utility_charges` (table `176:200-231`; VAT columns
`amount_excl_vat` and `vat_amount` at `178:370-371`; `review_flags` at `178:373`). Charges are created by
`generateCharges()` (`billing.ts:359`), and every insert goes through `insertCharge()` (`billing.ts:261`).

| Charge type (`charge_type`)                                                    | Created at                                                               | VAT stored                                                                                                |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `consumption` / `excess` (metered submeter, block, flat or time-of-use tariff) | `billing.ts:639-692` via `computeTariffCharge()` (`tariffEngine.ts:262`) | yes, from the tariff (`money()` `billing.ts:347-356`)                                                     |
| `allocation` (shared meter split between units)                                | `allocateSharedMeter()` `billing.ts:894`, VAT at `1093-1096`             | yes, `incl − excl`                                                                                        |
| `allowance_fee` (agreed fixed monthly utility amount)                          | `billing.ts:490-530`                                                     | **no**: `amount_excl_vat` and `vat_amount` are `null` (`518-519`); note "VAT treatment per lease" (`526`) |
| `true_up` (actual vs an earlier estimate, shortfall)                           | `trueUpEstimates()` `billing.ts:743`, insert `860-890`                   | yes, the difference (`883-884`)                                                                           |

Other paths that change amounts but create no charge:

- **Utility credits** (`utility_credits`, `178:425`) come from true-up overcharges (`billing.ts:839-859`),
  from `creditCharge()` (`billing.ts:1379`) and from municipal reconciliation findings
  (`municipal_finding_allocate_tenant_credit()`, `224:178`, insert at `224:257`). They are **not posted to
  the ledger**. They reduce the lease's next charge (`applyOpenCredits()`, `billing.ts:1133-1186`), and the
  VAT on that next charge is rescaled in proportion (`rescaleVat()`, `billing.ts:1113-1127`).
- **Adjustments** (`adjustCharge()`, `billing.ts:1285`) apply to draft charges only.
- **Legacy monthly readings** (`utility_readings`, `163:303`) record consumption only. They have no
  invoicing path (verified: migration 163 creates no invoice).
- **Hand-typed manual invoices** (`POST /api/v1/invoices` → `create_manual_invoice()`) can contain
  electricity or water lines typed by staff. Those lines carry no VAT data and no link to
  `utility_charges`, so no mechanism based on charges can see them.

### A2. How utility charges become invoice lines

`invoiceCharges()` (`billing.ts:1435-1652`) turns approved charges into **draft** manual invoices. It never
issues them.

1. It claims the charges (`approved` → `invoiced`, conditionally) so a charge cannot land on two invoices
   (`1467-1481`).
2. It builds the lines. An untouched metered charge with a fixed charge becomes two lines, usage and fixed
   (`1530-1548`). Anything else becomes one line with the final amount (`1543-1549`). Each line's
   `unitPrice` is the **VAT-inclusive** amount. VAT appears only in the description text,
   `", incl. VAT R…"`, whenever `vat_amount > 0` (`1509-1510`). In the two-line case that text sits on the
   fixed-charge line but states the VAT of the whole charge (`1537`).
3. It creates a new draft with `create_manual_invoice()` (`1609-1620`; reference `UTIL-<period>`,
   description "Utility recharge (metered)"). If the arrangement's `invoice_mode` is `with_draft_invoice`,
   it instead appends to an existing draft manual invoice for the same lease and month through
   `update_manual_invoice()` (`1552-1606`). Such an invoice can therefore mix utility lines with other
   lines.
4. It links the charges to the invoice with `utility_charges.invoice_id` (`1627-1634`). This link is the
   **only** one between a charge and an invoice, and it is at invoice level, not line level.

Storage:

- `invoice_line_items` (`152:30-39`) has `description`, `quantity`, `unit_price`, `amount` and
  `sort_order`. It has **no VAT amount, no tax code and no link to a utility charge**. `invoices` has no VAT
  columns (verified: no later migration adds any).
- `create_manual_invoice()` and `update_manual_invoice()` (both latest at `152:145-292`) set
  `invoices.amount = Σ quantity × unit_price` (`152:206`, `152:269`). `update_manual_invoice()` deletes and
  re-inserts every line (`152:256`).
- A draft is freely editable. The edit route passes only description, quantity and unit price
  (`apps/admin/app/api/v1/invoices/[id]/route.ts:181-193`), and accountants may write draft lines directly
  (`153:52`). Nothing stops someone editing or deleting a utility-generated line on a draft while the charge
  stays linked as `invoiced` (verified: no utility check in the invoice routes or in any migration except
  the release-on-void trigger below).

### A3. Journal lines posted (current behaviour)

| Event                                | Function (latest definition)                                                                                                                                                                     | Debit                                      | Credit               | Amount                                                         | Entry date                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ | -------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Charges added to a draft invoice     | `invoiceCharges()` → `create/update_manual_invoice()`                                                                                                                                            | —                                          | —                    | nothing is posted                                              | —                                                                      |
| **Issue a manual (utility) invoice** | `issue_manual_invoice()` `220:526-592` (posting `220:573-586`)                                                                                                                                   | 1100 Accounts Receivable                   | **4000 Rent Income** | `invoices.amount` (gross, including VAT)                       | `current_date`; `source_type 'rent_invoice'`, `source_id` = invoice id |
| Issue a rent invoice                 | `invoice_rent_schedule()` `187:30-87`                                                                                                                                                            | 1100                                       | 4000                 | schedule amount (gross)                                        | the due date                                                           |
| Record a payment                     | `record_invoice_payment()` `220:629-746` (posting `220:705-723`)                                                                                                                                 | 1000 Business Bank                         | 1100                 | payment amount                                                 | date paid                                                              |
| Reverse a payment                    | `reverse_invoice_payment()` `220:749-835` (posting `220:790-801`)                                                                                                                                | 1100                                       | 1000                 | payment amount                                                 | `current_date`                                                         |
| Void an invoice                      | `void_invoice()` `220:838-925`: finds the open `rent_invoice` entry by source id (`220:883-895`) and calls `reverse_journal_entry()` (`241:475-552`, which mirrors **every** line of that entry) | (mirror of the original)                   | (mirror)             | as originally posted                                           | today in Africa/Johannesburg (`220:902-906`)                           |
| Void side effect                     | trigger `release_utility_charges_from_invoice()` `179:186-219`                                                                                                                                   | —                                          | —                    | charges go back to `approved`, unlinked                        | —                                                                      |
| Utility credit created or applied    | `utility_credits`, `applyOpenCredits()`                                                                                                                                                          | —                                          | —                    | no entry; the next charge, and so the next invoice, is smaller | —                                                                      |
| Opening credit applied (cutover)     | `apply_opening_credit()` `241:398` (posting `241:459-463`)                                                                                                                                       | 2200                                       | 1100                 | credit applied                                                 | —                                                                      |
| Municipal bill entered as an expense | `record_expense()` `038:23-86`                                                                                                                                                                   | expense account matched by name, else 5900 | 1000 or 2000         | gross; **no input VAT**                                        | —                                                                      |

There are no credit notes for property invoices. The "Credit note" logic in migrations 209-211 belongs to
the separate cemetery ledger.

### A4. Current VAT treatment

**Where it is computed: on each tariff line, then summed per charge.**

- Tariffs carry `vat_inclusive` (default `true`, `176:176`) and `vat_rate` (default 15, `178:199`).
- Each priced line (`priced()` `tariffEngine.ts:197-215`; fixed charge `tariffEngine.ts:300-314`) is rounded
  once, half-up, to the cent (`divRound` / `lineCents`, `money.ts:28-41`). VAT is then split from that
  rounded line (`vatSplit()`, `money.ts:55-69`):
  - VAT-inclusive tariff: `excl = round_half_up(incl × 100 / (100 + rate))`, `vat = incl − excl`
  - VAT-exclusive tariff: `vat = round_half_up(excl × rate / 100)`, `incl = excl + vat`
- Charge totals are the sums of the lines (`tariffEngine.ts:435-442`), stored on the charge
  (`billing.ts:347-356`).
- Shared meters: the inclusive and exclusive amounts are each allocated by largest remainder, and
  VAT = incl − excl per share (`billing.ts:1004-1005`, `1045-1096`). A share's VAT can therefore differ by
  a cent from applying the rate to that share directly.
- Credits and adjustments rescale VAT in the original proportion, half-up (`billing.ts:1113-1127`).
- **The VAT comes from the tariff, whatever the landlord's VAT status.** Nothing in the calculation checks
  whether the organisation is a VAT vendor.

**On the invoice:** there is no VAT figure. The PDF is titled "INVOICE" (`apps/admin/lib/invoicePdf.ts:101`),
prints the organisation's VAT number if one is set (`85-86`), and shows a single Total (`172`) with no VAT
breakdown. Utility VAT is visible only in the line description text. Tenant utility statements show
Excl. VAT / VAT / Total per line and in total (`statements.ts:452`, `463`), with the note "Amounts include
VAT where the tariff includes VAT." (`statements.ts:255`). Both appear whatever the vendor status.

**Rent:** for rental agreements without a signed lease (migration 238), `leases.rent_amount_excl_vat` and
`rent_vat_percent` (`238:48-49`) give a gross `rent_amount = round(excl × (100 + vat) / 100, 2)`
(`238:269`, `241:1126`). The gross is invoiced and posted to 4000. Rent VAT is not split either, which is
the note added to TD-99.

**Output VAT liability account:** none, for rent or for utilities. **VAT report:** none (verified: a search
for VAT201, VAT return, output VAT and output tax across `apps/` and `supabase/` finds only the flag code).

### A5. What `vat_ledger_split_pending` does

- **Where it is set:** only in `insertCharge()` (`billing.ts:261-277`), when `ctx.vatRegistered` is true and
  `Number(vat_amount ?? 0) !== 0`. `vatRegistered` means `organizations.vat_no` is not blank, read once per
  run (`billing.ts:404-408`, `432`).
- **What it covers:** consumption, excess, shared allocation and true-up charges.
- **Gaps:**
  1. Fixed-allowance charges are never flagged, because their VAT is `null`. For a VAT vendor that is the
     case most likely to be missed.
  2. The flag records the VAT-number state when the charge was created. It is never cleared or re-evaluated.
  3. Charges created before the safe default (2026-10-11) were not flagged. Whether any exist in production
     is Unknown: settling it needs a read-only query of `utility_charges`.
- **Where it is read:** only the staff billing screen. The label "VAT posts to rent income: split it
  manually for your VAT return" is at `apps/admin/components/smartUtility/BillingSection.tsx:131`, shown
  at `737-738`. The flag is also returned by `GET /api/v1/properties/[id]/utility-charges` (`route.ts:46`)
  and selected by `statements.ts:194`, but statements do not print it.
- **Effect on the ledger:** none. It is purely informational.
- **Test:** `apps/admin/lib/smartUtility/__tests__/estimates.integration.test.ts:294-343` (asserts the flag
  for an organisation with a VAT number).

### A6. Chart of accounts

Default chart (`seed_chart_of_accounts()`, latest `051:27-48`):

| Code                      | Name                                                          | Type              |
| ------------------------- | ------------------------------------------------------------- | ----------------- |
| 1000                      | Business Bank Account                                         | asset             |
| 1010                      | Trust Bank Account                                            | asset (trust)     |
| 1100                      | Accounts Receivable                                           | asset             |
| 2000                      | Accounts Payable                                              | liability         |
| 2100                      | Tenant Deposits Held                                          | liability (trust) |
| 3000                      | Owner Equity                                                  | equity            |
| 4000                      | Rent Income                                                   | income            |
| 4100                      | Late Fee Income                                               | income            |
| 4900                      | Deposit Deduction Income                                      | income            |
| 5000 / 5100 / 5900 / 5950 | Maintenance / Management Fee / Other / Trust Interest Expense | expense           |

Added only when needed, by `ensure_cutover_accounts()` (`239:193-207`): 2200 Tenant Credits and
Prepayments, 2300 Unallocated Receipts (Suspense), 3900 Opening Balance Equity.

- **No VAT output (or input) account exists**, and neither does a utility income or recovery account.
- Codes **2400** and **4200** appear nowhere in the migrations or `apps/admin/lib` (verified by search), so
  they are free as system codes. Accountants can create custom accounts directly (RLS policy `035:60-63`),
  so a given organisation may already use either code for something else.
- `post_journal_entry()` (`142:40-133`) refuses unknown accounts, unbalanced or zero-value entries, and
  closed periods. Posted journal lines are immutable (`prevent_journal_lines_mutation()`, `035:207-218`).

**VAT registration is recorded per organisation only** (`organizations.vat_no`, `017:12`). The ownership
entities (`owners`: individual, company or trust, `022:64`) have no VAT field, and invoices are issued in
the organisation's name and VAT number (presentation snapshot, `220:557-567`). An organisation run as a
property group with several companies or trusts cannot record different VAT status per entity today.

### A7. Reports that depend on this posting

| Report                                                               | Source                                                          | Effect of today's posting                                                                                                                                                                   |
| -------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trial balance (`apps/admin/app/api/v1/trial-balance/route.ts`)       | all journal lines, by account                                   | 4000 includes utility VAT. Any new account would appear automatically.                                                                                                                      |
| Tax pack (`compute_tax_pack()`, `053:10-58`)                         | income and expense accounts only                                | For a VAT vendor, income includes the VAT on utilities (and on VAT-inclusive rent).                                                                                                         |
| Owner statements (`generate_owner_statements()`, latest `156:23`)    | **cash**: all `payment` entry debits per property (`156:70-75`) | VAT-inclusive receipts count as "rent collected". Management fee and reserve percentages apply to that gross figure (`156:135-137`). A split on the invoice side would **not** change this. |
| Owner financial summary (`owner_financial_summary()`, `220:316-405`) | rent schedules and the `expenses` table                         | Utility recoveries do not appear at all. Utility expenses appear gross.                                                                                                                     |
| Reports page                                                         | payments, not the ledger                                        | unaffected                                                                                                                                                                                  |
| VAT201 / VAT report                                                  | none exists                                                     | the VAT inside 4000 must be extracted by hand                                                                                                                                               |

### A8. Related observations (outside TD-61 itself, but relevant to the decision)

1. **Non-vendor wording.** Invoice lines say "incl. VAT R…" (`billing.ts:1509-1510`) and statements show a
   VAT column (`statements.ts:452`, `463`) even when the organisation has no VAT number. The figure is the
   municipal VAT embedded in the tariff, not VAT charged by the landlord. See decision D7.
2. **Fixed-allowance charges have no VAT basis** and are never flagged (A5).
3. **Rent VAT is also posted inside 4000** (A4).
4. **The invoice PDF has no VAT breakdown and does not say "tax invoice"** (A4). See decision D8.
5. **Utility credits produce no credit note.** They silently reduce the next charge (A1). See decision D6.
6. **No input VAT is recorded anywhere** (`record_expense()`, A3). The system cannot produce a VAT201 even
   after an output split.
7. **Draft utility invoices can be edited without a guard**, and the charge-to-invoice link is invoice-level
   only (A2).
8. **VAT status is recorded per organisation, not per ownership entity** (A6).
9. The issue entry is dated `current_date`, the database date (`220:578`), while void uses South African
   time explicitly (`220:903`). Supabase databases default to UTC (Likely; not checked on this project), so
   an invoice issued shortly after midnight South African time could be dated the previous day. Minor, but
   relevant to VAT period cut-off.

---

## Part B: accounting policy decision required (not decided)

> Everything in this part is for the client's accountant or tax practitioner to decide. The statements
> about South African VAT are general background, given to frame the questions. They are not advice and
> not a decision. Section references are to the Value-Added Tax Act, 1991.

### B1. VAT background the decision depends on (accountant to confirm)

- **Only a registered vendor levies output VAT** (s7(1)(a)), at the standard rate (15% per the brief;
  confirm the rate in force at implementation). A non-vendor charges no VAT and must not issue a tax
  invoice.
- **What the lease is matters.**
  - Letting **commercial** property is generally a taxable supply at the standard rate. Utility costs
    recovered from a commercial tenant **as part of the lease consideration** are then generally part of
    that taxable supply. A vendor would declare output VAT on the recovery even though the municipality
    already charged VAT to the landlord, and claims that municipal VAT as input tax.
  - Letting a **dwelling** (residential accommodation) is generally an **exempt** supply (s12(c)). The
    accountant must say how utility recoveries under a residential lease are treated: part of the exempt
    supply, a separate supply, or a disbursement. A lessor that lets only dwellings may not be a vendor at
    all.
- **Agent or disbursement rules** (s54) can apply where a cost is genuinely paid on the tenant's behalf.
  This typically depends on whose name the municipal account is in.
- **Accounting basis.** Most vendors account on the **invoice basis**: output VAT is due in the period the
  invoice is issued. Some categories may use the **payments basis** (s15), where VAT is due when payment is
  received. This changes the design materially (Part C.4).
- **Documents.** A vendor's invoice to a tenant may need to meet tax-invoice requirements (s20: the words
  "tax invoice", the VAT number, the VAT amount or a statement that the total includes VAT at the rate,
  and so on). A later reduction such as a credit or refund may need a credit note (s21).
- **Each legal entity is its own vendor, or not.** In a group of companies or trusts, the VAT status of the
  **entity that is the lessor** decides the treatment. Today the system records only the organisation's
  VAT number (A6).

### B2. Options

The options combine. **A** decides where the VAT goes. **B1 or B2** decides where the net amount goes.
**C** applies to entities that are not VAT vendors. **D** keeps things as they are.

| Option                                 | Posting on issue of a utility invoice (gross G, VAT V, net G − V)                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D. Status quo ("pending")**          | Dr 1100 G / Cr 4000 G. VAT is extracted by hand from a report for the VAT201.                                                                                          |
| **A. Output VAT split**                | Dr 1100 G / Cr **Output VAT (liability, for example 2400)** V / Cr income N, where N = G − V                                                                           |
| **B1. Separate income account**        | the net N goes to a new **"Utility recoveries" income account** (for example 4200) instead of 4000                                                                     |
| **B2. Offset against utility expense** | the net N is **credited to the utility expense account** that the municipal bill is debited to (a contra-expense or recovery account in the expense section)           |
| **C. Non-vendor entity**               | No output VAT. Dr 1100 G / Cr income (4000, or 4200 / an expense offset under B1 or B2) G. Wording that suggests the landlord charges VAT is removed or reworded (D7). |

V is the VAT already stored on the linked utility charges (Σ `utility_charges.vat_amount`). It is computed
per tariff line with each tariff's own rate (A4), not as 15/115 of the invoice total. The two can differ by
a few cents per invoice. The accountant must accept rounding per line (D9).

### B3. Impact of each option

|                              | D. Status quo                                             | A. Output VAT split                                                                                                                                        | B1. Separate income                                                                                               | B2. Expense offset                                                             | C. Non-vendor                                      |
| ---------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------- |
| **Income statement**         | Rent income overstated by utility VAT (vendor)            | Income is net of VAT                                                                                                                                       | Rent and utility recoveries shown separately (gross presentation: recovery income and utility expense both shown) | Revenue lower; utility expense shown net, i.e. the landlord's unrecovered cost | Recovery is income (or an offset) at gross; no VAT |
| **Balance sheet**            | No VAT liability shown; it exists off-ledger for a vendor | Output VAT liability builds up until the VAT201 is paid (needs a settlement journal: Dr Output VAT / Cr Bank, for which there is no in-app path today, A8) | no change                                                                                                         | no change                                                                      | no change                                          |
| **VAT201 output VAT**        | worked out by hand from charges or a report               | the utility portion is available from the Output VAT account (input VAT still not recorded)                                                                | n/a (net only)                                                                                                    | n/a                                                                            | nothing to declare                                 |
| **Tax pack** (`053`)         | income includes VAT                                       | income net                                                                                                                                                 | 4000 and 4200 appear separately                                                                                   | utility expense appears net                                                    | gross                                              |
| **Owner statements** (`156`) | gross cash, fee on gross                                  | **unchanged** unless changed separately (cash-based, D10)                                                                                                  | unchanged                                                                                                         | unchanged                                                                      | unchanged                                          |
| **Tenant invoice**           | total G                                                   | **total G, unchanged**                                                                                                                                     | unchanged                                                                                                         | unchanged                                                                      | unchanged (wording only)                           |

In every option **the tenant's total is unchanged**. Only the landlord's ledger, the presentation of VAT on
the document, and possibly the wording change. A VAT summary line on the invoice (D8) would show V inside
G; it would not add to G.

### B4. Decisions needed from the accountant

| #   | Question                                                                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | For each lessor entity: is it a VAT vendor? Is the organisation itself the lessor, or does it act for owners who are the lessors (which would make **their** VAT status the relevant one)?                                                                |
| D2  | For commercial leases: are utility recoveries part of the taxable lease supply at the standard rate? For residential leases: are they exempt, a separate supply, or a disbursement? Are mixed-use properties apportioned?                                 |
| D3  | Option A: post output VAT to a liability account? Which code and name (proposal: 2400 "VAT Output")?                                                                                                                                                      |
| D4  | The net recovery: 4000 (as today, net), a new income account (B1, proposal 4200 "Utility Recoveries"), or an offset against utility expense (B2)?                                                                                                         |
| D5  | Invoice basis or payments basis, per vendor? (Payments basis needs a different, larger design; see C.4.)                                                                                                                                                  |
| D6  | Utility credits: is carrying a reduction to the next charge acceptable, or does a reduction of an issued invoice need a credit note (s21)?                                                                                                                |
| D7  | Non-vendors: should "incl. VAT R…" be removed from invoice lines and statements, or reworded (for example "municipal tariff includes VAT")?                                                                                                               |
| D8  | VAT vendors: must the tenant invoice meet tax-invoice requirements (title, VAT amount or rate statement, and so on)?                                                                                                                                      |
| D9  | Is VAT calculated per tariff line and per charge (rounding at line level) acceptable, rather than 15/115 of the invoice total?                                                                                                                            |
| D10 | Owner statements: should VAT collected be excluded from distributable "rent collected" and from the management-fee base?                                                                                                                                  |
| D11 | Fixed monthly utility amounts (`allowance_fee`): do they include VAT, at what rate, and is this stated in the lease?                                                                                                                                      |
| D12 | History: is the VAT on utility invoices already issued (posted gross to 4000) left as is, or reclassified by a one-off, accountant-approved journal for periods that are still open? The VAT201s already filed (worked out by hand) must not be affected. |
| D13 | Rent VAT (the same issue for VAT-inclusive rent): handle in the same change or separately?                                                                                                                                                                |

---

## Part C: a safe configurable mechanism

### C1. Shape

An organisation-level setting, `organizations.utility_vat_ledger_mode`:

| Value                   | Behaviour                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pending` (**default**) | Exactly today's posting: Dr 1100 G / Cr 4000 G. The flag stays as it is.                                                                                                                                                                                                       |
| `split_output_vat`      | On issue, the VAT on the linked utility charges goes to the Output VAT account and the net to the configured income account (4000 by default, or 4200 / an expense offset once D4 is decided). Non-utility lines on the same invoice still post to 4000 at their gross amount. |

Optional second setting: `utility_recovery_account_code` (null = 4000).

Properties of this shape:

- **Off by default.** Every existing organisation keeps `pending`, so no posting changes until someone opts
  in.
- **Protected by the existing guard.** A new organisation column is refused for signed-in users by the
  allow-list trigger `organizations_guard_controlled_columns()` (`186`), so it can change only through a
  dedicated SECURITY DEFINER function with a role check and an audit event.
- **The mode applies when the invoice is issued.** Voids reverse whatever was actually posted, because
  `reverse_journal_entry()` mirrors every line (`241:475-552`). An invoice issued under `pending` and
  voided after the switch reverses its original two lines, which is correct.
- **Limitation:** the setting is per organisation, while VAT status is per lessor entity (A6, D1). An
  organisation that issues invoices for several entities with different VAT status needs either one
  organisation per entity, or an entity-level setting (a larger change: VAT number per owner, plus invoice
  presentation per entity). This review does not propose that.

### C2. Exact change list

**One new migration (for example 244), additive:**

1. `alter table organizations add column utility_vat_ledger_mode text not null default 'pending' check (… in ('pending', 'split_output_vat'))`,
   plus optionally `utility_recovery_account_code text`.
2. `set_utility_vat_ledger_mode(p_org_id, p_mode, p_reason)`: SECURITY DEFINER; principal or accountant
   only; writes an audit event (old mode, new mode, reason, actor); refuses a no-op.
3. `ensure_utility_vat_accounts(p_org_id)`: lazily inserts 2400 "VAT Output" (liability, business) and, if
   chosen, 4200 "Utility Recoveries" (income), following the `ensure_cutover_accounts()` pattern
   (`239:193-207`). **It must refuse**, rather than use `on conflict do nothing`, if the code already exists
   with a different `account_type`, because accountants can create custom accounts (`035:60-63`).
4. Recommended: `alter table invoice_line_items add column utility_charge_id uuid references utility_charges(id), add column vat_amount numeric(12,2)`
   (both nullable). Then change `create_manual_invoice()` and `update_manual_invoice()` (`152:145-292`) to
   persist optional `utilityChargeId` and `vatAmount` keys from the line JSON. Signatures stay the same.
5. Change `issue_manual_invoice()` (latest `220:526-592`). In `pending` mode, and whenever no utility
   charge with VAT is linked, the posted lines must stay **byte-identical** to today's. In
   `split_output_vat` mode:
   - `V = Σ uc.vat_amount` and `G_u = Σ uc.total_amount` over `utility_charges uc` with
     `uc.invoice_id = p_invoice_id and uc.status = 'invoiced'`.
   - Reconciliation guard: `G_u` must equal the sum of the line amounts tagged with those charges, and must
     not exceed `invoices.amount`. Otherwise raise `utility_lines_changed`: refuse to issue and say why.
     Never fall back silently to the other treatment.
   - Post Dr 1100 `invoices.amount` / Cr 2400 V / Cr income account `invoices.amount − V`. Keep
     `source_type 'rent_invoice'` and `source_id = p_invoice_id`, because `void_invoice()` finds the entry
     by exactly those two values (`220:883-895`). Skip the VAT line when V = 0.
   - Optionally stamp `invoices.vat_ledger_mode_at_issue` and `invoices.output_vat_amount` for reporting.
     The function is SECURITY DEFINER and already updates the row at issue (`220:588-589`); issued
     invoices are otherwise protected by RLS (`153:39`).
6. No change is needed to `record_invoice_payment()`, `reverse_invoice_payment()`, `void_invoice()`,
   `reverse_journal_entry()` or `invoice_rent_schedule()` **on the invoice basis**.

**Application code:**

7. `billing.ts` `invoiceCharges()`: pass `utilityChargeId` (and the line's VAT share) on each generated line
   (`1513-1548`). In the append path, read and pass back `utility_charge_id` for the existing lines
   (select at `1566`, mapping at `1577-1590`).
8. `billing.ts` `generateCharges()` and `insertCharge()`: read the mode with `vat_no` (`404-408`). Add
   `vat_ledger_split_pending` only in `pending` mode (`265-277`). Add a new flag (for example
   `vat_basis_not_set`) for `allowance_fee` charges when the organisation has a VAT number. Make the label
   in `BillingSection.tsx:131` depend on the mode, so that a split-mode organisation never sees "VAT posts
   to rent income".
9. The draft edit route (`apps/admin/app/api/v1/invoices/[id]/route.ts:188-192`) and the edit page must
   keep `utilityChargeId`, or show utility-generated lines read-only. Otherwise every edit makes the issue
   guard (step 5) refuse.
10. A settings screen and API for the mode: principal or accountant only, with the text "applies to
    invoices issued from now on; invoices already issued are never re-posted".

**Reports:**

11. **New read-only "Utility VAT" report** (useful in every mode, and can be built now). Per VAT period: the
    issued, non-voided invoices with linked utility charges, with gross, VAT and net, and the mode at issue
    (`pending` = VAT inside 4000 and to be declared by hand; `split` = in 2400). It reads only
    `invoices` ⋈ `utility_charges.invoice_id`.
12. Tax pack (`053`): no code change. It picks up net 4000 / 4200 automatically. Document that periods
    before the switch include VAT.
13. Trial balance: no change. New accounts appear automatically.
14. Owner statements (`156`): **no automatic change.** Taking VAT out of distributable receipts (D10) means
    apportioning each payment between net and VAT. That is a separate change in the cash-based owner
    statement and is outside this safe scope.

**Already-issued invoices (backfill): never re-posted automatically.**

15. History stays as posted. Journal lines are immutable (`035:207-218`), and any correction must be a new
    entry. The switch applies from its effective date only. Switch at the start of a VAT period, so that no
    period mixes treatments without being identifiable (the report in item 11 identifies them anyway).
16. If the accountant wants history reclassified (D12): provide a **preview** from the report in item 11,
    then a one-off, explicitly approved reclassification journal per **open** period
    (Dr 4000 / Cr 2400 for the VAT portion, or straight to settlement, as the accountant directs).
    `post_journal_entry()` refuses closed periods (`142`). This must never run as part of a migration or a
    background job.

**Tests (derived from the requirements above):**

- pgTAP, posting:
  - the default mode posts exactly the current two lines (same assertions as `manual_invoices.test.sql`);
  - split mode posts three balanced lines, with VAT equal to Σ `vat_amount` credited to 2400;
  - a mixed invoice splits VAT on the utility portion only;
  - an invoice with zero VAT posts no 2400 line;
  - a void in split mode reverses all three lines;
  - an invoice issued before the switch and voided after it reverses two lines;
  - an edited or removed utility line makes issue refuse with `utility_lines_changed`;
  - `ensure_utility_vat_accounts()` refuses a conflicting custom 2400;
  - posting into a closed period is refused.
- pgTAP, access control:
  - a direct REST update of the mode by a signed-in user is refused (guard in 186);
  - the RPC refuses non-accountants and members of other organisations;
  - one organisation's mode has no effect on another's postings;
  - every mode change writes an audit event.
- Vitest integration:
  - `invoiceCharges()` tags lines, and the append path keeps the tags;
  - the flag depends on the mode;
  - fixed-allowance charges get the new flag for organisations with a VAT number;
  - the utility VAT report totals equal Σ `vat_amount` of the issued, non-voided linked charges.
- Tenant-facing regression: the invoice total, the line amounts and the PDF total are identical in both
  modes.

### C3. Risk assessment

- **Contained on the invoice basis.** The posting change sits in a single function,
  `issue_manual_invoice()`. Payment, reversal and void work on the gross receivable or mirror the posted
  lines, so they need no change. Rent invoicing is untouched. Nothing else reads the shape of the invoice
  entry (verified: in migrations 150 to 243, `journal_lines` is read only by owner statements (`156`,
  payment and expense entries only), a deletion-blocker count (`220:1211`), an index (`240`) and
  `reverse_journal_entry()`. The tax pack (`053`) totals income and expense accounts and picks up the split
  as intended. In the app, only trial balance and the journal listing read journal lines).
- **It does sit in the posting core.** `issue_manual_invoice()` issues **every** manual invoice, not only
  utility ones. A defect in the new branch would affect all manual invoices of organisations that opt in.
  The default path is covered by the existing pgTAP tests (`manual_invoices.test.sql`,
  `invoice_payment_reversal_and_void.test.sql` and others) and must stay byte-identical.
- **Line tagging is the wider part.** It touches `create/update_manual_invoice()`, `invoiceCharges()` and
  the edit route and page. The changes are additive (nullable columns, optional JSON keys), but they cross
  the invoice-editing flow.
- **Size:** one additive migration, about 5 application files (`billing.ts`, `BillingSection.tsx`, the
  invoice edit route and page, a settings route and screen), one new report, about 2 test files.
  Development time is not estimated here.
- **Payments basis changes the picture.** If any vendor is on the payments basis (D5), output VAT may only
  be recognised when payment is received. That needs a VAT control account (VAT not yet due) and a
  transfer inside `record_invoice_payment()` and `reverse_invoice_payment()`, apportioned per payment. That
  is no longer contained.
- **Granularity risk.** An organisation-level switch is wrong if one organisation invoices for entities
  with different VAT status (D1).

### C4. Recommendation

**Build now, because none of it changes a posting:**

1. The read-only **Utility VAT report** (C2 item 11). It gives the accountant the exact figures for the
   manual VAT201 today.
2. **Flag coverage:** flag fixed-allowance charges for organisations with a VAT number (C2 item 8, flag
   part only).
3. **Line tagging** (C2 items 4, 7, 9). It is additive and makes any later split exact.

**Build after the accountant's decision:** the `split_output_vat` posting branch (C2 items 1-3, 5, 8
labels, 10) with the decided accounts. The decisions on D3 (VAT account), D4 (4000, 4200 or expense
offset), D5 (invoice or payments basis) and D1/D2 (which entities and which leases) determine **what** the
branch posts. A mode built before them would either guess, or have to be parameterised for every answer,
and it would sit unused in the posting core until then. Once decided, the branch is small and contained
on the invoice basis.

**If the owner wants the switch now anyway:** it is acceptable on these conditions:

- `pending` is the default, and the switch is opt-in per organisation through the audited RPC only;
- account codes are created only when an organisation opts in;
- the issue guard refuses on any mismatch;
- the full pgTAP set in C2 passes;
- no organisation is switched until the accountant signs off D1-D5 and D12.

### C5. What this review could not determine

- Whether any production charges carry VAT without the flag (created before 2026-10-11 or as fixed
  allowances), and how much utility VAT is already inside 4000. Unknown: settling it needs a read-only
  production query. None was run.
- Which of the client's entities are VAT vendors, and whether the organisation or the owners are the
  lessors. Unknown: the client and the accountant must answer (D1).
- The database timezone used for `current_date` at issue (A8 item 9). Likely UTC. Settled by
  `show timezone` on the project.
- All VAT-law points in Part B. They must be confirmed by the accountant.
