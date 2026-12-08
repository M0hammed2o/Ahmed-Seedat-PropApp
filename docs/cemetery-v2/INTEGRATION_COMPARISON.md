# Cemetery V2: integration comparison

Audit date: 2026-11-01. Status: proposal for review only. Nothing here has been built or contracted.

**Where the prices come from.**

- They were taken from provider pages fetched on 2026-11-01. Most pages carry no effective date, and those are marked
  _undated_.
- **"Quote required"** means the provider publishes no price; no figure was estimated.
- USD is converted at **R16.69 / US$**. That rate was derived from European Central Bank reference rates dated
  2026-10-30 (EUR/USD 1.1172, EUR/ZAR 18.6455).
- Prices exclude VAT unless stated otherwise.

**Before quoting any figure to the client:**

- check it again on the provider's page;
- treat "Likely" items as unconfirmed.

**What Proplyst has today** comes from [EXISTING_SYSTEM_AUDIT.md](EXISTING_SYSTEM_AUDIT.md):

- **Email:** Resend, one platform-wide sender.
- **WhatsApp:** Meta Cloud API v21.0, on one platform-wide number with 13 approved templates.
- **Payments:** PayFast, used only for Proplyst's own subscription billing, with platform-wide credentials.
- **Not present at all:** SMS, maps, video, debit orders, external APIs.

---

## 1. SMS gateways

| Provider           | Per SMS to SA networks (excl. VAT)                           | Volume tiers                              | Two-way / inbound                                                                                           | DLR webhooks and opt-out                                                                                           | Source                                                                               |
| ------------------ | ------------------------------------------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| **Panacea Mobile** | R0.24 → R0.17                                                | 0–10k → 250k–500k per month               | Long code R2,850 setup + R2,500/mo; short code R2,850 + R855/mo                                             | Real-time callbacks for delivery reports and replies; HTTP and SMPP                                                | panaceamobile.com/gateways/bulk-sms-gateway (undated)                                |
| **WinSMS**         | R0.29 / R0.26 / R0.24 / R0.22 / R0.18                        | 1–999 / 2.5k–5k / 5k–10k / 10k–25k / 50k+ | Replies free; no monthly fee                                                                                | REST API                                                                                                           | winsms.co.za/pricing (undated)                                                       |
| **Clickatell**     | ≈R0.24 / R0.19 / R0.16 (from $0.01431 / $0.01133 / $0.00954) | 0–10k / 10k–50k / 50k–100k                | Two-way listed as "N/A" on the bulk SMS offer                                                               | Mature API; SA customers billed in ZAR                                                                             | clickatell.com/promotions/bulk-sms-south-africa (undated, "estimates")               |
| **SMSPortal**      | Quote required (page shows only "from $0.08")                | —                                         | Short codes available                                                                                       | Documented webhooks for delivery reports, replies and clicks. STOP / OPT-OUT replies are blacklisted automatically | smsportal.com/pricing; docs.smsportal.com/docs/webhooks, /docs/opt-out               |
| **BulkSMS**        | Quote required (credit-based)                                | —                                         | Short code ≈R862.50/mo incl. VAT + R2,300 setup, 3,000 SMS/mo minimum on Vodacom (_Likely, possibly stale_) | States WASPA membership                                                                                            | bulksms.com/pricing                                                                  |
| **Twilio**         | ≈R2.26 ($0.1355) outbound                                    | Flat                                      | $4/mo per SA number                                                                                         | Excellent API, but about 9× the cost of SA aggregators                                                             | twilio.com/en-us/sms/pricing/za ("current as of October 2026")                       |
| SMSFlow            | R0.14 (1k–10k)                                               | —                                         | —                                                                                                           | —                                                                                                                  | ITWeb comparison, 15 Jul 2026. Issued by a partner of SMSFlow, so treat with caution |

**Points that drive the design:**

- **Sender ID:** BulkSMS states that alphanumeric sender IDs are not available in SA because of network operator
  policies; Vonage says they work only on MTN with pre-registration. _Assumption:_ messages arrive from a number, and
  the cemetery's name goes in the message text.
