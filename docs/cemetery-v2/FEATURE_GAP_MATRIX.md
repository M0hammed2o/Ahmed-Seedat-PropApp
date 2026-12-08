# Cemetery V2: feature gap matrix

Audit date: 2026-11-01. Evidence for every row is in [EXISTING_SYSTEM_AUDIT.md](EXISTING_SYSTEM_AUDIT.md) (section in
brackets).

**Status key:**

- **Existing:** works today, traced end-to-end.
- **Partial:** some of it exists, or a reusable pattern exists elsewhere in Proplyst.
- **Missing:** must be built.
- **Blocked:** cannot be finalised without client, legal or third-party input (the blocker is named).

A feature can be Missing _and_ Blocked; Blocked wins.

**Phase** refers to [IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md).

## Summary

| Area                                   | Existing     | Partial      | Missing      | Blocked      |
| -------------------------------------- | ------------ | ------------ | ------------ | ------------ |
| Core cemetery records (today's module) | 9            | 2            | 0            | 0            |
| SMS and communications                 | 0            | 4            | 9            | 1            |
| Burial calendar                        | 0            | 4            | 11           | 1            |
| GPS and maps                           | 0            | 2            | 9            | 2            |
| Rights documents and certificates      | 1            | 3            | 6            | 2            |
| Cancellation, transfer, resale         | 3            | 2            | 5            | 2            |
| Maintenance billing                    | 0            | 2            | 11           | 1            |
| Debit orders and subscriptions         | 0            | 1            | 7            | 2            |
| Promotions                             | 0            | 1            | 8            | 1            |
| Post-burial feedback                   | 0            | 1            | 6            | 0            |
| Drone video and media                  | 0            | 1            | 6            | 2            |
| Website online sales                   | 1            | 1            | 9            | 1            |
| WhatsApp sales                         | 0            | 2            | 5            | 2            |
| Multi-tenant security                  | 5            | 2            | 1            | 0            |
| **Total (157 items)**                  | **19 (12%)** | **28 (18%)** | **93 (59%)** | **17 (11%)** |

**About 30%** of the requested capability exists or has a reusable foundation: 47 of 157 items are existing or
partial. The rest is new. The counts were taken row by row from the tables below. The two "analysis" rows (cost
models) are not counted.

## 0. Core cemetery records (already built, migration 184)

| Capability                                       | Status   | Notes                                                                             |
| ------------------------------------------------ | -------- | --------------------------------------------------------------------------------- |
| Cemeteries, sections, generated grave sites      | Existing | [§2]                                                                              |
| Separate sale and burial status                  | Existing | —                                                                                 |
| Rights holders (purchasers) and next of kin      | Existing | No ID number or consent fields                                                    |
| Grant of rights with deposit, receipts, balances | Existing | Browser-printable, not PDF                                                        |
| Double-sale and overpayment prevention           | Existing | Database-enforced                                                                 |
| Reservations                                     | Partial  | `reserved_until` never expires (2 lapsed demo reservations still "reserved") [§3] |
| Cancellation with deposit retained               | Existing | No refund record                                                                  |
| Burial register with multiple interments         | Existing | Completed burials only; future dates refused                                      |
| Immutable dated site history                     | Existing | —                                                                                 |
| 12-month cemetery reports, dashboard separation  | Existing | —                                                                                 |
| Document register                                | Partial  | Metadata only; no file upload                                                     |

## 2. SMS and customer communications

| Capability                                    | Status  | Notes / reuse                                                                                                                               |
| --------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| SA SMS gateway integration                    | Missing | No SMS code at all. Provider choice in INTEGRATION_COMPARISON §1                                                                            |
| Individual SMS                                | Missing | —                                                                                                                                           |
| Bulk SMS                                      | Missing | No fan-out or campaign infrastructure                                                                                                       |
| Booking confirmations                         | Missing | Needs the calendar first                                                                                                                    |
| Payment reminders and arrears notices         | Partial | Rental WhatsApp reminders exist (daily job); cemetery has no due dates yet                                                                  |
| Maintenance invoice and payment notifications | Missing | Needs maintenance billing                                                                                                                   |
| Burial confirmations and changes              | Missing | Needs the calendar                                                                                                                          |
| Promotions and announcements                  | Partial | In-app announcements only (no SMS, email or WhatsApp; no segmentation)                                                                      |
| Two-way SMS                                   | Blocked | Needs a client decision (short code R855–R2,500/month) and an inbound handler                                                               |
| Delivery status, failures, retries            | Partial | Webhook ledger and forward-only status exist for email and WhatsApp; the retrying outbox exists only for municipal packs. Reusable patterns |
| Communication preferences and consent         | Partial | Per-user preferences exist; **contact-level consent for people without a login is missing**                                                 |
| Template management                           | Missing | Templates are hard-coded TypeScript                                                                                                         |
| Automated scheduling                          | Missing | One daily cron exists; no scheduled message sends                                                                                           |
| Per-message cost metering in the app          | Missing | Prices in COST_ESTIMATE; nothing in the app counts messages or cost                                                                         |

## 3. Burial scheduling and calendar

| Capability                                                 | Status           | Notes                                                                                                         |
| ---------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------- |
| Configurable operating days (Wed/Fri/Sat/Sun as seed data) | Missing          | —                                                                                                             |
| Day, week and month calendar views                         | Missing          | —                                                                                                             |
| Slots, duration, buffer                                    | Missing          | —                                                                                                             |
| Maximum simultaneous burials                               | Missing          | —                                                                                                             |
| Grave-site availability check                              | Partial          | Site sale/burial status and `max_interments` exist                                                            |
| Funeral director and family contacts                       | Partial          | Only `funeral_undertaker` text on completed burials                                                           |
| Staff, equipment and preparation                           | Missing          | Optional (CLIENT_QUESTIONS B14)                                                                               |
| Double-booking prevention                                  | Missing          | btree_gist is installed for exclusion constraints                                                             |
| Document verification before approval                      | Missing          | Needs cemetery document upload                                                                                |
| Postpone, cancel, reschedule                               | Missing          | —                                                                                                             |
| SMS / WhatsApp confirmations                               | Missing          | Needs the outbox                                                                                              |
| Internal staff reminders                                   | Partial          | In-app staff notifications exist (`notifyPropertyStaff` pattern)                                              |
| Printable daily schedule                                   | Missing          | —                                                                                                             |
| Status workflow (requested … completed / cancelled)        | Missing          | —                                                                                                             |
| Urgent religious burials                                   | Blocked          | Needs the client's rules and legal input (LEGAL §2, §9)                                                       |
| Reuse of existing burial records                           | Partial → reused | `cemetery_burials` becomes the completed-interment register; `cemetery_record_burial` is called on completion |

## 4. GPS and interactive maps

| Capability                                           | Status  | Notes                                                                     |
| ---------------------------------------------------- | ------- | ------------------------------------------------------------------------- |
| Lat/lng per grave                                    | Missing | No coordinates on sites                                                   |
| Pin per grave; interactive map                       | Partial | `mapbox-gl` is used for properties only                                   |
| Search by grave number, deceased or section          | Partial | Register search by reference and holder exists; no deceased search or map |
| Walking directions from the entrance                 | Missing | Needs mapped paths; defer                                                 |
| Google Maps navigation link                          | Missing | Free deep link to the entrance                                            |
| Public shareable location links                      | Missing | Token pattern exists (applications)                                       |
| Aerial / satellite imagery                           | Missing | Mapbox, Esri or a drone orthomosaic                                       |
| Custom layout / drone orthomosaic overlay            | Blocked | Needs a drone survey (quote) or an existing plan from the client          |
| Georeferenced grave polygons                         | Missing | —                                                                         |
| Mobile-friendly map                                  | Missing | —                                                                         |
| Offline / low bandwidth                              | Missing | Cached tiles; static plan fallback                                        |
| Coordinate capture, verification and update workflow | Missing | —                                                                         |
| Public access without an account                     | Blocked | Legal / POPIA decision (LEGAL Q13)                                        |

## 5. Rights documents and certificates

| Capability                                               | Status               | Notes                                                               |
| -------------------------------------------------------- | -------------------- | ------------------------------------------------------------------- |
| Stage A provisional / reservation certificate (PDF)      | Partial              | Browser-print grant record exists with land disclaimer; no PDF      |
| Purchaser, grave, price, payment status on the document  | Partial              | On the printable page                                               |
| Contractual conditions                                   | Blocked              | Wording needs legal approval                                        |
| Unique reference and QR verification                     | Missing              | No QR library or verify endpoint; global sequences must not be used |
| Downloadable / printable PDF                             | Partial              | pdfkit is used elsewhere (invoices, statements)                     |
| ID upload and verification                               | Missing              | Protected storage pipeline reusable; cemetery storage path needed   |
| Death certificate / burial order upload and verification | Missing              | Same                                                                |
| Link deceased to grave                                   | Existing (on burial) | `cemetery_burials`                                                  |
| Final rights / burial certificate                        | Blocked              | Name and wording need legal approval                                |
| Versions and issuance history                            | Missing              | —                                                                   |
| Configurable templates                                   | Missing              | —                                                                   |
| Strict access and POPIA retention                        | Missing              | No retention job exists anywhere                                    |

## 6. Cancellation, transfers, resale

| Capability                                  | Status               | Notes                                                                                                        |
| ------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------ |
| Cancel an unused reservation                | Existing             | Release reservation                                                                                          |
| Surrender unused rights                     | Missing              | —                                                                                                            |
| Refunds and cancellation charges            | Missing              | Payments are append-only with no refunds; legal limits (CPA s17)                                             |
| Transfer of rights                          | Missing              | Sale purchaser is immutable; needs a rights-holder history                                                   |
| Expiry and renewal                          | Blocked              | Client contracts and municipal rules (LEGAL §2.6)                                                            |
| Release an eligible unused grave for resale | Partial              | Cancel-then-resell works; no approval step or reason codes                                                   |
| Resell without losing history               | Existing             | Site events keep the full chain                                                                              |
| Never resell an occupied grave              | Partial              | Cancellation is refused once a burial exists (`cemetery_sale_has_burial`); needs an explicit rule on release |
| Admin approval (four-eyes)                  | Missing              | —                                                                                                            |
| Conflicting-reservation prevention          | Existing (in-office) | Online holds are Phase 3                                                                                     |
| Family plots                                | Blocked              | Client's grave-type rules                                                                                    |
| State machine                               | Missing (designed)   | PROPOSED_ARCHITECTURE §4                                                                                     |

## 7. Recurring maintenance fees

| Capability                              | Status  | Notes                                                          |
| --------------------------------------- | ------- | -------------------------------------------------------------- |
| Fee per grave or customer               | Missing | Separate ledger required (rent engine is lease-bound)          |
| Fees by cemetery, section or type       | Missing | —                                                              |
| Annual increases                        | Missing | Rent engine has no escalation either                           |
| Start dates and anniversaries           | Missing | —                                                              |
| Automatic invoice generation            | Partial | The daily cron pattern exists; rent invoicing itself is manual |
| Statements and receipts                 | Partial | pdfkit statements exist for utilities                          |
| Partial payments                        | Missing | Pattern exists in `record_invoice_payment`                     |
| Arrears and ageing                      | Missing | No ageing anywhere                                             |
| Failed-payment follow-ups               | Missing | —                                                              |
| Waivers, discounts, exemptions, credits | Missing | —                                                              |
| Cancellation and suspension rules       | Blocked | CPA s14 question (LEGAL Q6)                                    |
| Audit trail                             | Missing | `cemetery_audit_trigger` reusable                              |
| Separate maintenance-revenue dashboards | Missing | Cemetery dashboard pattern exists                              |
| Duplicate-invoice protection on reruns  | Missing | Design: unique `(item, period, type)`                          |

## 8. Debit orders and subscriptions

| Capability                                 | Status  | Notes                                                                       |
| ------------------------------------------ | ------- | --------------------------------------------------------------------------- |
| Org's own merchant account integration     | Missing | PayFast exists for Proplyst billing only, with platform credentials         |
| DebiCheck / debit orders                   | Blocked | Provider quotes and a client merchant account (Netcash / Stitch / StratCol) |
| Card subscriptions                         | Partial | PayFast subscription-token code exists (for Proplyst's own billing)         |
| Mandate storage without bank details       | Missing | —                                                                           |
| Bank account verification                  | Blocked | Provider feature, quote required                                            |
| Retry and failed-collection handling       | Missing | —                                                                           |
| Reversals, disputes, refunds               | Missing | 60-day dispute window (PASA, from 13 Apr 2026)                              |
| Secure webhooks                            | Missing | Must avoid the existing "record before process" defect                      |
| Reconciliation to invoices                 | Missing | —                                                                           |
| Self-service cancellation / mandate change | Missing | —                                                                           |

## 9. Promotions and marketing

| Capability                            | Status  | Notes                           |
| ------------------------------------- | ------- | ------------------------------- |
| Campaign creation, dates, eligibility | Missing | —                               |
| Free months; % or fixed discounts     | Missing | —                               |
| Coupon / referral codes               | Partial | SaaS referral attribution only  |
| Scheduled SMS / WhatsApp campaigns    | Missing | —                               |
| Segmentation                          | Missing | —                               |
| Campaign reporting                    | Missing | —                               |
| Opt-in / opt-out                      | Missing | Contact-level consent needed    |
| Auto-apply to invoices                | Missing | Needs maintenance billing       |
| No duplicate or conflicting discounts | Missing | —                               |
| NCC registry compliance               | Blocked | Client must register (LEGAL §5) |

## 10. Post-burial feedback

| Capability                | Status  | Notes                |
| ------------------------- | ------- | -------------------- |
| Configurable delay        | Missing | —                    |
| SMS / WhatsApp request    | Missing | —                    |
| 1–5 rating and comment    | Missing | —                    |
| Private form (token link) | Partial | Token pattern exists |
| Service-quality reporting | Missing | —                    |
| Complaint escalation      | Missing | —                    |
| Consent and opt-out       | Missing | —                    |

## 11. Drone video and media

| Capability                              | Status                           | Notes                                                        |
| --------------------------------------- | -------------------------------- | ------------------------------------------------------------ |
| Video upload and storage                | Missing                          | Current pipeline: 25 MB cap, no video types, 3.5 MB scan cap |
| Transcoding and streaming               | Missing                          | Bunny Stream / Mux recommended                               |
| Secure expiring links                   | Partial                          | Token pattern exists                                         |
| Family permissions, download control    | Missing                          | —                                                            |
| Retention and deletion                  | Missing                          | —                                                            |
| Consent records                         | Blocked                          | Legal (mourner consent, LEGAL §8)                            |
| Drone operator compliance               | Blocked                          | Client must use a SACAA operator certificate holder          |
| SMS / WhatsApp link delivery            | Missing                          | Needs the outbox                                             |
| Association to grave / burial / section | Missing                          | Designed (DATABASE_CHANGES §8)                               |
| Cost model at 100 / 500 / 1,000 videos  | n/a (analysis, in COST_ESTIMATE) | —                                                            |

## 12. Website integration and online sales

| Capability                                      | Status            | Notes                                           |
| ----------------------------------------------- | ----------------- | ----------------------------------------------- |
| Public inventory browsing                       | Missing           | No public pages or API                          |
| Location, section, price, availability          | Partial           | All data exists internally                      |
| Temporary reservation (hold) with expiry        | Missing           | —                                               |
| Customer details and guest checkout             | Missing           | —                                               |
| Deposit / full payment and webhook confirmation | Missing           | —                                               |
| Sale recorded through the same engine           | Existing (engine) | `cemetery_record_sale` with database invariants |
| Confirmation and provisional certificate        | Missing           | Needs certificates and the outbox               |
| API authentication (keys)                       | Missing           | Meter-token pattern reusable                    |
| Duplicate-booking prevention                    | Missing           | One active hold per site (design)               |
| Fraud prevention, rate limiting                 | Missing           | No rate limiting on existing public routes      |
| Admin approval option                           | Missing           | —                                               |
| Client website compatibility                    | Blocked           | Platform unknown (CLIENT_QUESTIONS H48)         |

## 13. WhatsApp sales

| Capability                                          | Status                           | Notes                                     |
| --------------------------------------------------- | -------------------------------- | ----------------------------------------- |
| WhatsApp Business Platform integration              | Partial                          | Outbound templates on one platform number |
| Per-cemetery number (own WhatsApp Business account) | Missing                          | Needs multi-account support               |
| Interactive lists and Flows                         | Missing                          | Availability in SA _Likely_, not verified |
| Browse, choose, check availability, reserve         | Missing                          | Shares the Phase 3 hold engine            |
| Payment link and confirmation                       | Missing                          | WhatsApp Payments **not available in SA** |
| Human-assisted handover                             | Missing                          | Inbound only partially wired              |
| Opt-in                                              | Partial                          | Applicant consent only                    |
| Template costs                                      | n/a (analysis, in COST_ESTIMATE) | —                                         |
| Client's WhatsApp Business account and number       | Blocked                          | Client decision                           |
| Meta business verification                          | Blocked                          | Client's Meta Business account            |

## 14. Multi-tenant security

| Capability                                               | Status             | Notes                                                                           |
| -------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------- |
| Optional per organisation                                | Existing           | `cemetery_enabled`                                                              |
| Disabled for unrelated customers                         | Existing           | 16 of 17 orgs off (_Verified_)                                                  |
| RLS with structural isolation                            | Existing           | Composite FKs, `cemetery_org_ids`                                               |
| Org-scoped API permissions                               | Existing           | `requireCemeteryApi`                                                            |
| Module switch protected from org managers                | Missing            | **Finding 1:** any manager can flip it                                          |
| Roles for finance, burial coordinators, customer service | Partial            | Accountant/manager only; capability table proposed                              |
| Personal-document protection                             | Partial            | Protected storage exists; cemetery path, retention and narrow ID access missing |
| Migration rollback                                       | Existing (process) | 184 down-script rehearsed                                                       |
