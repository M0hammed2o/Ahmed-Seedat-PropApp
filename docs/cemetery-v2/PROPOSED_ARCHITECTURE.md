# Cemetery V2: proposed architecture

Audit date: 2026-11-01. **Status: proposal for review.** Nothing is built.

Verified facts come from [EXISTING_SYSTEM_AUDIT.md](EXISTING_SYSTEM_AUDIT.md). Everything else here is a design
proposal.

## 1. Principles

1. **One product, optional module.** Cemetery V2 stays inside the existing Next.js app and Supabase project, behind
   `organizations.cemetery_enabled` plus per-feature switches. There is no separate service or database, which keeps
   one auth system, one RLS model and one deploy.
2. **One authoritative inventory and one sales engine.** Office, website and WhatsApp sales all go through the same
   database functions (`cemetery_record_sale` and the new hold and booking functions). Database constraints decide
   conflicts, never the channel.
3. **Cemetery money in its own ledger.** Maintenance fees, sale payments and refunds never touch `invoices`,
   `rent_schedules` or account 4000. Optional GL posting goes to dedicated accounts (DATABASE_CHANGES §5).
4. **The cemetery business holds its own contracts:** payment merchant account, SMS gateway account, WhatsApp
   Business account, drone operator. Proplyst integrates with credentials stored per organisation in Vault, and never
   holds customer funds.
5. **Private by default.** The deceased, rights holders, documents and footage are visible only to authorised staff.
   Anything public goes through an expiring, hashed token or an explicit per-record consent flag, and shows minimal
   fields.
6. **Configuration over code.** Operating days, slot rules, fees, escalations, certificate wording, message templates,
   notice periods and lapse policies are data. Wednesday, Friday, Saturday and Sunday are seed values.
7. **Legal gates in the data model.** Certificates cannot be issued live from an unapproved template. Marketing cannot
   be sent without consent or outside the legal time windows. Sensitive actions need a second approver.
8. **Don't disturb live tenants.** Rental messaging, invoicing, shared enums and the WhatsApp number stay untouched in
   Phase 1. Shared improvements are offered to rental later, as separate changes.

## 2. Component view

```mermaid
flowchart LR
  subgraph Staff["Staff (signed in, RLS)"]
    UI[Cemetery admin UI<br/>register, calendar, rights,<br/>billing, documents, reports]
  end
  subgraph Public["Public surface (no account)"]
    BOOK[Hosted booking page]
    VERIFY[Certificate verification]
    LOC[Grave locator]
    LINK[Family links:<br/>statement, media, feedback, pay]
  end
  subgraph App["Next.js app on Render"]
    API[/api/v1/cemetery/*/]
    PUB[/public routes<br/>token and rate limit/]
    WH[/provider webhooks<br/>per org/]
    JOBS[/cemetery jobs endpoint<br/>cron secret/]
    OUT[Messaging outbox worker]
    PDF[PDF certificate and statement renderer]
  end
  subgraph DB["Supabase Postgres (RLS)"]
    CORE[(cemetery core<br/>sites, sales, burials, events)]
    RIGHTS[(rights, requests, refunds)]
    CAL[(bookings, rules, requirements)]
    LEDGER[(billing accounts, charges,<br/>invoices, payments, credits)]
    MSG[(templates, outbound messages,<br/>consents, provider events)]
    DOCS[(documents, certificates)]
    VAULT[(Vault: per-org secrets)]
  end
  STORE[(Supabase Storage<br/>cemetery-documents, private)]
  SMS[SMS gateway<br/>client's account]
  WA[WhatsApp Cloud API<br/>per-org account, Phase 3]
  PAY[Payment and debit-order provider<br/>client's merchant account]
  VID[Video host: Bunny Stream or Mux<br/>signed playback]
  MAP[Map tiles: drone orthomosaic on R2,<br/>or Mapbox basemap]
  CRON[Render Cron]

  UI --> API --> CORE & RIGHTS & CAL & LEDGER & DOCS
  BOOK & VERIFY & LOC & LINK --> PUB --> CORE & DOCS & LEDGER
  CRON --> JOBS --> LEDGER & CAL & MSG
  OUT --> SMS & WA
  SMS & WA & PAY --> WH --> MSG & LEDGER
  API & PUB --> PDF --> STORE
  API --> STORE
  LINK --> VID
  LOC --> MAP
  API --> VAULT
```

## 3. Modules