- **Message length:**
  - Plain-text (GSM-7) SMS is 160 characters, or 153 per part when split. Unicode (UCS-2) is 70, or 67 per part.
  - Emoji or "smart quotes" force Unicode and can double the cost.
  - Templates must be validated against these limits (proposal in [PROPOSED_ARCHITECTURE.md](PROPOSED_ARCHITECTURE.md)).
- **Rules** (WASPA Code v17.15, and the CPA s12(2) contact-time notice, GN R293 of 2011), detailed in
  [LEGAL_AND_COMPLIANCE_QUESTIONS.md](LEGAL_AND_COMPLIANCE_QUESTIONS.md):
  - honour STOP, END, CANCEL, UNSUBSCRIBE and QUIT;
  - opting out must be free;
  - no direct marketing on Sundays or public holidays, on Saturdays before 09:00 or after 13:00, or on other days
    before 08:00 or after 20:00.

**Recommendation:**

- **Pilot provider:** a SA aggregator with documented delivery and reply webhooks — **SMSPortal or Panacea Mobile**
  first, **WinSMS** as the low-volume alternative.
- **Get written quotes from SMSPortal and BulkSMS** before choosing.
- **Do not use Twilio** for SA-only traffic.
- **Build a provider-neutral `SmsProvider` interface,** as the existing email and WhatsApp providers already have,
  with a mock. Switching gateway is then a configuration change.

**Account ownership:** two options. The decision is needed from the owner and the client; see
[CLIENT_QUESTIONS.md](CLIENT_QUESTIONS.md).

| Option                                        | How it works                                                                                        | Pros                                                                                                   | Cons                                                                                                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Client's own gateway account (recommended) | Client signs up with the provider; Proplyst stores the client's API key encrypted, per organisation | Cost and contract sit with the client; the client is the "sender" for WASPA/CPA purposes; no reselling | Needs per-org encrypted credentials. The `encrypted_secrets` table exists but is never written (TD-18); `supabase_vault` is installed in production                                             |
| B. Proplyst platform account, re-billed       | One Proplyst account; usage metered per org and invoiced                                            | Simplest onboarding                                                                                    | Proplyst becomes the messaging party and carries reputation and compliance exposure for every client; needs per-org metering (the `usage_events` counters for messages are never written today) |

## 2. WhatsApp Business Platform

**Pricing** (developers.facebook.com/docs/whatsapp/pricing):

- Meta has charged **per delivered template message** since 1 July 2025.
- **From 1 October 2026:**
  - service replies beyond **1,000 free per number per month** are charged;
  - utility templates sent inside the 24-hour window are **no longer free**.

| SA rate per delivered message                 | From 1 Oct 2026           | ≈ ZAR  |
| --------------------------------------------- | ------------------------- | ------ |
| Marketing                                     | $0.0379                   | R0.63  |
| Utility (reminders, confirmations, receipts)  | $0.0095                   | R0.16  |
| Authentication                                | $0.0095                   | R0.16  |
| Service replies after the first 1,000 a month | ≈ utility rate (_Likely_) | ≈R0.16 |

_Likely:_ the 1 October 2026 SA figures come from a BSP (YCloud, 4 Sep 2026) and MyBroadband (19 Aug 2026). Meta's
rate-card file did not load. VAT is added on top (_Likely_).

**Capabilities and limits:**

- **WhatsApp Payments is not available in SA.** Meta documents its Payments API for India and Brazil only. Payment
  must be a provider link sent in the conversation.
- **Interactive list/button messages and WhatsApp Flows:** _Likely_ available in SA; not verified.
- **Business verification and templates:** verification unlocks higher limits, and every template needs approval.
- **Opt-in:** must name the business.

**Reuse of the existing integration** (detail in the system audit):

| Area                                  | Can it be reused?                                                                                                                                                                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Outbound sending and signature checks | **Yes:** the outbound template sending, webhook signature check and duplicate-event ledger are sound and reusable                                                                                                                       |
| A number per client                   | **No.** Production uses **one platform-wide number** (env vars). The cemetery would message families from "Proplyst", not from the cemetery. Per-org numbers need multi-WABA support: Meta Embedded Signup as a Tech Provider, or a BSP |
| Inbound / two-way                     | Only partially wired: only the first event in each webhook batch is processed, and there is no reply logic                                                                                                                              |
| Opt-out                               | No STOP handling, and opt-out exists only for applicants                                                                                                                                                                                |
| Failed sends                          | Not saved and not retried                                                                                                                                                                                                               |

