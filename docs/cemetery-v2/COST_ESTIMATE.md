# Cemetery V2: cost estimate

Audit date: 2026-11-01. **Status: planning estimate, not a quotation.**

**Basis:**

- Provider prices are from [INTEGRATION_COMPARISON.md](INTEGRATION_COMPARISON.md) (pages fetched 2026-11-01, mostly
  undated). Check them again before quoting the client.
- USD → ZAR at **R16.69** (derived from European Central Bank reference rates dated 2026-10-30).
- **All amounts exclude VAT.**
- Development effort is from [IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md).
- **The day rate is the owner's to set.** This document shows three illustrative rates, which are assumptions, not
  recommendations.

**Labels:**

| Label            | Meaning                                                        |
| ---------------- | -------------------------------------------------------------- |
| _Verified_       | A published price fetched this session                         |
| _Likely_         | Secondary source                                               |
| _Assumption_     | Chosen to make the model work. The client's answers replace it |
| _Quote required_ | No public price; no figure invented                            |

---

## 1. One-time costs

### 1.1 Development and integration (Proplyst)

| Scope              | Developer-days | @ R4,000/dd               | @ R6,000/dd               | @ R8,000/dd               |
| ------------------ | -------------- | ------------------------- | ------------------------- | ------------------------- |
| Fastest safe pilot | 56–78          | R224,000–R312,000         | R336,000–R468,000         | R448,000–R624,000         |
| Phase 0            | 12–19          | R48,000–R76,000           | R72,000–R114,000          | R96,000–R152,000          |
| Phase 1            | 91–126         | R364,000–R504,000         | R546,000–R756,000         | R728,000–R1,008,000       |
| Phase 2            | 59–87          | R236,000–R348,000         | R354,000–R522,000         | R472,000–R696,000         |
| Phase 3            | 47–71          | R188,000–R284,000         | R282,000–R426,000         | R376,000–R568,000         |
| Phase 4            | 42–61          | R168,000–R244,000         | R252,000–R366,000         | R336,000–R488,000         |
| **All phases**     | **251–364**    | **R1,004,000–R1,456,000** | **R1,506,000–R2,184,000** | **R2,008,000–R2,912,000** |

_Assumption:_ R4,000 / R6,000 / R8,000 per developer-day are illustrative only.

The pilot overlaps Phases 0 and 1, so don't add it to the phase totals.

**Check:** the phase rows sum to the "All phases" row at each rate. For example, at R6,000: 72,000 + 546,000 +
354,000 + 282,000 + 252,000 = R1,506,000. And 114,000 + 756,000 + 522,000 + 426,000 + 366,000 = R2,184,000.

**No contingency is included.** For fixed-price proposals, consider adding 15–25% for the unknowns named in the
roadmap. That is an assumption, not a measured figure.

### 1.2 One-time third-party costs (paid by the cemetery unless stated)

| Item                                                                          | Cost                                                    | Source / status                             |
| ----------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------- |
| Legal review (certificates, terms, consent wording, operator agreement)       | Quote required                                          | Client's attorney                           |
| Drone orthomosaic with ground control points (SACAA-certified operator)       | Quote required                                          | No credible SA public price found           |
| SMS short code (only if two-way is wanted)                                    | R2,850 setup (Panacea)                                  | _Verified_, undated                         |
| Debit-order bureau setup                                                      | R349 (Direct Debit) / quote (Netcash, Stitch, StratCol) | _Verified_ but possibly stale / quote       |
| National Consumer Commission direct-marketer registration (only if marketing) | R2,574                                                  | _Secondary_ (ENS via Legal500, 29 Apr 2026) |
| WhatsApp Business account / BSP onboarding (Phase 3)                          | Meta: no setup fee (_Likely_); BSP: quote               | —                                           |
| Data clean-up of the client's existing records                                | Client staff time                                       | _Assumption_                                |

---

