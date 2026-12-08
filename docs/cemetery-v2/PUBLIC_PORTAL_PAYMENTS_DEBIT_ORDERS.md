# Public website, customer portal, online payments and debit orders: design and blockers

Status (updated 2026-11-09):

- **Built and tested locally, not deployed:** the provider-independent foundation of sections 1 and 2 — the public website API, the enquiry and reservation-request flow, and holder-portal sign-in with mock code delivery. See `PUBLIC_WEBSITE_AND_PORTAL.md` (migrations 200 and 201).
- **Still NOT IMPLEMENTED:** real code delivery, online checkout (section 3) and debit orders (section 4). They depend on decisions, accounts or approvals that do not exist yet. Only clearly labelled TEST payments exist, and they never touch the ledger. Nothing in sections 3 and 4 may be presented as working.

## 1. Public website API (cemetery's own website)

**Goal:** a cemetery's public website can show published prices and how many graves are available per section, and can submit an enquiry or a burial request for staff to follow up.

**Design:**

- **Opt-in per organisation.** A `cemetery_public_settings` row holds the publish flags (prices, availability counts) and a public key. Everything defaults to off.
- **Read endpoint.** `GET /api/v1/public/cemetery/:publicKey/catalogue` returns only published items from the active price book plus counts per section. It never returns names, grave references of sold graves, or any personal data. The service role calls a definer function that checks the publish flags.
- **Enquiry endpoint.** `POST /api/v1/public/cemetery/:publicKey/enquiries` stores an enquiry (name, contact, message, consent wording shown). Staff follow it up in the app.
  - It is rate-limited per IP and per key, failing closed, like `lib/applyRateLimit.ts`.
  - It has a CAPTCHA.
  - It is an exact-path CSRF exemption in `proxy.ts`, because it is called cross-origin.
  - It never creates a booking or reserves a grave by itself.

**Blocked on the owner:**

- which prices may be published;
- whether availability may be shown;
- the enquiry consent wording (POPIA);
- the website domain.

## 2. Customer (rights-holder) portal

**Goal:** holders see their graves, statements and documents, and update contact details and consent.

**Design:**

- **Sign-in** is a one-time code to the holder's recorded number or e-mail, not a password. The code is hashed and expires after 10 minutes, with 5 attempts allowed.
- **Sessions** are short and scoped to one holder id. All reads go through definer functions keyed to that holder. There is no table access.

**Blocked:**

- a real SMS or WhatsApp provider for the codes (`MESSAGING.md`) — e-mail codes would need the owner's approval to send;
- POPIA review of what a holder may see about the deceased and about co-holders;
- an identity-verification rule for holders with no recorded number.

## 3. Online payments (checkout)

**Goal:** a holder pays an invoice by card or instant EFT, and the payment is recorded as an evidence-backed ledger payment.

**Design** (provider-neutral interface, mirroring `lib/cemetery/messaging/providers.ts`):

```ts
interface CemeteryPaymentProvider {
  name: string;
  createCheckout(input: {
    orgId: string;
    invoiceId: string;
    amountCents: number;
    reference: string;
    returnUrl: string;
  }): Promise<{ redirectUrl: string; providerReference: string }>;
  verifyNotification(
    rawBody: string,
    headers: Headers,
  ): Promise<{ providerReference: string; amountCents: number; paid: boolean } | null>;
}
```

1. **Webhook.** A verified, idempotent notification calls a service-role definer function. It records a ledger payment with `evidence_type = 'provider_reference'` and the provider reference, then allocates it to the invoice. Amounts must match exactly. Duplicates are refused by the existing evidence-uniqueness index.
2. **Gate.** Real checkout stays off unless a `CEMETERY_PAYMENTS_LIVE` style environment gate is set, like the messaging gate.

**Blocked:**

- choice of provider (PayFast, which the app already uses for its own billing, is the obvious candidate);
- the cemetery's own merchant account and credentials;
- the owner's approval to process money;
- an L3 security review of the webhook path.

None of this exists, so no code has been written that could move money.

## 4. Debit orders

**Design:**

- Mandates are recorded per holder: bank, account (masked), amount, day, signed mandate document (verified, `DOCUMENTS.md`).
- Collection files or API runs go through a registered debit-order provider (for example Netcash or PayU) or the bank's own service.
- Each result line is reconciled like a bank statement line (`BANK_RECONCILIATION.md`). Failed collections ("unpaids") reverse nothing automatically; staff follow them up.

**Blocked:**

- a provider contract and credentials;
- the mandate wording (legal);
- the owner's approval to collect money.

The existing manual-EFT path plus statement reconciliation already covers paying by debit order arranged at the holder's own bank.