**Recommendation:**

- **Phase 1:** keep WhatsApp for transactional utility templates only, behind the new outbox, with SMS as the default
  channel for basic phones.
- **Before any WhatsApp sales or marketing (Phase 3):** move to **per-organisation WhatsApp Business accounts**, so
  that the cemetery's own number and quality rating are separate from the rental reminders other Proplyst customers
  depend on.
- **Direct Cloud API vs BSP:** direct Cloud API has no platform fee but needs Tech Provider onboarding. A BSP
  (quote required) is faster but adds a markup.

## 3. Online payments and recurring collections

**Target model** (as the brief requires):

- the cemetery contracts **directly** with the provider (its own merchant account, KYC/FICA and payouts);
- Proplyst integrates with the merchant's API keys and webhooks, and **never holds customer funds**;
- Proplyst stores no card numbers or bank credentials: hosted pages and provider-side mandates only.

| Provider                  | Debit order / DebiCheck                                                                                | Card recurring                                                   | Pay-by-bank / once-off                        | Published fees (excl. VAT)                                                          | Merchant contracts directly?  | Notes                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Netcash**               | Yes: debit orders, DebiCheck (banking app, USSD, ATM, branch), account verification                    | Yes (card)                                                       | Pay Now, payment links                        | **Quote required**                                                                  | Yes                           | Long-standing SA bureau with a broad API. Strong candidate for basic-phone customers                                                                        |
| **Stitch**                | Yes: DebiCheck with fallback to card or pay-by-bank                                                    | Yes                                                              | Pay-by-bank                                   | **Quote required**                                                                  | Yes                           | Enterprise focus, modern API (stitch.money/debicheck)                                                                                                       |
| **StratCol**              | Yes: real-time USSD prompt (120 s) with SMS follow-up until 21:00; batch mandates authenticate in 48 h | —                                                                | —                                             | Quote required; once-off DebiCheck initiation fee charged even if not authenticated | Yes                           | Good basic-phone flow (stratcol.co.za/debicheck)                                                                                                            |
| **Direct Debit** (bureau) | DebiCheck from R5.75 per debit; EFT debit order from R1.50                                             | —                                                                | —                                             | DebiCheck plan R1,079/mo + R349 setup; EFT plan R419/mo + R349 setup                | Yes                           | _Possibly stale_; account verification "by request" (directdebit.co.za)                                                                                     |
| **Payfast by Network**    | No                                                                                                     | **Credit card only** (subscriptions and tokenisation)            | Instant EFT 2.0% (min R2); Capitec Pay 2.0%   | Card 3.2% + R2.00; refund R2.00; payout R8.70                                       | Yes; split payments supported | Proplyst already integrates PayFast **for its own billing only**. The code is reusable as a pattern, not as-is (platform credentials, no merchant-ID check) |
| **Peach Payments**        | No                                                                                                     | Recurring without 3-D Secure 3.50% + R1.50; tokenisation R200/mo | Pay-by-bank / Capitec Pay 1.50% + R1.50       | Local card with 3-D Secure 2.95% + R1.50                                            | Yes                           | peachpayments.com/pricing (undated)                                                                                                                         |
| **Ozow**                  | No (Capitec Pay recurring "variable payments" 1.5%)                                                    | —                                                                | Pay-by-bank 1.5%; PayShap request-to-pay 1.5% | No setup fee                                                                        | Yes                           | Good for deposits and smartphone banking users                                                                                                              |
| **Paystack ZA**           | No                                                                                                     | Card                                                             | EFT 2%                                        | Local card 2.9% + R1                                                                | Yes; subaccounts (_Likely_)   | —                                                                                                                                                           |
| **Yoco**                  | No                                                                                                     | No recurring product                                             | Payment links = card rate + 0.5%              | Core R0, Plus R249, Pro R499 per month                                              | Yes                           | Simple payment links only                                                                                                                                   |