| Module                                   | Responsibility                                                                                                           | Built on (reuse)                                                                                                                                         | New                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| **Cemetery core** (exists)               | Cemeteries, sections, sites, sales, payments, burials, site history, reports                                             | Migration 184 as is                                                                                                                                      | Coordinates, family plots, extra event types                          |
| **Rights and requests**                  | Rights instances, holder history, transfer, surrender, release for resale, refunds; four-eyes approvals                  | Sale engine, site events, audit trigger                                                                                                                  | DATABASE_CHANGES §3                                                   |
| **Burial calendar**                      | Operating rules, exceptions, bookings, requirements checklist, daily schedule, completion → burial register              | `cemetery_record_burial`; btree_gist exclusion (pattern from M179)                                                                                       | DATABASE_CHANGES §2                                                   |
| **Documents and certificates**           | Uploads (ID, death certificate, burial order), verification, certificate templates, issue, versions, public verification | Scan + protected storage pipeline (`A/lib/protectedStorage.ts`), pdfkit (`A/lib/invoicePdf.ts` pattern), token pattern (M132)                            | Bucket, tables, QR, verify route                                      |
| **Cemetery billing ledger**              | Fee plans, accounts, monthly charges, invoices, allocations, credits and waivers, ageing, statements                     | Row-lock and no-overpayment patterns (M158), daily-cron pattern                                                                                          | DATABASE_CHANGES §5                                                   |
| **Messaging platform** (channel-neutral) | Templates, consent, quiet hours, outbox with retries, delivery receipts, STOP handling, cost estimates                   | Dispatcher shape and provider interfaces (`emailDispatch.ts`, `whatsappDispatch.ts`), webhook ledger, retry/claim pattern (M175), `normalizePhoneToE164` | SMS provider, tables (§1.5)                                           |
| **Payments adapter**                     | Per-org merchant credentials, payment links, mandates and collections, webhooks, reconciliation                          | PayFast signature code as a reference only                                                                                                               | Provider adapter for Netcash or Stitch plus one payment-link provider |
| **Public surface**                       | Hosted booking, verification, locator, family links                                                                      | Token pattern, nonce-based CSP, middleware                                                                                                               | Rate limiting (mandatory), noindex, minimal-data functions            |
| **Maps**                                 | Grave points and polygons, layers, map UI, navigation deep links                                                         | `mapbox-gl` already a dependency                                                                                                                         | Leaflet or MapLibre with own tiles; capture/verify UI                 |
| **Media**                                | Video records, consent, signed playback, shares                                                                          | Token pattern                                                                                                                                            | Video-host integration                                                |
| **Engagement**                           | Promotions, campaigns, feedback                                                                                          | Outbox, consent                                                                                                                                          | Phase 4                                                               |

## 4. State machines

### 4.1 Grave site

A site has two independent statuses (as today), plus a temporary hold that is its own row, not a status value.

```mermaid
stateDiagram-v2
  [*] --> available
  available --> reserved: reserve (holder, optional until-date)
  reserved --> available: release / lapse approved
  available --> sold: grant of rights (sale)
  reserved --> sold: sale to the reserved holder
  sold --> available: sale cancelled or rights surrendered/released,<br/>ONLY if no burial on the site
  available --> unavailable: withdraw (reason)
  unavailable --> available: return to sale
  note right of sold: burial_status unused → occupied on the first burial.<br/>An occupied site can never return to available.
```

**Rules:**

- **No exit from occupied.** `burial_status = occupied` blocks every transition out of `sold` (database trigger).
- **Holds:**
  - online and WhatsApp holds are allowed only on `available` sites;
  - a sale by anyone other than the holding session is refused while the hold is active;
  - holds expire after N minutes, configurable, for example 20.

### 4.2 Burial rights (new `cemetery_rights`)

```mermaid
stateDiagram-v2
  [*] --> provisional: sale recorded, not fully paid<br/>(if client grants rights only on full payment)
  [*] --> active: sale recorded and rights granted
  provisional --> active: fully paid or approved
  provisional --> cancelled: cancellation approved (refund rules)
  active --> transferred: transfer approved, new holder<br/>(same rights row; holder history appended)
  active --> surrendered: surrender approved (refund per policy)
  active --> expired: term end reached AND release approved<br/>(never automatic)
  surrendered --> [*]
  cancelled --> [*]
  expired --> [*]
```

**Rules:**

- **A transfer keeps the same rights row.** It adds a holder-history row; the `transferred` status marks that a
  transfer happened.
- **Requests and approvals:**
  - `surrender`, `cancellation` and `release_for_resale` each need a request plus an approval by a different user with
    `cemetery_approvals`;
  - expiry only _flags_ a right for review.
- **Occupied graves:** `surrendered` and `expired` are refused while the grave is occupied. Further interments in an
  occupied grave remain possible for the current holder, within `max_interments` and interval rules.

### 4.3 Burial booking

```mermaid
stateDiagram-v2
  [*] --> requested
  requested --> pending_approval: details complete
  pending_approval --> confirmed: approver confirms<br/>(required documents verified or waived)
  confirmed --> in_preparation: preparation started (e.g. T-1 day)
  in_preparation --> completed: burial recorded → cemetery_burials row
  requested --> cancelled
  pending_approval --> cancelled
  confirmed --> cancelled: cancelled or postponed<br/>(postponed → new booking linked)
  in_preparation --> cancelled
```

