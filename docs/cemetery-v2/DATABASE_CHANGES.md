# Cemetery V2: proposed database changes

Audit date: 2026-11-01. **Status: proposal only.** No migration has been written or applied.

- Names and numbering are provisional. Production head is `20260101000185`, so the first V2 migration would be 186.
- Every table and column below is **new** unless it says otherwise.
- The existing module is migration 184 (summary in [EXISTING_SYSTEM_AUDIT.md](EXISTING_SYSTEM_AUDIT.md) §2).

## 0. Rules every V2 migration must follow

These rules are already proven in migration 184 and must be kept.

1. **Additive and off by default.**
   - New tables and nullable columns only.
   - Nothing changes behaviour for an organisation unless `organizations.cemetery_enabled` is true, plus any new
     per-feature switch.
   - No existing rental, accounting or messaging table is altered in Phase 1.
2. **Structural tenant isolation.**
   - Every row carries `org_id`.
   - Children reference parents through composite `(id, org_id)` foreign keys, as all 184 tables do.
3. **RLS is the enforcement.**
   - Policies use a set-based SECURITY DEFINER helper (today `cemetery_org_ids(min_role)`; extended in §1.2).
   - There are no anon table grants. Public access goes only through token-checked functions or server routes that
     return explicitly whitelisted columns.
4. **Explicit privileges.**
   - `revoke all … from authenticated, anon` first, then grant the minimum.
   - Schema default privileges grant ALL to `authenticated`: a 184 lesson, recorded in
     `docs/CEMETERY_MANAGEMENT.md`.
5. **Append-only financial and history rows.** Corrections are new rows (reversals, credits, superseding versions),
   never UPDATE or DELETE. Immutability triggers apply to every writer, including the service role.
6. **Database-enforced invariants.** Double booking, double sale, overpayment, duplicate charges and conflicting
   holds are enforced by constraints, exclusion constraints or row-locked triggers, not only by the app.
7. **Dates and times.**
   - "Today" is `cemetery_today()` (Africa/Johannesburg), never `current_date`. The CI failure on 2026-10-27 was
     caused by mixing the two.
   - Times of day are `timestamptz`, and the UI shows SAST.
8. **Audit without personal information.** Use `cemetery_audit_trigger(<whitelisted columns>)`, because
   `audit_events` is readable by every org member.
9. **Per-organisation document numbers.** The `GS-`/`GR-`/`INV-` sequences are global, and caused the production
   defect fixed by migration 185. New document types use a per-org counter table (§1.4).
10. **Rollback.**
    - Every migration ships a `supabase/rollback/*_down.sql` that refuses while customer data exists, as
      `20260101000184_cemetery_down.sql` does.
    - Each migration is rehearsed on a production-data copy before it is applied.
    - **Shared enums** (`organization_member_role`, `notification_category`, `usage_type`) **are not altered** in V2.
      `ALTER TYPE … ADD VALUE` cannot be undone and changes behaviour for every org.

---

## 1. Foundation (before any feature)

### 1.1 Organisation flag guard: a security fix, independent of cemetery V2

**Finding:** verified on 2026-11-01, as follows.

- **Production catalog:** `authenticated` has UPDATE on `organizations`, including `cemetery_enabled`,
  `utilities_enabled`, `status`, `trial_ends_at` and `overdue_since`. The policy `organizations_update_manager_plus`
  allows any manager, and there is no guard trigger.
- **Local rehearsal:** on a production-data copy, a manager session set `cemetery_enabled = true` and
  `trial_ends_at = 2036-11-01` on its own org; the transaction was rolled back. See
  [EXISTING_SYSTEM_AUDIT.md](EXISTING_SYSTEM_AUDIT.md) §1.

**Proposal:** add a `BEFORE UPDATE` trigger on `organizations`.

- It refuses changes to module switches and billing-state columns unless the session is the service role or a
  platform admin acting through the admin API.
- The protected columns are `utilities_enabled`, `cemetery_enabled`, any future `*_enabled`, `status`,
  `trial_ends_at`, `overdue_since` and `trial_reminder_sent_at`.
