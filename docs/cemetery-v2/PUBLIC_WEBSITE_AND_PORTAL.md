# Public website connection and rights-holder portal

Status: **foundation built and tested locally (migrations 200 and 201), not deployed.** Everything is switched off per organisation until a manager turns it on. Real SMS/WhatsApp/e-mail delivery of sign-in codes, real online checkout and debit orders are **not implemented** (see `PUBLIC_PORTAL_PAYMENTS_DEBIT_ORDERS.md`).

## What an organisation can switch on

Staff screen: **Cemetery → Website and portal** (`/cemetery/website`). Managers change settings; every cemetery role can read them and see enquiries.

| Setting                       | Default | Effect                                                                                            |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| Website connection            | off     | Off: the website key answers "not found" everywhere.                                              |
| Publish package prices        | off     | Published package codes are priced from each published cemetery's **active** price book.          |
| Publish availability          | off     | Counts of available graves per section and grave type. Never grave numbers, names or burials.     |
| Accept enquiries              | off     | Needs client-approved consent wording (no default text exists).                                   |
| Accept reservation requests   | off     | A request reserves nothing; staff decide and then reserve or sell from the grave's page.          |
| Allowed website addresses     | none    | Exact `https://` origins allowed to call the API from a browser (CORS allow-list).                |
| Enquiry retention (days)      | none    | Personal details of finished enquiries are removed after this period. None set = nothing removed. |
| Portal                        | off     | Rights-holder sign-in at `/c/<key>/portal`.                                                       |
| Show burial details in portal | off     | POPIA decision for the client.                                                                    |
| Test payments                 | off     | Demonstration only: records a labelled TEST payment; no money moves; no balance changes.          |

The **website key** (36 hex characters) is the only identifier a website sees. A manager can replace it; the old key stops working immediately.

## Public API (for the cemetery's own website developer)

- `GET /api/v1/public/cemetery/catalogue?key=<key>` returns published cemeteries, packages (`total`, `lines`, `vat_included`), section availability counts, whether enquiries/reservation requests are accepted, the consent wording to display, and whether the portal is on.
- `POST /api/v1/public/cemetery/enquiries` with JSON `{ key, kind: "enquiry" | "reservation_request", fullName, phone | email, preferredChannel?, cemeteryId?, sectionCode?, packageCode?, gravesWanted?, message?, consent: true, consentText }`. `consentText` must be the published wording, word for word. It returns `{ reference: "ENQ-000001" }`.

Protections:

- Rate limits per IP and per key, failing closed. The database adds 3 requests per contact per day and 5 per hashed IP per hour.
- Exact-origin CORS. The endpoint is CSRF-exempt by exact path because it carries no cookie.
- A honeypot field, and a minimum fill time on the hosted form.
- Optional Cloudflare Turnstile when `TURNSTILE_SECRET_KEY` is set. No key exists yet, so this is unverified live.
- The source IP is stored only as a SHA-256 hash. Enquirers' details never enter `audit_events`.

A hosted page at `/c/<key>` shows the same catalogue and form, so a cemetery without a website developer can link to it. It is excluded from search indexing.

## Adding it to the cemetery's existing website (2026-11-19)

The cemetery keeps its own website. Nothing is rebuilt. There are three ways to connect it, from least to most work for
their web developer:

1. **Links:** add buttons to the hosted enquiry page (`/c/<key>`) and the portal (`/c/<key>/portal`).
2. **Widget:** paste the snippet shown under Cemetery → Website ("Add to your existing website"):

   ```html
   <div id="cemetery-widget"></div>
   <script
     src="https://<app host>/embed/cemetery-widget.js"
     data-key="<public key>"
     data-target="cemetery-widget"
     data-show="prices,availability,enquiry,portal"
     defer
   ></script>
   ```

   - It shows only what the cemetery publishes: prices, available-grave counts, the enquiry form with the approved
     consent wording, and a portal link.
   - `data-show` picks the parts.
   - All values are inserted as text, never HTML, and requests carry no cookies.
   - The website's address must be in "Website addresses allowed to call the API", or the API refuses it.
   - With Turnstile (CAPTCHA) switched on, the widget sends visitors to the hosted enquiry page instead.
   - No iframe is used, so the app's own pages keep their clickjacking protection.

