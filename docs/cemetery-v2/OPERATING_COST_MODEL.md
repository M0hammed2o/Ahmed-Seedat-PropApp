# Cemetery product: monthly operating cost and profit model (one cemetery, about 1,200 plots)

**Date:** 2026-11-08. **Currency:** ZAR, all amounts **excluding VAT**. **Purpose:** test the owner's targets: at least
**R5,000 monthly operating profit per cemetery** after actual operating expenses, a support allowance and a contingency
reserve, against a working subscription of about **R8,000 a month**. No upfront fee is assumed.

**Labels:**

- _Verified_ = checked this session.
- _Prior_ = from COST_ESTIMATE.md / INTEGRATION_COMPARISON.md (provider pages fetched 2026-11-01, mostly undated).
- _Assumption_ = chosen to make the model work; the client's answers replace it.

## 1. Who pays what

| Cost                                          | Paid by                                                               | Why                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------- |
| WhatsApp (Meta) fees                          | **Cemetery**, on its own WhatsApp Business account                    | Separate accounts per operator (requirement); no Proplyst liability |
| SMS                                           | **Cemetery**, on its own provider account (or passed through at cost) | Same reason                                                         |
| Card, payment-link, debit-order and bank fees | **Cemetery**, deducted from its own settlements                       | Proplyst holds no funds                                             |
| Attorney, surveyor and drone work             | **Cemetery**                                                          | Its legal documents and its land                                    |
| Hosting, database, storage, monitoring, maps  | **Proplyst**                                                          | Platform costs                                                      |
| AI model usage                                | **Proplyst** (default below) or passed through                        | Decision for the owner (§4)                                         |
| Support time, development time                | **Proplyst** (time, not cash)                                         | Shown separately as opportunity cost                                |

## 2. Cemetery's own usage costs (for the client conversation; not Proplyst expenses)

| Monthly                                                                            | Low            | Expected       | High            | Basis                                                     |
| ---------------------------------------------------------------------------------- | -------------- | -------------- | --------------- | --------------------------------------------------------- |
| SMS (60% of messages × 1.3 parts × R0.29)                                          | R80            | R207           | R412            | _Prior_ prices; 352 / 914 / 1,821 messages (_Assumption_) |
| WhatsApp utility templates (40% × R0.16)                                           | R23            | R59            | R117            | _Prior_, Meta rates from 1 Oct 2026 (_Likely_)            |
| Two-way SMS short code (optional)                                                  | R855           | R855           | R855            | _Prior_ (Panacea)                                         |
| Debit-order bureau, only if used (R1,079 + R5.75 per debit; 90 / 240 / 480 debits) | R1,597         | R2,459         | R3,839          | _Prior_, possibly stale                                   |
| Maintenance billing at R150 per grave, if adopted (150 / 400 / 800 accounts)       | billed R22,500 | billed R60,000 | billed R120,000 | _Assumption_ (client question A12)                        |

## 3. Proplyst's monthly costs per cemetery

| Line                                                                                                        | Low      | Expected | High       | Type                              | Basis                                                                               |
| ----------------------------------------------------------------------------------------------------------- | -------- | -------- | ---------- | --------------------------------- | ----------------------------------------------------------------------------------- |
| Existing shared infrastructure (Supabase Pro, Render), allocated share                                      | R100     | R200     | R300       | Cash (allocated, not incremental) | _Prior_: about R1,280/month total; the share depends on tenant count (_Assumption_) |
| Incremental hosting and database (cron, compute)                                                            | R35      | R80      | R150       | Cash                              | _Prior_                                                                             |
| Storage and backup verification (off-site export, restore drills)                                           | R0       | R85      | R400       | Cash                              | _Assumption_ (Supabase backup/PITR plan not checked: _Unknown_)                     |
| Maps (Mapbox free tier; own tiles on R2)                                                                    | R0       | R0       | R85        | Cash                              | _Prior_                                                                             |
| Monitoring (self-hosted error table, GitHub uptime)                                                         | R0       | R0       | R0         | Cash                              | Phase 0 design                                                                      |
| AI assistant (100 / 300 / 800 conversations; Haiku 5.5 ≈ R0.08, Sonnet 5.5 ≈ R1.50, ×2 uncertainty at high) | R8       | R450     | R2,400     | Cash (USD)                        | Anthropic prices cached 2026-10-06; token use _Assumption_                          |
| **Cash costs subtotal**                                                                                     | **R143** | **R815** | **R3,335** |                                   |                                                                                     |
| Support time (4 / 8 / 16 hours a month at R500/h internal value)                                            | R2,000   | R4,000   | R8,000     | **Time (opportunity cost)**       | _Assumption_; R500/h = R4,000 per 8-hour day                                        |
| Contingency reserve (15% of cash + support)                                                                 | R321     | R722     | R1,700     | Reserve                           | _Assumption_                                                                        |