- Also add an admin API and Super Admin UI to toggle modules. Today it can only be done in SQL.
- **Rollback:** drop the trigger.
- **Must test:** the daily subscription job and any app route that legitimately changes these columns use a path the
  trigger allows.

### 1.2 Cemetery capabilities (instead of new global roles)

`organization_member_role` has 5 values, and `has_org_role` is referenced about 563 times across 109 migration files.
Adding "burial coordinator" or "customer service" to that enum would put every policy at risk. Instead, add a
cemetery-only capability layer.

- **`cemetery_member_capabilities`**
  - Columns: `org_id`, `user_id`, `capability`, `granted_by`, `granted_at`, `revoked_at`.
  - `capability` values: `cemetery_sales`, `burial_coordination`, `customer_service`, `cemetery_finance`,
    `cemetery_approvals`, `document_verification`.
  - Unique on (org_id, user_id, capability) where not revoked.
  - The user must be an active member of the org (validated by trigger).
- **Defaults:** principal and manager keep everything they have today. Accountant keeps finance and read access.
  Capabilities **add** narrow powers to agents and viewers. For example, an agent with `burial_coordination` can
  manage bookings but sees no prices.
- **`cemetery_has_capability(org_id, capability)`:** a set-based SECURITY DEFINER helper, used beside
  `cemetery_org_ids()`.
- **Four-eyes approval:** sensitive actions (refund, transfer, surrender, release for resale, write-off, urgent-burial
  override) record `requested_by` and `approved_by`. A CHECK enforces `approved_by <> requested_by`.

### 1.3 Contacts and consent

Existing `cemetery_purchasers` (184) gains these nullable columns:

- `phone_e164` (normalised on save using the existing `normalizePhoneToE164`);
- `preferred_channel` (`sms` / `whatsapp` / `email` / `post`);
- `preferred_language`;
- `has_smartphone` (optional).

New tables:

- **`cemetery_person_identifiers`:** `org_id`, `person_type` (`rights_holder` / `deceased` / `informant`),
  `person_id`, `id_type` (`sa_id` / `passport` / `other`), `id_number_encrypted`, `id_number_last4`, `verified_by`,
  `verified_at`.
  - It is a separate table so that read access can be narrower (`document_verification` or manager) than the
    purchaser record.
  - Encryption uses Supabase Vault or pgcrypto with a key outside the database. Vault (`supabase_vault 0.3.1`) is
    installed in production, but `encrypted_secrets` is never written today (TD-18), so this pipeline is new work.
- **`communication_consents`:** `org_id`, `contact_type`, `contact_id`, `channel`, `purpose` (`transactional` /
  `marketing` / `feedback`), `status` (`opted_in` / `opted_out`), `source` (`paper_form` / `web` / `sms_reply` /
  `whatsapp` / `staff`), `evidence`, `captured_by`, `captured_at`.
  - It is append-only; the current state is a view of the latest row.
  - The table is generic, so rental contacts could adopt it later, but only cemetery code uses it in V2.

### 1.4 Per-organisation numbering

- **`org_document_counters`:** `org_id`, `doc_type`, `prefix`, `next_value`, primary key (org_id, doc_type).
- **`next_org_document_number(org_id, doc_type)`** increments the counter with `UPDATE … RETURNING` under a row lock.
  The number has no gaps within a committed transaction.
- **Used for:** certificates (`CRT-`), maintenance invoices (`CMI-`), statements, refunds and credit notes.
- **Existing `GS-`/`GR-` numbers stay as they are,** because demo data and receipts already use them.

### 1.5 Messaging outbox (channel-neutral; first used by cemetery)