## 2. Model assumptions (small, medium, large cemetery)

Every row is an _Assumption_, to be replaced by the client's answers in CLIENT_QUESTIONS.

| Driver                                                                            | Small           | Medium | Large  |
| --------------------------------------------------------------------------------- | --------------- | ------ | ------ |
| Graves                                                                            | 2,000           | 8,000  | 25,000 |
| Maintenance billing accounts                                                      | 500             | 2,500  | 10,000 |
| Average maintenance fee per account per month                                     | R150            | R150   | R150   |
| Grave sales per month                                                             | 15              | 50     | 150    |
| Burials per month                                                                 | 10              | 40     | 150    |
| Marketing-consented contacts (30% of accounts)                                    | 150             | 750    | 3,000  |
| Share of messages sent by SMS (rest WhatsApp)                                     | 60%             | 60%    | 60%    |
| Average SMS parts per message                                                     | 1.3             | 1.3    | 1.3    |
| Videos stored (cumulative)                                                        | 100             | 500    | 1,000  |
| Accounts paying by DebiCheck / card or payment link / manual                      | 60% / 20% / 20% | same   | same   |
| Online deposits per month (Phase 3; 30% of sales, R5,000 deposit, instant EFT 2%) | 5               | 15     | 45     |

**Messages per month:**

- Transactional = 2.1 × accounts + 7 × burials + 3 × sales. Per account each month: invoice notice 1, receipt 0.7,
  arrears 0.2 × 2 reminders.
- Burials: confirmations and reminders to family and funeral director 4, change 1, document request 1, feedback 1.
- Sales: confirmation, certificate link, receipt.
- Plus one marketing message per consented contact per month.

| Messages per month | Small | Medium | Large  |
| ------------------ | ----- | ------ | ------ |
| Transactional      | 1,165 | 5,680  | 22,500 |
| Marketing          | 150   | 750    | 3,000  |

## 3. Monthly usage-based costs

### 3.1 Messaging (paid by the cemetery on its own accounts, the recommended option A)

|                                                                    | Small      | Medium       | Large          |
| ------------------------------------------------------------------ | ---------- | ------------ | -------------- |
| SMS messages (60%)                                                 | 789        | 3,858        | 15,300         |
| SMS parts (× 1.3)                                                  | 1,026      | 5,015        | 19,890         |
| Price per part (WinSMS published tiers, _Verified_)                | R0.29      | R0.24        | R0.22          |
| **SMS cost**                                                       | **R298**   | **R1,204**   | **R4,376**     |
| WhatsApp utility (40% of transactional) × R0.16                    | 466 → R75  | 2,272 → R364 | 9,000 → R1,440 |
| WhatsApp marketing (40% of marketing) × R0.63                      | 60 → R38   | 300 → R189   | 1,200 → R756   |
| **WhatsApp cost** (_Likely_: BSP and press figures for 1 Oct 2026) | **R112**   | **R553**     | **R2,196**     |
| **Messaging total**                                                | **≈ R410** | **≈ R1,756** | **≈ R6,572**   |
| Check: cost per billing account                                    | R0.82      | R0.70        | R0.66          |

**Notes:**

- WhatsApp service replies beyond 1,000 a month per number cost about R0.16 each from 1 Oct 2026. They are not
  modelled (depends on inbound volume).
- **Sending everything by SMS instead of WhatsApp** (no smartphone users):
  - Small: 1,315 × 1.3 = 1,710 parts × R0.29 = **R496**
  - Medium: 6,430 × 1.3 = 8,359 × R0.24 = **R2,006**
  - Large: 25,500 × 1.3 = 33,150 parts × R0.22 = **R7,293**. WinSMS doesn't publish a 25k–50k tier, so its
    10k–25k price is used.
- **Tier gaps:** WinSMS publishes no 1,000–2,499 tier, so the small scenarios (1,026 and 1,710 parts) use the 1–999
  price of R0.29 as an upper bound.