**Urgent path:**

- `is_urgent = true` lets a booking fall outside operating days, with a recorded reason and approver.
- It never bypasses a grave double-booking, or capacity without an explicit capacity exception.
- Documents can be marked "to follow" only with a waiver reason. The burial order must still be recorded before
  `completed` (BDRA s20).

### 4.4 Online order (Phase 3)

Order statuses:

- `hold_placed → awaiting_payment → paid → (awaiting_approval →) confirmed`
- or `expired`, or `refunded`.

The sale is created at `paid` (or at `confirmed` when the client requires approval) through `cemetery_record_sale`.
If the hold expired before payment arrived and the site was sold to someone else, the order goes to `refund_required`
and staff are alerted. The database refuses the second sale.

### 4.5 Maintenance charge and invoice

The cycle runs: fee plan + billing item → **monthly run** (unique per org and period) → charges (unique per item,
period and type) → invoice → allocations from payments or credits → paid / partially paid / overdue (ageing view) →
reminders. Voiding creates a reversing credit; nothing is deleted.

## 5. Key data flows

### 5.1 Online grave sale (website or WhatsApp → one engine)

1. A visitor opens the **hosted booking page**, a Proplyst route styled for the cemetery and linked from its website.
   A public function lists available sites with only the allowed fields: section, reference, type, price, location.
2. The visitor selects a site, and `cemetery_place_hold(site, session)` creates an active hold (one per site,
   database-enforced) with an expiry.
3. The visitor enters their details, accepts the terms version and consents to messages per channel and purpose.
4. Proplyst creates a **payment link** with the cemetery's own provider account. The provider hosts the card or bank
   page, so no card data reaches Proplyst.
5. The provider webhook arrives at `/api/v1/payments/webhooks/<provider>/<org>`:
   - verify the signature with that org's secret;
   - check the merchant ID and the amount;
   - in **one transaction**: record the provider event (unique key) → `cemetery_record_sale` → convert the hold →
     record the payment.
6. The outbox sends a confirmation SMS or WhatsApp message with a **certificate link** (a token). If a reviewed
   template exists, the provisional certificate PDF is generated.

WhatsApp follows the same steps 2–6. Its conversation only replaces the web page in steps 1 and 3, ideally by
sending the visitor to the same hosted page.

### 5.2 Burial booking to burial register

1. A coordinator, or the funeral director by phone, creates a booking.
2. The RPC checks: site eligible (active rights, free interment slot); slot inside the rules or urgent-approved; no
   overlap; capacity under an advisory lock.
3. The requirements checklist is generated from the cemetery's configuration. Uploads are scanned, stored and verified
   by a user with `document_verification`.
4. On confirmation, the outbox sends messages to the family and the funeral director. Staff get an in-app reminder the
   day before, and the daily schedule PDF and print view become available.
5. On the day: `in_preparation` → `completed`. `cemetery_complete_booking` calls the existing burial logic: the site
   becomes occupied, a history event is added, and the burial register entry is created.
6. A feedback request is scheduled for N days later (Phase 4), but only if consented.

### 5.3 Monthly maintenance billing and collection

1. The Render cron calls `POST /api/v1/system/cemetery-jobs` (a **separate** endpoint from the existing daily job,
   with the same `CRON_JOB_SECRET` scheme).
2. **Billing run** for each cemetery org: create the run row (unique per org and period, so a rerun does nothing),
   insert charges with `ON CONFLICT DO NOTHING`, apply promotions, issue invoices with per-org numbers.
3. Debit-order collection: submit to the provider; results arrive by webhook or report and are reconciled per item.
   Unpaid items trigger follow-ups.
4. The outbox sends invoice and arrears messages within the configured windows.

### 5.4 Message send

```text
event → outbound_messages (status queued; unique (org, idempotency_key);
                           consent and quiet-hours check → may be held_quiet_hours)
      → worker claims a batch (FOR UPDATE SKIP LOCKED)
      → provider API → sent
      → delivery-receipt webhook → delivered / failed
      → if failed: retry with backoff, attempts ≤ N, then undeliverable
        → fallback channel (e.g. WhatsApp → SMS) if the template allows it
```

An inbound STOP sets an opt-out consent row immediately and cancels queued marketing for that contact.

### 5.5 Certificate issue and verification

1. Template version (`legal_review_status = approved`) + data snapshot → PDF via pdfkit, with a QR code pointing to
   `/v/c/<token>`.
2. Store the PDF in `cemetery-documents` with its SHA-256 and a `certificates` row. Re-issue creates a new version
   and marks the old one `superseded`.