| Table                         | Key columns                                                                                                                                                                                                                                                                                                                                                                                                                                      | Notes                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `messaging_provider_accounts` | `org_id`, `channel` (`sms` / `whatsapp`), `provider`, `credential_secret_id` (Vault), `webhook_secret_id`, `sender_label`, `status`, `mode` (test/live)                                                                                                                                                                                                                                                                                          | One per org per channel. Supports "client's own SMS account". Platform-account fallback is allowed only if the owner chooses option B in INTEGRATION_COMPARISON §1                                                                         |
| `message_templates`           | `org_id` (null = platform default), `key`, `channel`, `purpose`, `locale`, `body`, `variables`, `version`, `status` (`draft` / `approved` / `retired`), `provider_template_name` (WhatsApp), `approved_by`                                                                                                                                                                                                                                       | SMS bodies are validated for GSM-7 / UCS-2 segment counts on save                                                                                                                                                                          |
| `outbound_messages`           | `org_id`, `channel`, `to_address`, `contact_type`/`id`, `template_id` + `version`, `rendered_body` (SMS; WhatsApp parameters stored), `purpose`, `related_entity_type`/`id`, **`idempotency_key`**, `scheduled_for`, `status` (`queued` / `held_quiet_hours` / `sending` / `sent` / `delivered` / `failed` / `undeliverable` / `cancelled`), `attempts`, `next_attempt_at`, `last_error`, `provider_message_id`, `segments`, `cost_estimate_zar` | **Unique (org_id, idempotency_key)**, which fixes the race the audit found in today's select-then-insert duplicate check. Uses the claim, backoff and attempts pattern already proven in `municipal_submission_deliveries` (migration 175) |
| `message_provider_events`     | `provider`, `provider_event_id`, `org_id`, `outbound_message_id`, `event_type`, `payload_digest`, `received_at`                                                                                                                                                                                                                                                                                                                                  | Unique (provider, provider_event_id); status only moves forward                                                                                                                                                                            |
| `inbound_messages` (Phase 2+) | `org_id`, `channel`, `from_address`, `body`, `matched_contact`, `handled_by`, `handled_at`                                                                                                                                                                                                                                                                                                                                                       | Needed for STOP handling, which is mandatory, and for two-way SMS                                                                                                                                                                          |

**Quiet hours:**

- Marketing messages are held outside the CPA s12(2) notice (GN R293 of 2011) / WASPA 16.8 windows: none on Sundays or public holidays, on
  Saturdays before 09:00 or after 13:00, or on other days before 08:00 or after 20:00.
- Transactional messages honour an org-configurable window, with a default proposal of 07:00–20:00.
- **Public holidays** come from a `public_holidays` table (date, name), seeded yearly. It is shared with the burial
  calendar.

### 1.6 Cemetery documents with files

Replace the metadata-only `cemetery_site_documents` usage. The table stays for history.

- **New private storage bucket `cemetery-documents`:**
  - path `<org_id>/<entity>/<uuid>`;
  - 25 MB maximum; PDF and images.
  - Uploads go through the **existing scan → protected-storage pipeline** (`lib/protectedStorage.ts`). Raise the
    Cloudmersive limit from 3.5 MB, or keep ClamAV for larger files.
  - Read policy: a new branch using `cemetery_org_ids` / `cemetery_has_capability`.
- **`cemetery_documents`:**
  - Columns: `org_id`, `document_type` (`burial_order` / `death_certificate` / `id_document` /
    `rights_holder_id` / `agreement` / `transfer_form` / `other`), `storage_path` (CHECK `storage_path_in_org`, as in
    migration 172), `mime_type`, `size_bytes`, `sha256`, `malware_scan_id`.
  - Links: `site_id`, `rights_id`, `booking_id`, `burial_id`, `person_type` / `person_id`.
  - Verification: `verification_status` (`pending` / `verified` / `rejected`), `rejection_reason`, `verified_by`,
    `verified_at`.
  - Retention: `retention_until`, `superseded_by`.
  - Rows are never deleted. A retention job (Phase 2) removes expired **files** and keeps a tombstone row.

---

## 2. Phase 1: burial calendar