### 3.2 Payment processing and collections (paid by the cemetery; deducted from its own settlements)

|                                                                       | Small           | Medium           | Large              | Source                                                                                           |
| --------------------------------------------------------------------- | --------------- | ---------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| DebiCheck debits per month                                            | 300             | 1,500            | 6,000              | _Assumption_ (60%)                                                                               |
| DebiCheck bureau (Direct Debit: R1,079/mo + R5.75/debit)              | R2,804          | R9,704           | R35,579            | _Verified_, possibly stale. Netcash / Stitch / StratCol quote required; large volumes negotiable |
| Card or link payments (20%) at Payfast card 3.2% + R2 on R150 = R6.80 | 100 → R680      | 500 → R3,400     | 2,000 → R13,600    | _Verified_, undated (instant EFT at 2% would be R3 each)                                         |
| Online deposits (Phase 3) at instant EFT 2% of R5,000 = R100          | R500            | R1,500           | R4,500             | _Verified_ rate; volumes _Assumption_                                                            |
| **Collections total**                                                 | **≈ R3,984**    | **≈ R14,604**    | **≈ R53,679**      | —                                                                                                |
| As % of maintenance billed (accounts × R150)                          | 5.3% of R75,000 | 3.9% of R375,000 | 3.6% of R1,500,000 | Derived                                                                                          |

**Note:** the deposit fees relate to sales income, not maintenance, so the percentage is slightly overstated.

### 3.3 Video storage and delivery (Bunny Stream; 3-minute 1080p videos, each viewed 10 times a year)

|             | Small (100) | Medium (500) | Large (1,000) |
| ----------- | ----------- | ------------ | ------------- |
| Annual      | R260        | R1,302       | R2,604        |
| **Monthly** | **≈ R22**   | **≈ R109**   | **≈ R217**    |

Alternatives (annual, 100 / 500 / 1,000 videos):

- Mux: R180 / R901 / R1,802, or $0 if the $20 monthly credit recurs.
- Cloudflare Stream: R1,051 / R2,253 / R3,505.
- Detail in INTEGRATION_COMPARISON §5.

### 3.4 Maps and geocoding

|                                                                     | Small                        | Medium        | Large         |
| ------------------------------------------------------------------- | ---------------------------- | ------------- | ------------- |
| Map views (_Assumption_)                                            | < 5,000 / mo                 | < 20,000 / mo | < 50,000 / mo |
| Mapbox basemap (50,000 web map loads free)                          | R0                           | R0            | R0            |
| Own orthomosaic tiles on Cloudflare R2 ($0.015/GB, no traffic fees) | ≈ R0–R85                     | ≈ R0–R85      | ≈ R0–R85      |
| Google Maps navigation deep links                                   | R0 (URL scheme, no API call) | R0            | R0            |

Geocoding is not needed for graves; coordinates come from the survey.

## 4. Monthly fixed costs

| Item                                                                                                      | Small                      | Medium             | Large                 | Paid by                             | Status                                                 |
| --------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------ | --------------------- | ----------------------------------- | ------------------------------------------------------ |
| Proplyst baseline hosting (Supabase Pro $25 + Render Pro workspace $25 + Standard web service $25 + cron) | Already paid ≈ R1,280      | same               | same                  | Proplyst                            | _Verified_ / _Likely_ (Render page partly third-party) |
| **Incremental:** extra Render cron jobs (outbox, cemetery daily), billed per second, minimum $1 each      | ≈ R35                      | ≈ R35              | ≈ R35–R100            | Proplyst                            | _Verified_ minimum                                     |
| **Incremental:** Supabase compute upgrade                                                                 | R0 (Micro)                 | ≈ R83 (Small, +$5) | ≈ R835 (Medium, +$50) | Proplyst                            | _Likely_. Actual need depends on load testing          |
| Error tracking / uptime monitor                                                                           | Unknown (free tiers exist) | Unknown            | Unknown               | Proplyst                            | Not researched                                         |
| Two-way SMS short code (optional)                                                                         | R855                       | R855               | R855                  | Cemetery                            | _Verified_ (Panacea), undated                          |
| DebiCheck bureau fixed fee                                                                                | Included in §3.2           | Included           | Included              | Cemetery                            | —                                                      |
| NCC registry renewal (R1,930.50/yr) + list cleaning (R0.12 per entry per month)                           | ≈ R161 + R18               | ≈ R161 + R90       | ≈ R161 + R360         | Cemetery                            | _Secondary_; only if marketing                         |
| Support and maintenance (_Assumption_: 1 / 2 / 4 dd per month)                                            | 1 dd                       | 2 dd               | 4 dd                  | Proplyst (recover via subscription) | _Assumption_                                           |