3. The public verification page shows status, type, number, grave reference, issue date, cemetery name and a masked
   holder name. Nothing else.

## 6. Security boundaries

| Boundary                     | Controls                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staff app                    | Supabase Auth; RLS through `cemetery_org_ids()` + `cemetery_has_capability()`; route guard `requireCemeteryApi`; Origin check; audit with column whitelist; four-eyes approvals                                                                                                                                                     |
| Module switches              | **Guard trigger** so only the platform admin path can change `*_enabled` and billing-state columns (fixes finding 1); Super Admin UI toggle                                                                                                                                                                                         |
| Public surface               | No anon table grants. SECURITY DEFINER functions that take a token, check its hash and expiry, and return whitelisted columns. **Rate limiting** that refuses requests when the limiter errors (not today's fail-open). `noindex`. No raw database error text. Tokens kept out of logs where possible (POST body or short path IDs) |
| Provider webhooks            | Per-org URL and secret; signature verified first; merchant and amount checks; unique event key; processing in the same transaction                                                                                                                                                                                                  |
| Secrets                      | Per-org provider credentials in Vault (`supabase_vault` is installed); read only by server code with the service role; never returned to the browser; rotation supported                                                                                                                                                            |
| Background jobs              | Separate cron endpoint; constant-time secret compare; work in batches with claim locks; idempotent runs                                                                                                                                                                                                                             |
| Documents and media          | Private bucket; path-in-org CHECK; malware scan; short-lived signed URLs; ID numbers encrypted in a separate table with narrower read access                                                                                                                                                                                        |
| Future public API (option C) | Cookieless bearer org API keys on a separate path; CORS allowlist per key; **must not** use the cookie fallback (audit finding 10)                                                                                                                                                                                                  |
| Data residency               | Offshore hosting; POPIA s72 basis and operator agreement required (LEGAL §4)                                                                                                                                                                                                                                                        |

## 7. Roles and capabilities

| Capability              | Default holders                         | Can do                                                                                                   |
| ----------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| (read)                  | accountant, manager, principal          | View the register, sales, burials, reports (as today)                                                    |
| `cemetery_sales`        | manager, principal; grantable to agents | Reserve, sell, record deposits                                                                           |
| `burial_coordination`   | manager, principal; grantable to agents | Create and manage bookings and the daily schedule; no prices                                             |
| `customer_service`      | grantable to agents and viewers         | View contact and booking status, log interactions, send transactional messages; no financial changes     |
| `cemetery_finance`      | accountant, manager, principal          | Payments, invoices, billing runs, collections, statements                                                |
| `document_verification` | manager, principal; grantable           | Verify or reject uploads; read ID numbers                                                                |
| `cemetery_approvals`    | principal; grantable to managers        | Approve refunds, transfers, surrenders, releases, write-offs, urgent overrides (never their own request) |

## 8. Scheduled work

These jobs run on a new cemetery endpoint, every 15 minutes for the outbox and holds and daily for the rest:

| Job                                                           | Frequency                                                            | Idempotency                                      |
| ------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------ |
| Outbox send and retry                                         | Every 1–5 min (Render cron minimum is per minute; billed per second) | Claim with `SKIP LOCKED`; unique idempotency key |
| Expire holds                                                  | Every 5 min                                                          | Status guard                                     |
| Flag lapsed reservations (`reserved_until` passed) for review | Daily                                                                | Flag only                                        |
| Billing run (on billing day)                                  | Daily check                                                          | Unique (org, period)                             |
| Arrears reminders                                             | Daily, within the allowed window                                     | Marker per invoice per stage                     |
| Booking reminders (family T-1, staff T-1)                     | Daily                                                                | Marker per booking per reminder                  |
| Feedback requests                                             | Daily                                                                | Marker per booking                               |
| Document retention purge                                      | Weekly                                                               | Tombstone rows                                   |

## 9. Observability and operations (Phase 0)

- **Error tracking** (e.g. Sentry) for server and client errors on cemetery and public routes. None exists today.
- **`/api/health`:** liveness plus a database check, for an uptime monitor.
- **Outbox dashboard:** queued, failed and undeliverable counts, plus the cost estimate per org.
- **Fix `main` CI** so lint, typecheck, tests and build actually gate deploys (audit finding 2).

## 10. Decisions needed from the owner

1. Messaging account model: the client's own SMS account (recommended) or a Proplyst platform account with re-billing.
2. Hosted booking page first (recommended) or an embedded widget/API first.
3. GL posting of cemetery money in Phase 2 (dedicated accounts) or a separate ledger only.
4. Video host: Bunny Stream (Johannesburg) or Mux.
5. Whether shared improvements (outbox, consent, rate limiting) are later rolled out to rental messaging. These would
   be separate projects.