| Table                                                                      | Key columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Constraints                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cemetery_operating_rules`                                                 | `cemetery_id`, `weekday` (0–6), `opens_at`, `closes_at` (time), `slot_minutes`, `buffer_minutes`, `max_concurrent`, `effective_from`, `effective_to`                                                                                                                                                                                                                                                                                                                                             | No overlapping rules per cemetery and weekday: exclusion on daterange (btree_gist is **installed**, and migration 179 already uses `exclude using gist`). Wednesday, Friday, Saturday and Sunday are **seed data, not code** |
| `cemetery_calendar_exceptions`                                             | `cemetery_id`, `date`, `kind` (`closed` / `custom_hours`), `opens_at`, `closes_at`, `max_concurrent`, `reason`                                                                                                                                                                                                                                                                                                                                                                                   | Unique (cemetery_id, date)                                                                                                                                                                                                   |
| `cemetery_burial_bookings`                                                 | `org_id`, `cemetery_id`, `site_id`, `sale_id` (or `rights_id`), `planned_interment_number`, `deceased_full_name`, `date_of_death`, `scheduled_start`, `scheduled_end` (timestamptz), `slot` (generated tstzrange), `status`, `is_urgent`, `urgent_reason`, `override_rules` (bool), `approved_by`, `requested_by`, `funeral_director_name` / `phone` / `email`, `family_contact_name` / `phone` / `relationship`, `notes`, `burial_id` (set on completion), `cancel_reason`, `postponed_from_id` | See below                                                                                                                                                                                                                    |
| `cemetery_booking_events`                                                  | `booking_id`, `from_status`, `to_status`, `actor`, `reason`, `at`                                                                                                                                                                                                                                                                                                                                                                                                                                | Append-only (immutability trigger)                                                                                                                                                                                           |
| `cemetery_booking_requirements`                                            | `booking_id`, `requirement` (`burial_order` / `death_certificate` / `deceased_id` / `rights_holder_id` / `custom`), `status` (`outstanding` / `received` / `verified` / `waived`), `document_id`, `verified_by`, `waived_by`, `waiver_reason`                                                                                                                                                                                                                                                    | A booking cannot be confirmed while a required item is `outstanding` (trigger), unless the urgent override is approved and the waiver recorded                                                                               |
| `cemetery_resources` and `cemetery_booking_resources` (optional, Phase 1b) | Staff, equipment, tents; `quantity`                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Only if the client wants resource tracking (CLIENT_QUESTIONS B14)                                                                                                                                                            |

**Booking statuses** follow the brief: `requested → pending_approval → confirmed → in_preparation → completed`, and
`cancelled` from any state before `completed`. A postponement is modelled as the old booking `cancelled` with reason
`postponed` plus a new booking linked by `postponed_from_id`. That keeps both slots auditable.

**Constraints on `cemetery_burial_bookings`:**

- **No double booking of a grave:** `exclude using gist (site_id with =, slot with &&) where (status not in ('cancelled','completed'))`.
- **Interment slot:** one open booking per (site_id, planned_interment_number).
- **Capacity:** the per-cemetery maximum of simultaneous burials is checked in the booking RPC. It takes
  `pg_advisory_xact_lock` on (cemetery, date) and counts the overlapping open bookings against the rule or exception.
- **Operating days:** the booking RPC refuses a slot outside the rules unless `is_urgent` and an approver with
  `cemetery_approvals` are recorded. Even then, **no override of grave conflicts or capacity** is allowed without an
  explicit capacity exception for that date.
- **Future dates are allowed here.** The existing `cemetery_burials` refuses future dates, by design.

**Reuse of existing burial records:**

- `cemetery_burials` stays the **register of completed interments**.
- **`cemetery_complete_booking(booking_id)`** calls the existing `cemetery_record_burial` logic (active sale, free
  interment slot, site marked occupied, history event), then stores `burial_id` on the booking.
- The 29 demo burials and any imported historic burials need no booking row.

## 3. Phase 1: rights, transfers, surrenders and refunds

The existing `cemetery_sales` is the **financial** record, and its purchaser is immutable (trigger in 184). Rights
holders are separated from it so they can change without rewriting the sale.

| Table                      | Key columns                                                                                                                                                                                                                                                                                                       | Notes                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `cemetery_rights`          | `org_id`, `site_id`, `sale_id`, `rights_number` (per-org), `status` (`provisional` / `active` / `surrendered` / `transferred` / `cancelled` / `expired`), `granted_on`, `term_end` (nullable; only if the contract says so), `conditions_version`                                                                 | **Backfill in the same migration:** one row per existing `cemetery_sales`. Active sale → `active`; cancelled → `cancelled` |
| `cemetery_rights_holders`  | `rights_id`, `purchaser_id`, `holder_role` (`primary` / `joint` / `nominee`), `valid_from`, `valid_to`                                                                                                                                                                                                            | History is never deleted. Exactly one current primary holder, enforced by a partial unique index                           |
| `cemetery_rights_requests` | `org_id`, `rights_id`, `kind` (`transfer` / `surrender` / `cancellation` / `release_for_resale` / `renewal`), `requested_by`, `requested_on`, `to_purchaser_id` (transfer), `fee`, `refund_amount`, `status` (`pending` / `approved` / `rejected` / `completed`), `approved_by`, `decision_notes`, `effective_on` | Four-eyes CHECK. Only `cemetery_approvals` holders may approve                                                             |
| `cemetery_refunds`         | `org_id`, `sale_id`, `request_id`, `refund_number` (per-org), `amount`, `method`, `paid_on`, `reference`, `approved_by`                                                                                                                                                                                           | Append-only. Total refunds ≤ amount paid (row-locked trigger). `cemetery_sale_balances` gains `amount_refunded`            |

**Rules enforced in the database:**

- **Never resell an occupied grave.** `release_for_resale` and new sales are refused when the site's
  `burial_status = 'occupied'`, or when any `cemetery_burials` row exists. This extends 184's existing check.
- **No automatic expiry.** `term_end` is informational. A scheduled job may _flag_ rights at or past `term_end` for
  review, but only an approved `release_for_resale` request changes status.
- **Resale keeps history.** Releasing creates a `released_for_resale` event, and the old sale and rights stay in place.
  A new sale creates new rights, so the site's events show the full chain.
- **New `cemetery_site_events.event_type` values:** `rights_transferred`, `rights_surrendered`,
  `released_for_resale`, `refund_issued`, `hold_placed`, `hold_released`, `booking_confirmed`. This drops and re-adds
  the CHECK constraint, which is backward compatible.
- **Family plots and multiple interments:**
  - `cemetery_sites.max_interments` already exists.
  - Add a nullable `family_plot_id` (and a `cemetery_family_plots` table: name, rights_id, site list). Each grave
    keeps its own interment count; the family plot groups the rights.

## 4. Phase 1: certificates

| Table                            | Key columns                                                                                                                                                                                                                                                                                                                                                                             | Notes                                                                                                                                                 |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cemetery_certificate_templates` | `org_id`, `certificate_type` (`reservation` / `provisional_rights` / `final_rights` / `burial`), `version`, `title`, `body_blocks` (jsonb: headings, clauses, which fields to print), `legal_review_status` (`draft` / `approved`), `approved_by`, `approved_at`, `effective_from`                                                                                                      | **Issuance in live mode requires `legal_review_status = 'approved'`.** Demo orgs may issue drafts watermarked "SPECIMEN — NOT VALID"                  |
| `cemetery_certificates`          | `org_id`, `certificate_type`, `certificate_number` (per-org, `CRT-`), `version`, `supersedes_id`, `rights_id`, `burial_id`, `template_id` + `template_version`, `data_snapshot` (jsonb, frozen at issue), `storage_path` (PDF in `cemetery-documents`), `sha256`, `issued_by`, `issued_at`, `status` (`issued` / `superseded` / `revoked`), `revoked_reason`, `verification_token_hash` | Append-only, except the status moves to superseded or revoked (trigger). A new version supersedes the old one, which stays verifiable as "superseded" |