## 5. Summary per month (excl. VAT)

|                                                                 | Small          | Medium          | Large               |
| --------------------------------------------------------------- | -------------- | --------------- | ------------------- |
| **Paid directly by the cemetery:** messaging                    | R410           | R1,756          | R6,572              |
| **Paid directly by the cemetery:** collections and payment fees | R3,984         | R14,604         | R53,679             |
| **Paid directly by the cemetery:** NCC registry (if marketing)  | R179           | R251            | R521                |
| **Paid directly by the cemetery:** optional short code          | (R855)         | (R855)          | (R855)              |
| **Cemetery subtotal** (excl. short code)                        | **≈ R4,573**   | **≈ R16,611**   | **≈ R60,772**       |
| **Absorbed by Proplyst:** incremental hosting (cron + compute)  | ≈ R35          | ≈ R118          | ≈ R870–R935         |
| **Absorbed by Proplyst:** video (if Proplyst hosts it)          | R22            | R109            | R217                |
| **Absorbed by Proplyst:** maps                                  | R0–R85         | R0–R85          | R0–R85              |
| **Absorbed by Proplyst:** support                               | 1 dd           | 2 dd            | 4 dd                |
| **Proplyst infrastructure subtotal** (excl. support)            | **≈ R57–R142** | **≈ R227–R312** | **≈ R1,087–R1,237** |

**Check** (Medium cemetery subtotal): 1,756 + 14,604 + 251 = R16,611. Proplyst medium: 118 + 109 + 0 = R227, up to
R312 with maps.

**Reading the numbers:**

- **Collection fees dominate the cemetery's running costs:** about 3.6–5.3% of maintenance billed. Messaging is about
  10–12% of the collection cost (small R410 vs R3,984; medium R1,756 vs R14,604; large R6,572 vs R53,679).
  Negotiating the debit-order bureau price matters far more than which SMS gateway is chosen.
- **Proplyst's own incremental infrastructure cost is small:** under about R1,250 a month even at large scale. The
  real ongoing cost to Proplyst is **support time**, plus any messaging Proplyst pays for if the owner picks a
  platform account (option B).
- **The cemetery pays every provider directly,** as the brief prefers (Proplyst holds no funds).

## 6. What would change these numbers most

| Change                                                                    | Effect                                                                                    |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A different debit-order bureau price (Netcash / Stitch / StratCol quotes) | Largest single effect on the cemetery's monthly cost                                      |
| Real share of basic-phone users                                           | Shifts cost from WhatsApp (≈R0.16) to SMS (≈R0.22–R0.29 per part, more for long messages) |
| Message length (Unicode or more than 160 characters)                      | Each extra part adds a full SMS charge                                                    |
| Two-way SMS                                                               | +R855–R2,500 per month fixed                                                              |
| WhatsApp marketing volume                                                 | R0.63 per message; the most expensive message type                                        |
| Exchange rate                                                             | USD-priced items (WhatsApp, video, hosting) move with the rand                            |
| Day rate and scope chosen                                                 | One-time development cost (§1.1)                                                          |
