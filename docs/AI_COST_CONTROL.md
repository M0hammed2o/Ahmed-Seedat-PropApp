# AI usage and cost control

Migration 204, app layer `apps/admin/lib/ai/costControl.ts`, written 2026-11-18. This is a platform feature for
every organisation, not only the cemetery module.

## Rules

- **Every model call goes through `meteredAiCall()`.**
  1. The database decides first (`ai_reserve_call`).
  2. The call runs with the organisation's output-token cap.
  3. The provider's reported usage is recorded at the model's price (`ai_record_usage`), including cache read and
     cache write tokens.
  4. Failed calls are recorded too.
- **Deny by default.** An organisation without a budget row, or with AI switched off, cannot call a model.
- **Budgets are NextGen's platform settings.** Each has:
  - a monthly fair-use allowance;
  - an optional hard limit;
  - per-minute and per-day request limits;
  - a per-request output-token cap.

  They are deliberately separate from the subscription price: the R5,000–R5,500 subscription is never used as the
  technical AI budget.

- **Alerts at 80% and 100%** of the allowance, once per organisation per month. They are e-mailed to `AI_ALERT_EMAIL`
  when an e-mail provider is configured.
- **Calls stop at the hard limit**, or at the allowance when no hard limit is set.
- **Rate limiting and abuse prevention.**
  - Per-minute and per-day limits apply per organisation.
  - Refused attempts are recorded (status `blocked`).
  - A `request_ref` makes recording idempotent.
- **Prices** live in `ai_model_prices` (US$ per million tokens: input, output, cache read, cache write).
- **Exchange rate** is in `ai_cost_settings.usd_to_zar`: 16.69, ECB reference rate of 2026-10-30. Update it when
  invoicing. A model without a price cannot be recorded (`ai_unpriced_model`), and the assistant cannot be switched to
  AI mode with an unpriced model.
- **Admin view:** Platform Admin → AI usage. It shows spend, allowance, limit, % used, calls, refusals and tokens per
  organisation; lets you set limits (super_admin, audited); and shows the price table.

## Known limits

- **Calls in flight are reserved (migration 208).** `ai_reserve_call(org, feature, model, request_ref)` takes a
  per-organisation lock. It counts settled calls plus reservations younger than 10 minutes against the rate limits,
  and against the hard limit it counts spend so far, plus the in-flight estimates, plus this call's estimate.
  - Estimate: 4,000 input tokens plus the full output cap, at the model's price.
  - `ai_record_usage` settles the reservation under the same `request_ref`.
  - A model without an active price is refused before the call, so a call can never run unrecorded.
- **The month is the South African calendar month** (from 00:00 SAST on the 1st).
- **No real provider is wired.** Choosing a model vendor and sending customer messages to it (offshore processing of
  personal information) needs the operator's written approval and an API key. A real provider would use the official
  Anthropic SDK (`@anthropic-ai/sdk`).

## Estimated operating cost of the cemetery client assistant

What the model does: it only chooses an intent and returns a short JSON. It never writes the reply.

Per call:

- **Input:** about 150 tokens of instructions, up to about 375 tokens of the customer's earlier messages, and the new
  message. Assume **≈650 input tokens** at the upper end.
- **Output:** **≈40 tokens**.

Prices are from Anthropic's published list as cached 2026-11-03. **Re-check before go-live.**

| Model             | US$/M in | US$/M out | Per call (US$) | Per call (R at 16.69) |
| ----------------- | -------- | --------- | -------------- | --------------------- |
| claude-haiku-5-5  | 0.10     | 0.50      | 0.000085       | R0.0014               |
| claude-sonnet-5-5 | 2        | 10        | 0.0017         | R0.028                |
| claude-opus-5-5   | 4        | 20        | 0.0034         | R0.057                |

Per call = (650 × input price + 40 × output price) / 1,000,000.

Monthly volume is an **assumption**. The client has not given message volumes:

- low: 300 conversations × 5 messages = 1,500 calls;
- high: 1,000 conversations × 6 messages = 6,000 calls.

| Model             | 1,500 calls | 6,000 calls |
| ----------------- | ----------- | ----------- |
| claude-haiku-5-5  | ≈R2         | ≈R9         |
| claude-sonnet-5-5 | ≈R43        | ≈R170       |
| claude-opus-5-5   | ≈R85        | ≈R340       |

**Today the actual AI cost is R0.** The assistant runs in rules mode or with the mock provider, and no model is
called.

**Suggested starting budget** (NextGen's decision, not set anywhere): a R250 allowance and a R400 hard limit per month,
with 20 requests a minute. That covers the high-volume case on Sonnet with headroom. Review it after the first month
of real ledger data.

**Not included:** SMS, WhatsApp (Meta), e-mail, FNB and payment-processing fees. Under the agreed commercial terms the
client pays these directly. Their rates depend on the client's provider contracts and are not known here.