**Public verification:**

- The SECURITY DEFINER function `verify_cemetery_certificate(token)` returns only these fields: cemetery name,
  certificate type, number, grave reference, issue date and status.
- It returns **no** ID numbers, prices or addresses, and the holder name is masked ("K. M\*\*\*\*\*").
- It is called from a rate-limited public route.

## 5. Phase 1: maintenance-fee billing (separate cemetery ledger)

The billing audit concluded that the rent engine **cannot** be reused safely. `invoices.lease_id` and `tenant_id` are
NOT NULL, postings hard-code account 4000 Rent Income, and reports read all invoices without filtering. See
EXISTING_SYSTEM_AUDIT §4.

| Table                                            | Key columns                                                                                                                                                                                                                                                           | Constraints and notes                                                                                                                                  |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cemetery_fee_plans`                             | `org_id`, `name`, `scope` (cemetery / section / site_type), `cemetery_id`, `section_id`, `site_type`, `amount`, `frequency` (`monthly` / `annual`), `escalation` (`none` / `pct` / `fixed`), `escalation_value`, `escalation_month`, `effective_from`, `effective_to` | No overlapping effective ranges per scope (exclusion constraint)                                                                                       |
| `cemetery_billing_accounts`                      | `org_id`, `purchaser_id`, `account_number` (per-org), `status` (`active` / `suspended` / `closed`), `billing_day`, `start_date`, `collection_method` (`manual` / `debit_order` / `card`), `mandate_id`                                                                | One active account per holder (partial unique)                                                                                                         |
| `cemetery_billing_items`                         | `account_id`, `rights_id` or `site_id`, `fee_plan_id`, `starts_on`, `ends_on`, `suspended_from`, `suspended_to`                                                                                                                                                       | What is billed and from when (purchase, first burial or a fixed date: CLIENT_QUESTIONS E31)                                                            |
| `cemetery_billing_runs`                          | `org_id`, `period` (first day of month), `status`, `started_at`, `finished_at`, `charges_created`                                                                                                                                                                     | **Unique (org_id, period)**, so a rerun is a no-op                                                                                                     |
| `cemetery_charges`                               | `org_id`, `account_id`, `billing_item_id`, `period`, `charge_type` (`maintenance` / `admin_fee` / `transfer_fee` / `adjustment`), `amount`, `promotion_id`, `run_id`                                                                                                  | **Unique (billing_item_id, period, charge_type)**, inserted with `ON CONFLICT DO NOTHING`. That is the duplicate-invoice protection the brief asks for |
| `cemetery_invoices` and `cemetery_invoice_lines` | per-org `CMI-` number, `account_id`, `period`, `issued_on`, `due_on`, `total`, `status` (`issued` / `void`)                                                                                                                                                           | Void creates a reversing credit row. This deliberately avoids the existing `void_invoice` defect, where void does not reverse the ledger               |
| `cemetery_account_payments`                      | per-org receipt number, `account_id`, `amount`, `paid_on`, `method`, `provider_event_id`, `reference`                                                                                                                                                                 | Append-only. Row lock on the account; no overpayment unless explicitly posted as `credit_on_account`                                                   |
| `cemetery_allocations`                           | `payment_id` or `credit_id` → `invoice_id`                                                                                                                                                                                                                            | Supports partial payments and oldest-first allocation                                                                                                  |
| `cemetery_credits`                               | `org_id`, `account_id`, `kind` (`waiver` / `discount` / `exemption` / `credit_note` / `write_off`), `amount`, `reason`, `requested_by`, `approved_by`, `invoice_id`                                                                                                   | Four-eyes for waivers and write-offs                                                                                                                   |
| `cemetery_account_ageing` (view)                 | Balance by 0–30 / 31–60 / 61–90 / 90+ days                                                                                                                                                                                                                            | Read by the arrears report and the reminder job                                                                                                        |

**General ledger:** this is a recommendation, and is still TD-74.

- **Phase 1:** no posting. Cemetery money stays in its own ledger, as grave sales already do.
- **Phase 2, optional:** post to **dedicated accounts** (4300 Cemetery maintenance income, 4310 Grave sales income,
  1150 Cemetery receivables), with new journal source types and `property_id` null, so owner statements and rental
  reports are unaffected.
- **Prerequisite:** `post_journal_entry` requires `auth.uid()`, so a webhook or cron path needs a system-posting
  variant.

## 6. Phase 2: collections, payment links, maps and customer access

**Collections and payment links:**

| Table                       | Key columns                                                                                                                                                                                               | Notes                                                                                                                                                                                                                           |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment_provider_accounts` | `org_id`, `provider`, `credential_secret_id`, `webhook_secret_id`, `merchant_reference`, `mode`, `status`                                                                                                 | The client's own merchant account; secrets in Vault; never returned to the browser                                                                                                                                              |
| `payment_mandates`          | `org_id`, `account_id`, `provider`, `provider_mandate_ref`, `kind` (`debicheck` / `eft_debit` / `card_token`), `status`, `max_amount`, `collection_day`, `authenticated_at`, `bank_name`, `account_last4` | **No full bank-account or card numbers stored**                                                                                                                                                                                 |
| `payment_collection_items`  | `mandate_id`, `invoice_id`, `period`, `amount`, `status` (`submitted` / `paid` / `unpaid` / `disputed` / `reversed`), `provider_ref`                                                                      | Unique (mandate_id, period)                                                                                                                                                                                                     |
| `payment_links`             | `org_id`, `purpose` (`sale_deposit` / `sale_balance` / `invoice`), `entity_id`, `amount`, `provider_ref`, `status`, `expires_at`                                                                          | —                                                                                                                                                                                                                               |
| `payment_provider_events`   | `org_id`, `provider`, `provider_event_id`, `type`, `payload_digest`, `processed_at`                                                                                                                       | Unique (org_id, provider, provider_event_id). The event is processed **in the same transaction** as its effects. This avoids the existing billing-webhook defect, where the event is recorded before processing and can be lost |