## 4. Subscription needed for R5,000 operating profit

**Required subscription** = cash costs + support allowance + contingency + R5,000.

|                                          | Low    | **Expected** | High    |
| ---------------------------------------- | ------ | ------------ | ------- |
| AI cost absorbed by Proplyst             | R7,464 | **R10,537**  | R18,035 |
| AI passed through to the cemetery        | R7,455 | **R10,020**  | R15,275 |
| Operating profit at R8,000 (AI absorbed) | R5,536 | **R2,463**   | −R5,035 |

**Check (expected, second method):** 1.15 × (815 + 4,000) = 5,537 + 5,000 = R10,537.

**Reading it:**

- R8,000 meets the R5,000 target only when support stays low.
- The **flip threshold** is about **4.5 support hours a month** with AI passed through, or **3.6 hours** with AI absorbed
  (expected cash costs; R500/h; 15% contingency). Above that, R8,000 is not enough.
- **Support time is the load-bearing number,** not infrastructure:
  - at R300/h instead of R500/h, the expected requirement is R8,697;
  - at 16 h/month it is R15,275–R18,035.
- **A workable package at R8,000:**
  - AI, messaging and payment usage passed through or on the cemetery's own accounts;
  - **up to 4 support hours a month included**, extra hours billed;
  - this needs R7,720, which leaves about R280 of headroom.

## 5. Tax (shown separately, as requested)

- At a company income-tax rate of 27% (_Likely_ current SA rate; confirm with the accountant), **R5,000 after tax**
  needs R6,849 before tax.
- The expected requirement then becomes about **R12,386** a month (AI absorbed).
- **VAT:** whether Proplyst charges VAT on the subscription depends on its own VAT registration (_Unknown_). All
  figures here exclude VAT.

## 6. One-time costs per cemetery

| Item                                                           | Hours / cost                                   | Type          |
| -------------------------------------------------------------- | ---------------------------------------------- | ------------- |
| Onboarding: configuration, import, branding, training          | 24–48 h (3–6 days) → R12,000–R24,000 at R500/h | Time          |
| Attorney review of grave-rights wording, terms, privacy notice | Quote required                                 | Cemetery cash |
| Survey or drone mapping (only if GPS wanted)                   | Quote required                                 | Cemetery cash |
| SMS short code setup (optional)                                | R2,850 (_Prior_)                               | Cemetery cash |

## 7. Development investment recovery (separate from operating profit)

- **Time:** go-live slices 2–10 are 78–115 dd, which is 624–920 hours. At R500/h that is **R312k–R460k** of
  opportunity cost. It is not cash.
- **At R5,000 profit a month per cemetery,** recovery takes 62–92 cemetery-months:
  - about 5–8 years with one cemetery;
  - 12–18 months with five.
- **The product is only economically sound if it is sold to several cemeteries.** Each later cemetery needs onboarding
  time, not new development.

## 8. What would change these numbers most

1. Real support hours per month: measure them for the first 3 months.
2. Whether AI usage is passed through or capped, and isiZulu token efficiency (measure with the token counter in the
   pilot).
3. Shared-infrastructure allocation as tenants grow (it falls per tenant).
4. Exchange rate (USD-priced hosting and AI).