3. **Own design:** the developer calls the public API directly (below).

Tested in `lib/cemetery/__tests__/websiteWidget.test.ts` (jsdom). The tests cover:

- that it shows only published parts;
- that API text cannot inject HTML;
- that an invalid key does nothing;
- the enquiry payload, with consent wording and the honeypot.

**Not tested yet:** the widget on the cemetery client's actual website. That needs their site address and developer.

## Grave locations in the portal (migration 215)

- A holder sees "Directions to this grave" only when both of these are true:
  - the cemetery has switched on "Show verified locations to holders";
  - a signed-in manager has verified that grave's **survey** coordinates.
- Drone, phone and manual coordinates can never be verified.
- Moving a coordinate removes its verification.
- The demonstration cemetery uses fictional, schematic coordinates in open veld (`scripts/cemetery-demo/coordinates.ts`)
  with source "manual", so they can never be shown to customers.

## Rights-holder portal

Sign-in (`/c/<key>/portal`):

1. The holder enters their **recorded** phone number or e-mail address and the reference of a grave they hold.
2. If both match an active sale, a 6-digit code goes to the recorded contact. The answer is the same whether or not anyone matched, so the form can't be used to find out who holds a grave.
3. The code is stored as a bcrypt hash. It expires after 10 minutes, allows 5 attempts and works once. There are 3 requests per contact per 15 minutes.
4. The session is a 256-bit token in an httpOnly, SameSite=Strict cookie, stored in the database only as a hash. It lasts 30 minutes from last use, up to 12 hours.

What a holder sees: their own active graves and balances, issued invoices with amounts outstanding, payments received, issued rights documents, test payments, and burials only if the organisation allows it. Contact details are masked. Co-holders' and other holders' data is never returned. Every read goes through one service-role function keyed to the session's holder.

Staff can sign a holder out everywhere from the holder's page (**Portal access → Sign out of the portal everywhere**).

**Code delivery is a mock.** Until an SMS/WhatsApp/e-mail provider is approved, no code reaches anyone. In development and tests only, `CEMETERY_PORTAL_TEST_CODES=true` shows the code on screen, labelled "TEST ENVIRONMENT". A production build ignores that flag.

## Test payments

`POST /api/v1/public/cemetery/portal/mock-pay` works only when:

- the server flag `CEMETERY_MOCK_PAYMENTS=true` is set, **and**
- the organisation has switched test payments on.

It records a row in `cemetery_portal_mock_payments` with a `TEST-…` reference and `is_mock = true`, which the database enforces. It never creates a ledger payment, never allocates and never changes a balance. The portal labels everything "TEST MODE" and says no money was taken. Real checkout does not exist.

## Operations dashboard

`/cemetery/operations` uses `cemetery_operations_summary(org)`, one call that every cemetery role may read. It shows:

- today's and the next 7 days' burials;
- burial requests to decide, and overdue or due-today tasks;
- documents to verify, payments without evidence and rights transfers to approve;
- bank lines to confirm, and overdue invoices;
- conversations handed to staff, plus failed and queued messages;
- new website enquiries and reservation requests;
- expiring and lapsed reservations, and maintenance billing status.

Each figure links to the screen where the work is done.

## Rollback

- `supabase/rollback/20260101000201_down.sql` refuses once a holder has signed in or a test payment exists.
- `supabase/rollback/20260101000200_down.sql` must run after 201 and refuses once any enquiry exists.
- After that point, switch the features off in the settings instead.

## Owner decisions still needed

- The consent wording for enquiries.
- What may be published: prices and availability.
- The website domain or domains.
- POPIA: what holders may see about burials and co-holders, and the enquiry retention period.
- A real code-delivery provider (SMS or WhatsApp, or e-mail with approval).
- Whether to configure Turnstile.
- A payment provider before any real checkout.
