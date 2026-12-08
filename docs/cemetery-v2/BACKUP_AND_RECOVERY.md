# Cemetery data: backup and recovery runbook

Status: **restore drill PASSED on the disposable local stack (2026-11-09); nothing executed against production.** The owner must still confirm the production Supabase plan, its backup tier/PITR and the retention period, and a drill against a non-production _cloud_ project should repeat this before go-live.

## What must never be lost

Cemetery records are permanent and legal in nature:

- graves and their history;
- rights holders and transfers;
- sales;
- the payment ledger and its evidence;
- burials;
- issued rights documents;
- consent records.

Most of these tables are append-only or immutable by design. A restore must therefore bring back history, not just current state.

## Layers

1. **Supabase managed backups.** Daily backups, with point-in-time recovery (PITR) on plans that include it.
   - **Unknown:** the current production plan and whether PITR is enabled. The owner must check this in the Supabase dashboard.
2. **Logical export, weekly, kept off-platform.**
   - Run `pg_dump --schema=public --data-only` for the `cemetery_*`, `organizations` and `audit_events` tables, from a read-only role.
   - Encrypt the dump and store it in a separate account.
   - Keep it for at least the legal retention period the owner confirms. **Unknown — owner to confirm.**
3. **Storage files.** Documents and rights-document PDFs live in protected Storage under `{org}/cemetery/…`. Back up the bucket with the same cadence as the database; the database alone cannot restore files.

## Restore drill (non-production project only)

1. Create a scratch Supabase project, or use the disposable `propvault_p0` stack.
2. Restore the latest dump. Run the migrations to the same head as production first.
3. Check:
   - row counts per `cemetery_*` table match the dump manifest;
   - `cemetery_sale_balances` totals match;
   - a sample of 10 issued rights documents verify;
   - Storage objects referenced by `cemetery_documents.storage_path` exist.
4. Record the date, duration and result in `WORKLOG.md`.

## Rolling back a migration

Every cemetery migration has `supabase/rollback/<n>_down.sql`.

- Each one opens its own transaction and refuses to run while data exists.
- Rollback is meant for a failed deploy shortly after release. It is **not** a way to undo business data.
- After real records exist, the answer is a forward fix, never a rollback.

## Owner decisions needed

- the Supabase plan and PITR status;
- the retention period;
- the off-platform storage location;
- who holds the backup decryption key;
- the restore-drill schedule.

## Drill record, 2026-11-09 (disposable `propvault_p0` stack, migration head 201)

Data: the 12 cemetery pgTAP fixtures committed (25 organisations, 35 graves, 12 invoices, 3 rights documents, 400+ audit events) plus 2 Storage files. All fictional.

1. **Manifest:** row counts of every `cemetery_*` table plus `organizations`, `organization_members`, `audit_events` and `auth.users`; totals of invoice outstanding, sale balances and ledger payments; an md5 over every rights document (number, rendered body hash, verification-token hash) and over all audit events; and the Storage object count.
2. **Backup:** `pg_dump -U supabase_admin -d postgres -Fc --data-only --schema=public --schema=auth`. Storage objects were listed from `storage.objects` and downloaded through the Storage API with SHA-256 recorded. The database dump does not contain the files.
3. **Wipe:** `supabase db reset` rebuilt the schema to the same head with no data.
4. **Restore:** `pg_restore -U supabase_admin -d postgres --data-only --disable-triggers --no-owner`, then the files were re-uploaded through the Storage API.
5. **Result:**
   - The manifest was **identical**: every count, every total, the rights-document hash and the audit-event hash.
   - The Storage file hashes were **identical**.
   - The whole drill took 233 s.

Lessons:

- Restore as a superuser (`supabase_admin` locally; on a hosted project, the platform's restore or the `postgres` role it provides). Plain `postgres` cannot disable triggers on the `auth` tables, and immutability or audit triggers must not fire during a restore.
- `--disable-triggers` is required: the ledger, consent and audit tables are append-only by trigger.
- Two expected warnings: `auth.schema_migrations` and seeded reference rows (`document_categories`) already exist after the migrations. Exclude them with `--exclude-table-data` in the scripted version.
- Restoring the database alone is not enough. Storage files must be backed up and restored separately, and checked by hash.
- Scripted procedure: session scratchpad `restore_drill.sh`. Port it into the repository when the production backup location is decided.