**Maps:**

- `cemetery_sites` gains nullable columns: `latitude` / `longitude` (`numeric(9,6)`, as on `properties`),
  `location_accuracy_m`, `location_source` (`rtk_survey` / `drone_orthomosaic` / `phone_gps` / `manual`),
  `location_verified_by`, `location_verified_at`, `boundary` (GeoJSON jsonb).
- `cemeteries` gains `entrance_lat` / `entrance_lng`, `public_locator_enabled` (default false) and
  `map_layer_url`.
- **`cemetery_map_layers`:** `org_id`, `cemetery_id`, `kind` (`orthomosaic` / `plan`), `tile_url_template`,
  `bounds`, `captured_on`, `version`, `active`.
- **PostGIS** is not installed and is **not required** for V2. A point and polygon per grave, and searches by
  reference or name, work without it. Revisit only for spatial queries such as "nearest available grave".

**Public grave locator:**

- `cemetery_burials` gains `public_listing` (default **false**), `public_listing_consent_by` and
  `public_listing_consent_at`.
- Only burials listed with consent appear in public search, and the cemetery's `public_locator_enabled` must also be
  on.

**Customer access links (no account):**

- **`cemetery_access_links`:** `org_id`, `scope` (`certificate` / `statement` / `grave_location` / `media` /
  `feedback` / `payment`), `entity_id`, `token_hash` (SHA-256 of 32 random bytes), `expires_at`, `max_uses`, `uses`,
  `revoked_at`, `created_for_contact`.
