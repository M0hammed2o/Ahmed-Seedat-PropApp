# Documents, payment evidence and rights documents (migration 195)

Status: built and tested on the disposable stack (`cemetery_documents.test.sql`, 44 tests). Not deployed.

## Supporting documents

`cemetery_documents` stores the metadata. Files live in protected Storage under `{org}/cemetery/…`, using the same malware-scanned upload path as the rest of the app.

- `cemetery_register_document` records a document.
- `cemetery_verify_document` verifies it. It needs a signed-in user, and the verifier must not be the uploader (four-eyes).

## Payment evidence for sale payments

`cemetery_attach_payment_evidence` attaches evidence to a sale payment.

- The person attaching must not be the person who recorded the payment.
- Bank-statement lines cannot be attached by hand.
- A proof of payment must be a verified, current document.
- Receipt and slip references must contain a digit.

`cemetery_sale_paid_with_evidence` totals two things for a sale:

- legacy payments that have evidence;
- the grave share of ledger allocations.

## Rights documents

- **Templates** need an approval reference.
- **Title-deed wording ban:** any template text implying ownership of land ("title deed" in any spacing or case) is refused. Burial rights are not ownership. The legal wording itself must come from the owner and their attorney.
- **Rules.** The organisation's own rules (`cemetery_rights_rules`) decide when a FINAL document may be issued: full payment, required documents, burial recorded. They must be confirmed with a reference to their source. Until then, only a PROVISIONAL document can be issued.
- **Issuing.**
  - `cemetery_final_document_blockers` lists exactly what is outstanding.
  - `cemetery_issue_rights_document` issues the document with an `RD-` number.
  - Documents can be revoked.
  - The PDF is rendered with pdfkit at `GET /api/v1/cemetery/rights-documents/:id`.
- **Verification.** `cemetery_verify_rights_token` checks the token printed on the document. It is service-role only. A public verification page is not built yet.

Rollback: `supabase/rollback/20260101000195_down.sql`.
