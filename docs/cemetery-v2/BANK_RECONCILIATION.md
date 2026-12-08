# Bank statement reconciliation (migration 196)

Status: built and tested on the disposable stack (`cemetery_bank_reconciliation.test.sql`, 24 tests). Not deployed. This is statement import only: there is no direct bank feed.

## Flow

1. **Upload.** Staff upload a CSV or OFX statement on `/cemetery/finance/bank`. The server parses it with `lib/cemetery/bankStatement.ts`:
   - comma or semicolon delimiters, chosen by the column count of the header;
   - a single amount column, or separate debit and credit columns;
   - SA date formats.
2. **Import.** `cemetery_import_bank_statement(account, sha256, file, format, rows, imported_by)` is **service-role only**. A signed-in user cannot submit rows directly, and the named importer must be cemetery staff of the organisation.
   - A file with the same SHA-256 is refused.
   - Duplicate lines are skipped by fingerprint, so overlapping statements add nothing new. Identical same-day lines within one file are both kept.
3. **Suggestions.**
   - An invoice number in the reference suggests the holder and the invoice.
   - A grave reference suggests that grave's current holder.
   - Debits get no customer suggestion.
   - Importing records no payments.
4. **Confirm.** `cemetery_confirm_bank_match(line, holder)` must be run by someone other than the importer (four-eyes).
   - It records a ledger payment with `evidence_type = bank_statement_line`, dated as on the statement, and allocates it.
   - The line can be cited only inside this function, through the transaction-local GUC `cemetery.bank_confirm`, and only for an unmatched credit line of the same amount.
   - A unique index on `bank_transaction_id` is the backstop: one line can back at most one payment.
5. **Ignore.** `cemetery_ignore_bank_transaction(line, reason)` handles bank charges and the like. A reason is required.

Imported lines are immutable, even for the service role.

## Not built (blocked)

- **FNB direct feed:** needs an FNB integration agreement and credentials.
- **Debit orders:** need a debit-order provider, a mandate process and the owner's approval.

Rollback: `supabase/rollback/20260101000196_down.sql`.