**Debit-order rules, status November 2026:**

- **AEDO and NAEDO** (the old early-debit schemes) were sunset on 31 October 2021.
- **Registered Mandate (RM):** the old registered-mandate service became the RM stream by 10 March 2025.
- **Disputes:** from **13 April 2026** the dispute window grew from 40 to 60 days. Authenticated DebiCheck collections
  within the mandate terms cannot be disputed (BusinessTech, 12 Mar 2026).
- **Plain EFT debit orders:** still permitted. No source confirmed a phase-out, so this is Unknown: confirm with PASA
  or the sponsoring bank.

**Recommendation:**

- **Basic-phone customers:** DebiCheck through a bureau that offers **USSD/SMS real-time authentication** (Netcash or
  StratCol; Stitch for a more modern API). Get quotes from Netcash, Stitch and StratCol.
- **Smartphone customers:**
  - DebiCheck via the banking app (same bureau);
  - or card subscriptions (Payfast credit-card only, or Peach);
  - or Ozow Capitec Pay recurring payments.
- **Deposits and once-off plot payments:** a **payment link** sent by SMS or WhatsApp (Payfast, Ozow or Peach) to a
  provider-hosted page.
- **Pilot scope:** one collections provider and one payment-link provider. Netcash may cover both, so confirm with a
  quote.
- **Integration needs** (none of this exists today):
  - per-organisation encrypted credentials;
  - a per-organisation webhook URL, so the org's secret is known before its signature is checked;
  - merchant-ID and amount checks;
  - one transaction per webhook event, with a unique key per (org, provider, event);
  - a system path for ledger posting.

## 4. Maps and grave location

| Option                                                                                                        | Cost at cemetery scale                                                                   | Satellite / aerial                                   | Custom overlays (drone orthomosaic, polygons) | Offline / low-bandwidth                                         | Fit                                                                   |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------- |
| **Leaflet (or MapLibre) + own drone orthomosaic tiles** (hosted on Cloudflare R2, $0.015/GB, no traffic fees) | ≈ $0–5/mo plus a one-time drone survey                                                   | Own imagery, sharper and more current than satellite | **Full control**                              | Tiles can be cached; a small self-contained bundle per cemetery | **Recommended for plot level**                                        |
| **Mapbox**                                                                                                    | 50,000 web map loads free, then $5 per 1,000; satellite tiles 750,000 free               | Yes                                                  | Yes (GeoJSON layers, raster overlays)         | Limited offline on the web                                      | Good basemap and a fallback                                           |
| **Google Maps Platform**                                                                                      | Dynamic maps 10,000 free, then $7 per 1,000; geocoding 10,000 free, then $5 per 1,000    | Yes                                                  | Overlays possible, more restrictive           | Poor                                                            | Use **only for navigation deep links** (free URL scheme, no API call) |
| **Esri (ArcGIS Location Platform)**                                                                           | 2M basemap tiles free (_Likely_ per month), then $0.15 per 1,000                         | Yes (World Imagery)                                  | Yes                                           | Limited                                                         | Viable satellite basemap                                              |
| **MapTiler**                                                                                                  | Free plan non-commercial; Flex $30/mo for 25k sessions                                   | Yes                                                  | Yes                                           | Self-hosted option                                              | Alternative basemap                                                   |
| **OpenStreetMap public tiles**                                                                                | Free, but best-effort, and access "may be withdrawn at any time" for commercial services | No                                                   | —                                             | —                                                               | **Not for production**                                                |

**Accuracy:**

- **Smartphone GPS:** about 4.9 m under open sky (GPS.gov), worse near trees and walls. Typical graves are 1.2–2.5 m
  wide, so phone GPS **cannot reliably identify an individual plot**.
- **Survey-grade RTK receiver:** about 2.5 cm horizontal.
- **Drone photogrammetry with ground control points:** about 3.5–6 cm horizontal.
- **Conclusion:** plot-level precision needs either an RTK survey or a drone orthomosaic with ground control points,
  with section and grave polygons drawn on it.
- **SA survey cost:** no credible public price, so **quote required**.

