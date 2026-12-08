# WhatsApp / SMS messaging and the assistant (migration 197)

Status: the database layer, outbox and assistant are built and tested on the disposable stack (`cemetery_messaging.test.sql`, 35 tests). **No real provider is connected and no real message has been sent.** Not deployed.

## Database

- **Settings.** Per-organisation `cemetery_messaging_settings` hold the sender IDs and the _names_ of the secrets that hold provider credentials. A name must match `^CEMETERY_MSG_…`. Secrets themselves are never stored in the database.
- **Enqueue.** `cemetery_enqueue_message` enforces:
  - the address must belong to the named holder or person (or to the conversation);
  - consent for non-transactional purposes, recorded in the consent ledger (`CUSTOMERS_AND_TRANSFERS.md`);
  - STOP blocks;
  - quiet hours.
- **Claim.** `cemetery_claim_outbox` takes messages with `FOR UPDATE SKIP LOCKED` and a lease. At claim time it re-checks blocks and consent, and marks a message `blocked` instead of sending it.
- **Send results.** `cemetery_record_send_result` handles retries with backoff. A message becomes `failed` after 5 attempts.
- **Inbound.** `cemetery_record_inbound` is idempotent per provider message id.
  - STOP blocks the address, blocks its queued messages and withdraws its consents.
  - START or UNSTOP lifts the block. A plain YES does not.
- Messages and conversations are immutable once recorded, apart from status transitions.

## App

- **Providers.** `lib/cemetery/messaging/providers.ts`. Mock by default; real adapters since 2026-11-19 (see "Provider adapters and test mode" below). Live sending needs `CEMETERY_MESSAGING_LIVE=true`, which is not set anywhere.
- **Assistant.** `lib/cemetery/messaging/assistant.ts` is deterministic: no LLM. It handles English and isiZulu, and every fact it states comes from a database tool call:
  - prices;
  - availability;
  - balances;
  - grave references;
  - booking status.
  - Anything else is handed to staff.
  - The isiZulu wording needs review by a native speaker before any real use.
- **Webhooks.** `/api/v1/webhooks/cemetery/{whatsapp,sms}` verify signatures with `webhookAuth.ts`: the Meta signature for WhatsApp, and an HMAC-SHA256 relay header for SMS. Both fail closed when no secret is configured.
- **Jobs.** `/api/v1/system/cemetery-outbox` drains the outbox, and the daily job runs reminders. The cron entry on Render is not configured.

## Provider adapters and test mode (2026-11-19)

**Modes**

There are three modes. The server environment sets the mode; nothing in the database or a request can change it.

| Mode          | Set by                                  | What happens                                                                                                                                                              |
| ------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Off (default) | nothing set                             | Only the mock sends. It delivers nothing. Real providers are refused without being contacted.                                                                             |
| Provider test | `CEMETERY_MESSAGING_PROVIDER_TEST=true` | Real provider APIs in their test environments, **only** to approved test recipients (`CEMETERY_TEST_RECIPIENTS`, a comma-separated list of numbers and e-mail addresses). |
| Live          | `CEMETERY_MESSAGING_LIVE=true`          | Real sending. Needs the owner's explicit approval. Not set anywhere.                                                                                                      |

**Providers**

- **SMSPortal (SMS)**
  - Request: `POST https://rest.smsportal.com/v3/BulkMessages`, with Basic authentication using `ClientID:APISecret`.
  - In provider-test mode the adapter sends `sendOptions.testMode = true`. SMSPortal then validates the request,
    delivers nothing and charges nothing.
  - Contract checked against docs.smsportal.com on 2026-11-19.
- **Meta WhatsApp Cloud API**
  - Uses the organisation's own phone-number id. Free text is accepted only inside the 24-hour customer-service
    window; outside it, Meta refuses with code 131047.
  - Approved templates for cemetery messages are **not built yet**.
  - Meta has no dry-run flag. In provider-test mode, use a Meta _test_ phone number: messages do reach the
    allow-listed handsets.
