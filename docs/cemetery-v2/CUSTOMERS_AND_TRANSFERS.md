# Customers, families, consent and rights transfers (migration 192)

Status: built and tested on the disposable stack (`cemetery_customers_transfers.test.sql`). Not deployed.

## What it adds

- **Rights holders** (`cemetery_purchasers`) gain `phone_e164`, `preferred_language` (`en`/`zu`), `preferred_channel` and `date_of_birth`.
- **People** (`cemetery_people`) are family members and contacts linked to a holder, with a free-text relationship.
- **Consent ledger** (`cemetery_consents`) is append-only. Each row records a grant or withdrawal for one purpose (`reminders`, `remembrance`, `birthday`, `marketing`, `surveys`) and channel.
  - The database stamps `recorded_at` (clock time) and `recorded_by`; the client cannot set them.
  - A `seq` identity column orders rows that land in the same transaction.
  - `cemetery_consent_current` and `cemetery_has_consent` read the latest row by `seq`.
- **Rights transfers**:
  - `cemetery_request_transfer` raises a request;
  - `cemetery_decide_transfer` approves or rejects it, and the decider must not be the requester (four-eyes);
  - `cemetery_cancel_transfer` withdraws a pending request.
  - On approval, `cemetery_sales.holder_purchaser_id` changes. A trigger allows this only when the change comes from the latest approved transfer for that sale. The transfer id is passed in the transaction-local GUC `cemetery.transfer_id`.

## Rules not invented

The legal requirements for a transfer (death certificate, executor letter, affidavit) are not encoded. The organisation records its own rules once the owner confirms them. See `ONBOARDING_QUESTIONNAIRE.md`.

## API

- `POST /api/v1/cemetery/purchasers/:id/people`
- `PATCH /api/v1/cemetery/people/:personId`
- `POST /api/v1/cemetery/purchasers/:id/consents`
- `POST /api/v1/cemetery/sales/:id/transfers`
- `POST /api/v1/cemetery/transfers/:transferId`, with `decision` set to `approve`, `reject` or `cancel`

Reads happen in the server-rendered pages under RLS.

Rollback: `supabase/rollback/20260101000192_down.sql`. It refuses to run while data exists.
