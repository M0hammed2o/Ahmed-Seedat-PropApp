# Property groups, occupancy without a lease, and rental-schedule imports

Migrations 233–237, branch `feature/property-groups-onboarding` (cut from local `feature/whatsapp-ai-assistant` at `d57b68b`). Local only: not pushed, not deployed. Written 2026-12-05.

## 1. Why

Landlords onboarding an existing portfolio hit three walls:

1. **A tenant could only be linked to a unit through a lease.** A lease needs a commencement date (NOT NULL), and an _active_ lease immediately generates rent schedules and starts automatic WhatsApp reminders. Recording "this tenant is already in unit G1 at R X a month, paperwork to follow" meant inventing a date and switching billing on. The unit edit form only offered _vacant_ or _maintenance_.
2. **No way to bring in an existing rental schedule.** Spreadsheets arrive with headings per company/trust and property, subtotals, a summary block, blank rows, hidden rows and broken formulas.
3. **No group view.** One organisation already works as a "property group", and `owners` (individual/company/trust) + `property_owners` percentages already model ownership entities, but nothing summarised the group by entity.

## 2. Model (reuses existing architecture)

| Concept                                       | Where it lives                                                                          |
| --------------------------------------------- | --------------------------------------------------------------------------------------- |
| Property group                                | `organizations` (unchanged)                                                             |
| Ownership entity (company, trust, individual) | `owners.owner_type` (unchanged)                                                         |
| Ownership and shares                          | `property_owners.ownership_pct` (unchanged; never grants access, never forced to 100 %) |
| Property, unit                                | `properties`, `units` (unchanged)                                                       |
| **Occupancy without a lease**                 | **`unit_occupancies` + `unit_occupancy_units` (233)**                                   |
| Lease                                         | `leases` (unchanged); activation supersedes an occupancy                                |
| Access                                        | `organization_members` roles + `property_access_mode` + `property_access` (unchanged)   |
| **Imported schedules**                        | **`rental_schedule_imports` + `rental_schedule_import_rows` (234)**                     |

## 3. Occupancy (migration 233)

- One occupancy = one tenant, one or more units **of the same property**, **one** agreed rent (excl. VAT). Combined rents and floor areas are never split.
- `rent_vat_percent`: `null` = not specified, `0` = explicitly none, `15` = standard. Never inferred.
- `occupied_since` is optional and never defaulted. `declared_deposit_held` and `declared_balance(+_as_of)` are notes of what the landlord says, not ledger or trust postings.
- `lease_paperwork`: `pending` / `on_file` / `not_applicable` — documentation is separate from occupancy.
- Status: `pending_verification` (staged, e.g. from an import: does **not** mark the unit occupied), `occupied` (confirmed by an authorised user), `ended`, `superseded_by_lease`.
- `units.status` stays the single source every reader uses (dashboard, reports, Android, assistant, property cards). `refresh_unit_occupancy_status()` derives _occupied_ from an active lease **or** a confirmed occupancy and returns to _vacant_ only when neither exists; _maintenance_ and _archived_ are never overwritten. The 079 lease trigger now supersedes the occupancy of a unit whose lease activates.
- Guards: one current claimant per unit (unique index), no occupancy on an archived unit or a unit with an active lease, no archiving an occupied unit, units of one occupancy share a property.
- Writes only through `record_unit_occupancy`, `update_unit_occupancy` (whitelisted fields), `confirm_unit_occupancy`, `end_unit_occupancy` (agent+ with operations access to the property, org commercially active). Table write privileges are revoked from `anon`/`authenticated`. Reads: org member **and** property access (agreed rent is financial).
- **Never** creates a lease, rent schedule, invoice, payment, journal entry, trust posting or message. Billing starts only from a lease with a real commencement date, recorded through the existing lease flow ("Record the lease" on the unit page pre-fills the tenant).
- UI: tenant form option _Already in occupation — record it now_ (rent, VAT, extra units, optional date and deposit, paperwork status); unit page occupancy panel (confirm, mark paperwork received, record the lease, end); a unit that is occupied cannot be flipped to _maintenance_ (log a maintenance ticket instead).
- API: `POST /api/v1/occupancies`, `PATCH /api/v1/occupancies/:id`, `POST /api/v1/occupancies/:id/confirm`, `POST /api/v1/occupancies/:id/end`.

## 4. Rental-schedule import (migration 234)