- This copies the proven `create_application_access_token` pattern (migration 132). Rate-limited routes are **mandatory**:
  the existing `apply/*` routes have none.

## 7. Phase 3: online and WhatsApp sales (one inventory)

| Table                        | Key columns                                                                                                                                                                                                                              | Notes                                                                                                                                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cemetery_site_holds`        | `org_id`, `site_id`, `channel` (`web` / `whatsapp` / `admin`), `session_ref`, `expires_at`, `status` (`active` / `converted` / `expired` / `released`)                                                                                   | **One active hold per site** (partial unique index). `cemetery_sales_before_insert` is extended to refuse a sale while another session's hold is active. Expired holds are released lazily and by the job. **No new value in the site status enum**: a hold is its own row |
| `cemetery_online_orders`     | `org_id`, `hold_id`, `channel`, customer details (to purchaser on confirmation), `amount_due_now`, `payment_link_id`, `status` (`awaiting_payment` / `paid` / `awaiting_approval` / `confirmed` / `expired` / `refunded`), `approved_by` | The sale is created by the payment webhook, or on approval, through `cemetery_record_sale`, which is the same engine the office uses                                                                                                                                       |
| `org_api_keys`               | `org_id`, `name`, `key_prefix`, `key_hash`, `scopes`, `allowed_origins`, `last_used_at`, `revoked_at`                                                                                                                                    | For option C, the public API. Copies the meter-token pattern (`lib/smartUtility/tokens.ts`)                                                                                                                                                                                |
| `whatsapp_business_accounts` | `org_id`, `waba_id`, `phone_number_id`, `token_secret_id`, `display_name`, `status`                                                                                                                                                      | Per-org WhatsApp Business account. Today there is one platform-wide number                                                                                                                                                                                                 |

## 8. Phase 4: promotions, feedback, media

| Table                                                          | Key columns                                                                                                                                                                                                                                                | Notes                                                                                             |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `cemetery_promotions`                                          | `org_id`, `code` (nullable), `name`, `starts_on`, `ends_on`, `eligibility` (jsonb: new purchase / section / site type), `benefit` (`free_months` / `pct` / `fixed`), `value`, `max_redemptions`, `stackable` (default false), `approved_by`                | —                                                                                                 |
| `cemetery_promotion_redemptions`                               | `promotion_id`, `account_id`, `sale_id`, `months_remaining`, `redeemed_at`                                                                                                                                                                                 | Unique (promotion_id, account_id). A non-stackable promotion blocks a second active one (trigger) |
| `message_campaigns` and `message_campaign_recipients`          | `org_id`, `template_id`, `segment` (jsonb), `scheduled_for`, `status`, `approved_by`; recipients link to `outbound_messages`                                                                                                                               | Only marketing-consented contacts, filtered against the CPA registry, quiet hours enforced        |
| `cemetery_feedback_requests` and `cemetery_feedback_responses` | `booking_id`, `send_after` (default completion + 14 days, configurable), `access_link_id`, `status`; responses `rating` (1–5), `comment`, `escalated`, `handled_by`, `handled_at`                                                                          | Never sent if the contact opted out of `feedback`. Private by default                             |
| `cemetery_media` and `cemetery_media_shares`                   | media: `org_id`, `scope` (`site` / `booking` / `section`), `provider` (e.g. Bunny Stream), `provider_asset_id`, `status`, `consent_document_id`, `download_allowed`, `retention_until`; shares: `media_id`, `access_link_id`, `recipient_contact`, `views` | No public URLs: playback through short-lived signed provider URLs issued after a token check      |

## 9. Migration plan, backward compatibility and rollback

| Migration (provisional) | Contents                                                       | Risk to existing orgs                                                        | Rollback                                                      |
| ----------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 186                     | §1.1 organisation flag guard                                   | Medium: must not block the daily subscription job or admin flows (test both) | Drop trigger                                                  |
| 187                     | §1.2 capabilities, §1.3 consent and identifiers, §1.4 counters | None: new tables, cemetery-only                                              | Drop new objects                                              |
| 188                     | §1.5 messaging outbox, plus public holidays                    | None until an org has a provider account                                     | Drop new objects; existing email and WhatsApp paths untouched |
| 189                     | §1.6 cemetery documents and bucket                             | None: new bucket and policies                                                | Refuse while files exist; otherwise drop                      |
| 190                     | §2 burial calendar                                             | None                                                                         | Down script refuses while bookings exist                      |
| 191                     | §3 rights (with backfill) and refunds                          | Cemetery orgs only (one demo org today)                                      | Down script drops rights tables; sales untouched              |
| 192                     | §4 certificates                                                | None                                                                         | Refuse while certificates exist                               |
| 193                     | §5 maintenance billing                                         | None                                                                         | Refuse while charges exist                                    |
| 194+                    | §6–§8, one migration per feature                               | None until switched on                                                       | Per-feature down scripts                                      |

**Process for each migration:**

1. Write the pgTAP tests first: isolation, roles, invariants, immutability.
2. Rehearse apply, then rollback, then re-apply on the disposable production-data stack.
3. Run the staging CI pipeline (the `main` CI does not currently run its own gates beyond pgTAP: see the system audit).
4. Dry-run against production, apply, then run read-only verification and the fingerprint comparison.

This is the same procedure used for 184 and 185 on 2026-10-27.