**Recommendation:**

1. Commission a drone orthomosaic with ground control points from a SACAA-certified operator.
2. Georeference it and digitise the section and plot polygons once. The admin UI imports GeoJSON or CSV.
3. Store one representative point (lat/lng) plus an optional polygon per grave.
4. Visitors get an in-app map of the cemetery, with a "Navigate to entrance" Google Maps deep link and an on-site plan.
   Turn-by-turn walking directions _inside_ the cemetery need mapped footpaths; defer them.
5. Phone-captured coordinates are acceptable only as **provisional**, flagged "unverified", and must never be shown as
   precise.

## 5. Video storage and delivery (drone footage)

**Assumptions:**

- each video is 3 minutes at 1080p: a 400 MB original plus a 150 MB delivery copy;
- each video is viewed 10 times a year.

| Annual cost (USD / ZAR)                              | 100 videos      | 500 videos       | 1,000 videos     | Notes                                                                             |
| ---------------------------------------------------- | --------------- | ---------------- | ---------------- | --------------------------------------------------------------------------------- |
| **Bunny Stream** (Johannesburg storage and delivery) | $15.60 / R260   | $78.00 / R1,302  | $156.00 / R2,604 | Free encoding; quality-adjusting playback; signed URLs. **Recommended**           |
| **Mux** (before its $20/mo credit)                   | $10.80 / R180   | $54.00 / R901    | $108.00 / R1,802 | Effectively $0 if the credit recurs; signed playback                              |
| Cloudflare Stream                                    | $63.00 / R1,051 | $135.00 / R2,253 | $210.00 / R3,505 | Billed in 1,000-minute blocks                                                     |
| Supabase Storage (list price)                        | $18.56 / R310   | $92.79 / R1,549  | $185.58 / R3,097 | **No transcoding**; raw MP4 only; shares the database project's traffic allowance |
| Cloudflare R2 only                                   | $8.10 / R135    | $47.70 / R796    | $97.20 / R1,622  | No transcoding                                                                    |

**Conclusions:**

- Storage, not viewing, dominates the cost.
- **Never stream video through the Render web service**, where overage traffic is $0.15/GB.
- Keep sensitive footage off public URLs; see the access design in [PROPOSED_ARCHITECTURE.md](PROPOSED_ARCHITECTURE.md).

## 6. Website integration (client's own site)

The client's website platform is **unknown** (not assumed to be WordPress). There are three approaches:

| Approach                                                | What the client's site does                                                                | Proplyst builds                                                                          | Pros                                                             | Cons                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **A. Proplyst-hosted booking page (recommended first)** | Links or buttons to `book.proplyst.co.za/<cemetery>` (or the client's subdomain via CNAME) | Public inventory page, hold, checkout, confirmation, certificate                         | Works with **any** website platform; one secure surface; fastest | Visitors leave the client's site (it can be styled to the client's brand)   |
| B. Embeddable widget (iframe / script)                  | Pastes a snippet                                                                           | Same as A, framed                                                                        | Stays on the client's page                                       | iframe/CSP and cookie limits; harder to make accessible and mobile-friendly |
| C. Public REST API                                      | Client's developer builds the UI                                                           | Read-only inventory API plus hold/checkout endpoints, API keys, CORS allowlist, webhooks | Fully native experience                                          | Needs a developer on the client side; largest security surface              |

**Information needed from the client:**

- website platform and hosting;
- who maintains it;
- whether there is an existing online payment provider;
- domain/DNS control (for a subdomain);
- whether prices shown online must match office prices;
- which inventory may be shown publicly.

All of it is listed in [CLIENT_QUESTIONS.md](CLIENT_QUESTIONS.md).

## 7. Document generation (certificates, statements)

- **No paid service is needed.**
- **Library:** `@react-pdf/renderer` (MIT, confirmed) or `pdf-lib` (MIT, _Likely_) run in the existing Node service.
- **Avoid headless Chromium (Puppeteer)** on the web instance unless it is upgraded to about 2 GB or moved to a
  separate worker.
- **Choice to make:** the system audit lists what generates PDFs today; reuse whichever library is already in the
  dependency tree.