Pipeline: **upload → parse + reconcile (dry run, staged) → plan → commit (one transaction) → optional revert.**

- **Parser** (`apps/admin/lib/rentalScheduleImport`): XLSX read with pizzip + `@xmldom/xmldom` (already shipped; now a direct dependency at the lockfile's version), shared formulas expanded, hidden rows/columns read, 5 MB upload cap, per-part declared-size check, 5 000-row cap. Structure is detected, not hard-coded: header synonyms; entity headings (text in the reference column); property headings (section code + name, or a text row followed by records); address rows; notes after a subtotal; `SUBTOTAL`/`TOTAL`; a `Summary` block whose lines are matched to entities or stand-alone buildings. Unit codes are parsed from descriptions (`G2 + 3` → G2, G3; areas kept whole).
- **Reconciliation:** every derived figure is recalculated with BigInt micro-units (6 dp, half away from zero only when rounding to cents) and compared with the displayed value **and** its formula. 26 issue classes, e.g. missing formula results, formulas referencing the wrong column, subtotal/group/summary gaps and mismatches, vacant units carrying rent, unspecified or contradictory VAT, credits, opening credits used, receipts equal to deposits, sections without receipts or without a property, duplicate/missing reference numbers, hidden-row content, rounding residuals, ambiguous premises labels.
- **Staging** stores every record with provenance (`sheet!Rn`, the sheet's reference as a label only), displayed and recalculated amounts, formulas and issue codes. Idempotent on (organisation, file SHA-256, sheet). The file itself is not stored.
- **Commit plan** per section: _create_ a property (name, address, town and type supplied by the user — never invented; created through `create_property`, so plan limits apply), _link_ to an existing property, or _skip_ (default for sections without a property heading). Ambiguous labels are imported only if ticked.
- **Commit** (single transaction): units by the sheet's codes or a clearly-labelled staging unit `Unassigned (schedule row N)`; tenants matched by normalised name or created; one occupancy per record **awaiting verification** with rent/VAT/deposit from the schedule, marked unverified; vacant entries create the unit only. Existing occupancy by the same tenant = match; by someone else or an active lease = conflict, left unchanged. Nothing financial or outbound is created; historical balances are not copied onto occupancies.
- **Revert:** removes unconfirmed occupancies, unused units and tenants the commit created; archives properties left empty; keeps anything confirmed or used since.
- Access: principal, or a manager with access to **all** properties (`caller_can_import_portfolio`). Routes under `/api/v1/organizations/:orgId/rental-schedule-imports`; page `/imports/rental-schedule` (link on the Properties page).

## 5. Group overview and assistant

- `/portfolio` ("Group overview"): KPIs, properties table and drill-down (property → unit → tenant), filter by ownership entity. Group totals count each property once; an entity view shows full value and the ownership-attributed share; properties with no owner or with shares below 100 % are flagged. Current operational figures only (active leases + confirmed occupancies); imported schedule totals appear in a separate panel labelled historical and unverified.
- Manager copilot intents: `vacant_units`, `lease_paperwork_pending`, `occupancy_to_verify`, `ownership_structure`, `my_access`, `historical_schedule`. All reads use the caller's session client, so answers cover only properties the caller may see; imported schedule figures are visible only to import-capable users and are always phrased as historical and unverified.
- **235:** approving a copilot action now requires operations access to every property it touches (closes a pre-existing cross-property approval gap for overdue-reminder batches and tenant broadcasts).

## 5a. Independent adversarial review and migration 236

An independent verifier (separate agent, adversarial pgTAP against p0) confirmed grants, RPC checks, lease behaviour, the 235 scope check and the no-financial-side-effects guarantee, and found defects now fixed in **236**:

- **F1 (High)** revert cascade-deleted records created after the import (inspections, consent events, invitations; by catalogue also applications, meters, utility charges). Revert now deletes a unit or tenant only when no other row references it, checked against every foreign key in the catalogue (`row_is_referenced`), with the row locked first.
- **F2 (Medium)** `audit_events` (readable by any org viewer) held full occupancy rows and import summaries. These tables now write redacted audit rows (status/ids plus the names of changed fields), and a restrictive policy limits those rows to callers who may read the tables.
- **F3 (Medium)** a tenant recorded only by occupancy was visible and editable from any property: `has_tenant_property_access` now counts occupancy links like lease links.
- **F4** `record_unit_occupancy` requires the tenant to be visible to the caller. **F7** the occupancy guard and the lease trigger lock the unit row, closing a record-vs-activate race; revert locks before deleting.
- **235 follow-up** an approval request whose schedules were deleted can be decided again; a malformed payload no longer raises.
- **F6** negative rents/deposits are reported in the preview (`negative_amount`) and a database CHECK rejection returns a clear 422; the API rejects more than two decimals.
- Accepted by design: recording an occupancy on a _maintenance_ unit makes it occupied (as an activated lease does; the function comment was corrected); a lease inserted **directly** on an archived unit leaves it archived (079 made it occupied; `activate_lease` refuses archived units, so only service-role writes differ).

**Second review (of 236) → migration 237.** The six 236 fixes held (including a two-session lock probe and an exact comparison of the rollback bodies). Two defects introduced by 236 were found and fixed: **N1 (Medium)** an _unverified_ occupancy created by an import that name-matched an existing tenant (leased at another property) granted that property's staff access to the tenant — a pending occupancy now counts only for a tenant with no lease and no verified occupancy, and confirming an occupancy requires being able to see the tenant; **N2 (Low)** schedule ids were compared as text (a non-canonical spelling failed open) — now compared as uuid, unparseable ids fail closed, and an out-of-scope request stays rejectable by a principal or all-properties manager. Also: audit rows carry `property_id` again (N3), revert keeps units/tenants another import still points at (N4), occupancy audit rows drop `source_reference` (N6).

## 5b. Billing without a signed lease (migration 238, TD-99)

- A **verified** occupancy can become a **rental agreement without a signed lease**: a `leases` row with `agreement_basis = 'unsigned_agreement'`, created by `create_rental_agreement_from_occupancy` (unit page → _Set up billing (no signed lease)_). It needs operations **and** finance rights on the property, a billing start date the user confirms (never defaulted, never before the recorded move-in), and records who authorised billing and when.
- Electricity, water and other recoverable charges are then invoiced through the ordinary invoice screens and the Smart Utility flow, exactly as for a lease; payments, voids and statements are unchanged.
- **Recurring rent invoicing is separate** (`recurring_rent_invoicing`): off when the agreement is created; switched on from the lease page from the current month at the earliest, with VAT known; resuming never back-fills paused months (241).
- A multi-unit occupancy becomes one agreement row per unit; the rent sits on the primary unit (the first one chosen), the others carry rent 0.
- **Signed lease later:** _Record signed lease received_ (a lease document of the agreement or a note) marks the paperwork on file for every unit row; the agreement keeps its history.
- Agreement and billing-authorisation fields cannot be written through the table API; an agreement cannot be set back to draft, moved to another unit or deleted (241).

## 5c. Accounting cutover — opening balances (migration 239, TD-100)

- _Accounting → Opening balances_: a draft batch at an agreed cutover date with lines for amounts owed, tenant credits, deposits held, unallocated receipts and historical receipts (evidence only).
- Posting: amounts owed → issued `opening_balance` invoices (Dr 1100 / Cr 3900); credits → Dr 3900 / Cr 2200 and applied later as credit applications (Dr 2200 / Cr 1100, never cash); deposits → Dr 1010 / Cr 2100 plus the lease's trust-ledger opening entry (not a receipt); unallocated → Dr 3900 / Cr 2300. Historical receipts are never posted.
- **Never both:** a tenant who already has invoices or rent schedules in Proplyst on or before the cutover date — including invoices addressed to a co-tenant of the same lease (241) — cannot receive an opening balance; the same balance cannot be carried by two live batches.
- Preview: totals, proposed ledger impact (always balanced), blocking findings, exclusions, approval status. Approval by someone who neither prepared nor edited the lines, unless the principal (241); posting re-checks everything under a per-organisation lock and refuses if the lines changed.
- Corrections only by reversal: opening invoices are voided and journals reversed; reversal is refused while payments, applied credits or deposit movements depend on the batch. Opening invoices and credit applications cannot be voided/reversed by the generic paths.
- Import prefill adds lines from a committed rental-schedule import, **all excluded** until a person includes them.

## 5d. Ownership scope on the dashboard and reports (TD-101) and maintenance on occupied units (TD-102)

- One scope rule (`lib/portfolioScope.ts`) for the dashboard and Reports: whole portfolio, an ownership entity, companies, trusts, individuals or shared properties, intersected with the property filter. Shared properties count once, in full; attributed shares stay on the Group overview.
- Occupancy figures exclude archived units and follow the filter. Occupied units keep status `occupied`; open maintenance tickets are shown beside the status and counted on the dashboard.

## 5e. Upload hardening (TD-103) and the third and fourth reviews (migration 241)

- Workbooks are inflated by a bounded central-directory reader (zlib `maxOutputLength`), refuse ZIP64/encryption/duplicates/DTDs/macros, count external links without following them, cap cells (60,000/sheet), XML elements (350,000/part, counted before parsing), expanded formula text (2 M characters/sheet), text and numbers, and bound every regex input. Staging is rate-limited per user.
- The third independent review (FAIL) found 3 High and several Medium issues on this branch plus pre-existing defects that defeated the new rules; all were fixed in **241** with red-at-240 / green-at-241 regressions (`supabase/tests/security_review_three_241.test.sql`). Rounds 4–9 failed on follow-ups (242, 243 and successive XML-parser cost vectors) and were fixed the same way; round 10 PASSED at `2962c98` with only the design-bounded upload cost left (TD-107). See WORKLOG 2026-12-06.

## 5f. Upload isolation (TD-107, TD-109) and the consolidated financial overview (TD-101), 2026-12-07

- **Uploads** pass two bounded stages (`lib/rentalScheduleImport/workbookIsolation.ts`):
  1. The request body is received inside the handler: at most 4 at once per server process, 1 per
     user, within 30 s; otherwise the upload gets 503 `import_busy`, 408 `upload_timeout` or 413. On
     the deployed app this is defence in depth: `proxy.ts` matches every route, so Next has already
     buffered the whole body before the handler runs, and a stalled upload never reaches it (TD-114).
  2. The workbook is read, parsed and reconciled in a worker thread (`workbookWorker.ts`): one at a
     time with a two-place queue, V8 heap 128 MB old / 16 MB young, 15 s wall clock with termination,
     and no environment variables.
     The route stages the result only after the worker returns a complete outcome. A worker failure is
     logged by class only.
- **XML** is read by `liteXml.ts`, a strict single-pass parser that keeps names, attributes and text.
  It tracks depth exactly, which resolves TD-109. It caps depth (64), namespace declarations (200), attributes per
  element (512) and namespace URIs (1,024 characters), and every part must be valid UTF-8. On well-formed workbook XML
  it extracts exactly what xmldom did: a 200,000-document differential fuzz found no tree difference. It is stricter
  than xmldom on malformed input (for example empty prefix bindings and invalid XML declarations), and it deliberately
  accepts a byte-order mark and U+FFFD in names, as XML 1.0 allows. All earlier byte, node and formula budgets remain.
- **Measured** in fresh processes:
  - A 2 KB workbook at the node budget: 382 MB → 96 MB peak RSS.
  - A 2,000-row formula sheet: 287 MB → 123 MB, twice as fast.
  - The real client workbook: unchanged, byte-identical reconciliation.
  - On the production build: six concurrent at-budget uploads gave 3 processed and 3 refused; the
    server peaked at 208 MB; health probes answered throughout.
- **Financial overview:** the dashboard and reports show the monthly overview for every ownership
  scope. The per-property RPC results are summed in cents for exactly the properties in scope (each
  once, at 100%), and ratios are recomputed. For a selected owner, a separate block shows each
  property's figures multiplied by the owner's share. Unknown shares and failed calls show as
  unavailable, never R0.

## 6. Known limits (see TECHNICAL_DEBT_REGISTER TD-61, TD-99 … TD-105)

- The ledger still posts VAT inside gross amounts (TD-61, an owner decision) for rent as for utilities.
- The recent-activity feed on the dashboard is organisation-wide.
- Reading a maximal legitimate workbook blocks the Node event loop for a few seconds (bounded by the limits and the rate limit).
- Import name matching never links across properties; a same-name tenant elsewhere becomes a separate tenant flagged _possible duplicate_ for manual merging (no merge tool yet).

## 7. Deployment notes

- Order and per-migration compatibility for 233–241: `docs/PRODUCTION_DEPLOYMENT_READINESS_186_232.md` (addendum). Rollback scripts `supabase/rollback/20260101000233_down.sql` … `241_down.sql`; 238 and 239 refuse to roll back once agreements or posted cutovers exist.
- No backfill: existing units keep their status; existing leases behave exactly as before.
- Utilities for an organisation is still switched on by one audited SQL statement (`organizations.utilities_enabled`, migration 182).