- **E-mail:** the platform provider (Resend when configured, otherwise its mock). Allow-listed in provider-test mode.
- **Clickatell and BulkSMS:** refused in every mode, because their current API contracts were not confirmed from
  official documentation.

**Credentials**

- Credentials are server secrets named in the settings: `sms_secret_ref` and `whatsapp_secret_ref`. Names must start
  with `CEMETERY_MSG_`. For SMSPortal the value is `ClientID:APISecret`.
- The database stores only the secret's name, never its value.
- Provider error text is redacted before it is stored.

**Handling failures**

- 401 and 403 responses, provider refusals, faults and the 24-hour-window refusal are final.
- 429 and 5xx responses, network errors and timeouts (10 s) are retried by the outbox.

**Tests**

`lib/cemetery/__tests__/messagingProviders.test.ts` uses a fake `fetch`, so nothing leaves the machine. It covers:

- request shape, credentials, test mode and the allow-list;
- error mapping and redaction;
- refusal of the unverified providers.

**To run a real provider test** (needs the cemetery client's own accounts):

1. Create the SMSPortal account and its API credentials.
2. For WhatsApp, create the Meta app and test number, and approve the test handsets in Meta.
3. Store the credentials as server secrets: `CEMETERY_MSG_SMS` and `CEMETERY_MSG_WHATSAPP`.
4. Select the providers and secret names in Messages settings.
5. Set `CEMETERY_MESSAGING_PROVIDER_TEST=true` and `CEMETERY_TEST_RECIPIENTS`.

## Blocked

- **WhatsApp:**
  - needs the cemetery client's Meta WhatsApp Business account, a test number, then an approved sender number;
  - needs approved message templates for messages outside the 24-hour window. The template adapter is not built.
- **SMS:** needs the cemetery client's SMSPortal account (or another provider, after its API is verified) and credentials.
- **LLM vendor:** needs a vendor choice, a data-processing agreement and POPIA review.
- **Live verification:** none has been done.

Rollback: `supabase/rollback/20260101000197_down.sql`.

## Assistant v2: verification, quotes, maintenance, enquiries, metered AI routing (migration 206, 2026-11-18)

- **Facts only from tools.** Each message becomes one intent (prices, quote, dates, balance, graves, maintenance,
  verify, book, enquiry, handover, menu). The reply is a reviewed template filled from database tools.
- **What it can create:** booking requests and enquiries. It cannot confirm a burial, approve a refund or transfer,
  or change records.
- **Bookings by message are always requests**, even when the cemetery uses automatic scheduling for its website.
- **Verification before account details.** Balance, graves and the customer's own maintenance charges are shared
  only after verification:
  - the customer writes from the number on record **and** names a grave they hold (`VERIFY A-012`);
  - verification lasts 30 minutes;
  - five wrong answers lock it for 24 hours.
    A number match alone is no longer enough.
    Verification also ends as soon as the customer's number on record changes (migration 208).
- **Quotes** come line by line from the active price list. Each is labelled an estimate; staff issue the formal
  quotation.
- **Maintenance** answers give the published standard amount. A verified customer also sees their own charges.
- **Enquiries** (`ENQUIRY ...`) join the website enquiry queue with source `whatsapp`/`sms`, limited to three per
  number per day.
- **Languages.** `cemetery_languages` replaces the hard-coded en/zu checks. Adding a language means:
  1. add a row;
  2. add a catalogue in `lib/cemetery/messaging/assistant.ts`;
  3. have a native speaker review it.
     isiZulu is flagged `needs_native_review`.
- **AI mode (`assistant_mode = 'ai'`, off by default).** A model may only choose the intent; its output is strictly
  validated.
  - Every call goes through `meteredAiCall` (`docs/AI_COST_CONTROL.md`).
  - If the call is refused, fails, or returns invalid output, the keyword router answers instead.
  - The model sees only the customer's own recent messages, never assistant replies or records.
  - Only a mock provider exists. A real model needs the operator's vendor and POPIA (offshore processing) approval,
    plus an API key.
- **Messaging stays off by default.** Real adapters exist (2026-11-19) but run only in provider-test mode to approved test recipients, or in live mode, which is not enabled.
