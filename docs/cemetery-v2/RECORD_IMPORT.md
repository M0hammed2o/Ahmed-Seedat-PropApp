# Importing existing registers (migration 198)

Status: built and tested on the disposable stack (`cemetery_record_import.test.sql`, 20 tests; `recordImport.test.ts`). Not deployed. Real client data has not been imported.

## Flow

On `/cemetery/import`, a manager uploads a CSV for each record type, in this order:

| Kind    | Required columns                              | Optional                                         |
| ------- | --------------------------------------------- | ------------------------------------------------ |
| graves  | section_code, site_number                     | section_name, site_type, list_price, unavailable |
| holders | full_name                                     | phone, email, address, notes                     |
| sales   | site_reference, holder_name, price, sale_date | holder_phone, amount_paid                        |

1. **Preview.** `lib/cemetery/recordImport.ts` validates every row and reports problems by line number. It accepts comma or semicolon delimiters and strips a BOM. Nothing is written.
2. **Commit.** `cemetery_import_holders`, `_graves` and `_sales` each write a batch in one transaction, all or none.
   - A commit is refused while the preview shows errors.
   - The same file (by SHA-256) cannot be imported twice.
3. **Rollback.** `cemetery_rollback_import` removes a holders or graves batch while none of its records have been used since. Sales batches cannot be rolled back; correct them with the normal cancellation flow.

Imported historical payments carry no evidence. They do not count as evidence-backed for a FINAL rights document until evidence is attached (`DOCUMENTS.md`).

## Outstanding

The client's actual register format is unknown. The column mapping may need adjusting once a sample file arrives (`ONBOARDING_QUESTIONNAIRE.md`).

Rollback: `supabase/rollback/20260101000198_down.sql`.
