# FNB banking integration: what to ask your business banker

For the cemetery client management, to take to the FNB business banker. Prepared 2026-11-19.

Nothing here moves money. Every option below needs the cemetery client's FNB agreement, the cemetery client's own credentials, and a separate
written approval before it is switched on.

## What the system already does without FNB involvement

- **Statement import:** staff export a statement from FNB Online Banking (CSV or OFX) and upload it.
  - The system suggests which customer and invoice each deposit belongs to, using the invoice number or grave
    reference in the payment reference.
  - A second staff member confirms each match. The person who uploaded the file cannot confirm it.
  - The same file cannot be imported twice, and overlapping statements add no duplicate lines.
- **Payment references:** matching works best when customers pay with their invoice number or grave reference.
  The cemetery client should ask customers to do this on invoices, statements and the website, whichever bank option is chosen.

This works today with any FNB business account. The options below only reduce the manual export and upload.

## What we would like from FNB, in order of preference

1. **Automatic transaction history (read only).** FNB's integration catalogue lists an _API Transaction History_
   product (deposits and withdrawals for a period). With it, the system collects new deposits daily, with no file
   export. Matching and second-person confirmation stay exactly as they are now.
2. **If an API is not available:** a scheduled statement file (host-to-host or similar) in CSV or OFX, delivered daily.
3. **Later, only with separate approval: collections (debit orders).** FNB lists _DebiCheck_ and EFT collections. This
   would let customers who agree pay the R150 monthly maintenance by debit order. It needs a mandate process, legal
   wording and the cemetery client's explicit approval. It is not part of the pilot.

We are **not** asking for any ability to make payments out of the cemetery client's account.

## Questions for the banker

**Transaction history (option 1)**

1. Is _API Transaction History_ available for our account type, and what is the application process?
2. What does it cost (once-off and monthly)?
3. Which authentication method is used (certificates, OAuth, IP allow-listing)? Who at the cemetery client holds the credentials?
4. How quickly do deposits appear (same day, next day)? Is the payer's reference included exactly as the payer typed
   it?
5. Is there a test (sandbox) environment with sample data, so the connection can be proven before using the real
   account?
6. Can the access be limited to **read only**, with no payment capability?
7. What are the technical documents and the integration agreement we would sign?

**Statement files (option 2)**

8. Can FNB deliver a daily statement file automatically? In which formats (CSV, OFX, other) and by which method?

**Collections (option 3, for later)**

9. What is needed to offer DebiCheck or EFT debit orders for a R150 monthly amount? What does each collection cost,
   and what does a failed (unpaid) collection cost?
10. What are the mandate requirements, cut-off times and dispute rules?

## What the cemetery client needs to provide

- The FNB business account(s) that receive cemetery payments (the account number is masked in the system).
- A named person at the cemetery client who will hold the bank credentials and approve the connection.
- Whatever FNB's integration agreement requires: company documents, signatories.
- The answers to the questions above.

## How the connection will be built and switched on

1. Build against FNB's test environment, or sample files, with fictional data.
2. The cemetery client's credentials are stored only as a server secret. They are never stored in the database, never shown on
   screen and never kept in code.
3. A read-only trial on the real account: deposits are imported and suggested, but nothing is confirmed
   automatically.
4. The cemetery client management approves going live in writing.

At every stage:

- each payment is confirmed by a second staff member;
- refunds, reversals and write-offs stay with management;
- the system cannot move money.

## Not built yet (blocked on FNB)

- The FNB API connector itself. It needs FNB's documentation, a test environment and the cemetery client's agreement. The current
  statement import is the working fallback.
- Debit-order collections. They need the items in option 3 and the cemetery client's approval to collect money.

Sources checked 2026-11-19: FNB integration channel service catalogue (fnb.co.za/integration-channel) and FNB
Collections terms of use. FNB fees, cut-off times and eligibility were not published there and must come from the
banker.
