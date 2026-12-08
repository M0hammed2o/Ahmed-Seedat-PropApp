# Production security patch plan: organisation entitlement guard (migration 186 only)

**Status: prepared 2026-11-09. NOT executed. Waiting for the owner's approval.** Nothing in this document has been
run against production.

This is a narrow, reversible plan that closes one vulnerability (TD-77) on its own. It does not depend on the rest of
Phase 0 (`docs/phase0/PHASE0_DEPLOYMENT_PLAN.md`) or on the cemetery product work (migrations 191–201).

## 1. What the problem is, in one paragraph

Any signed-in user with the `manager` (or higher) role can change **every** column of their own organisation through
the public REST API, including the paid-module switches (`cemetery_enabled`, `utilities_enabled`), the subscription
state (`status`, `overdue_since`) and the trial clock (`trial_ends_at`, `trial_reminder_sent_at`). In short: a customer
can give themselves paid modules and a ten-year trial for free. Three billing functions can also be called by anyone.

- `Verified:` production migration head is `20260101000185` (read-only query, 2026-11-09), so 186 is not applied.
- `Verified:` on a local copy of production data (`p0_rehearsal`, local Docker only, rolled-back transaction):
  without the guard, a `manager` set `cemetery_enabled = true` and `trial_ends_at = 2036-11-01` on their own
  organisation as `authenticated`. With 186 applied, the same update failed with
  `organization_field_restricted ... (42501)`, and `trading_name` stayed editable.
- `Unknown — settled by pre-check P2–P4 below:` the current production policy, trigger and grant state was not
  re-read on 2026-11-09 (the tool permission layer blocked the query). The executor runs those checks first.

## 2. Scope

**In:** `supabase/migrations/20260101000186_organization_entitlement_guard.sql`. It does two things:

1. Adds a `BEFORE UPDATE` trigger on `public.organizations`. When the statement runs as `authenticated` or `anon`,
   only an allow-list of self-service profile fields may change; anything else raises SQLSTATE `42501`. The service
   role, `SECURITY DEFINER` functions and migrations are not affected.
2. Revokes `EXECUTE` on `expire_trials_and_suspend_overdue()`, `apply_due_scheduled_plan_changes()` and
   `create_subscription_invoice_for_payment(uuid)` from `public`, `anon` and `authenticated`, and grants it to
   `service_role` only.

No data is changed. No table or column is added. `Verified:` the file in this worktree is byte-identical to commit
`7e0caf9` (`git diff 7e0caf9 HEAD` on both files is empty).

**Out (and why):**

| Item                                  | Why it is not in this patch                                                                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 187 invoice void reversal / rent lock | Changes function bodies and adds a unique index; separate review.                                                                                                                   |
| 188 billing event processing state    | Changes `billing_events` behaviour; needs the matching app code deployed at the same time.                                                                                          |
| **189 cemetery reservation expiry**   | **Its first daily run releases production demo reservations A-030 and B-035.** That is a data change that needs its own owner decision. It must not ride along with a security fix. |
| 190 error tracking and health         | Additive, but needs the matching app code. Not security-urgent.                                                                                                                     |
| 191–201 cemetery product              | Product work, not approved for production.                                                                                                                                          |
| Next.js upgrade                       | Urgent, but a code deploy. Track separately (Phase 0 plan, decision 0).                                                                                                             |
| Application code                      | None needed. The running app already works with the guard (section 7).                                                                                                              |

## 3. Why the order is "database first, code later"

The repository is **public** on GitHub. The migration file's header describes the vulnerability in plain words.
Pushing it before production is patched would publish instructions for an open hole. So:

1. Apply 186 to production and record it in `supabase_migrations.schema_migrations`.
2. Verify it (section 6).
3. Only then push/merge any branch that contains the file. Because the version is already recorded, a later
   `supabase db push` skips it instead of running it again.

## 4. Preconditions (all must be true)

- [ ] **Owner approval** of this plan, in writing, in this conversation or the WORKLOG.
- [ ] **Backup.** `Unknown — owner to confirm in the Supabase dashboard (Database → Backups):` today's daily backup
      exists and whether PITR is on (it was off on 2026-11-01). The patch changes no data, so the backup is a safety
      net, not a restore plan; the rollback script is the restore plan.
- [ ] **Named executor:** \_\_\_\_\_\_\_\_\_\_\_\_ (has the production database connection string, kept in an
      environment variable, never pasted into documents, chats or commits).
- [ ] **Time:** no maintenance window is needed (one short transaction, no downtime). Prefer a low-traffic time.
- [ ] A local checkout of commit `7e0caf9` (contains migrations up to 186 only) for the apply step. Do **not** push it.

Connection convention used below: `psql "$PROD_DB_URL" ...`, where `PROD_DB_URL` is set in the executor's shell only.

## 5. Read-only pre-checks (run in order; stop if any result differs)

```sql
-- P1. Migration head. Expect 20260101000185.
select max(version) from supabase_migrations.schema_migrations;

-- P2. Update policy on organizations. Expect organizations_update_manager_plus (cmd UPDATE, has_org_role(id, 'manager')).
select policyname, cmd, roles, qual, with_check
  from pg_policies where schemaname = 'public' and tablename = 'organizations';

-- P3. Guard trigger absent. Expect 0 rows.
select tgname from pg_trigger
 where tgrelid = 'public.organizations'::regclass and not tgisinternal
   and tgname = 'organizations_guard_controlled_columns';

-- P4. The three functions exist and are currently executable by anon/authenticated. Expect 3 rows, true/true.
select p.oid::regprocedure as fn, p.prosecdef as security_definer, p.proacl,
       has_function_privilege('anon', p.oid, 'execute')          as anon_exec,
       has_function_privilege('authenticated', p.oid, 'execute') as auth_exec
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('expire_trials_and_suspend_overdue', 'apply_due_scheduled_plan_changes',
                     'create_subscription_invoice_for_payment');

-- P5. Shape of the migration-history table (needed if Option B in section 8 is used).
select column_name, data_type, is_nullable from information_schema.columns
 where table_schema = 'supabase_migrations' and table_name = 'schema_migrations' order by ordinal_position;
```

If P4 returns fewer than 3 rows, **stop**: the `revoke` statements would fail and the transaction would roll back.

## 6. Rehearsal (on a production-data copy, never on production)

Already done once on `p0_rehearsal` (section 1). Repeat it on the day if the copy is older than the last production
deploy: apply 186 to the copy, run the V1–V4 checks below against the copy, then run the rollback script and confirm
P3/P4 return to their pre-patch results.

## 7. Application impact

`Verified:` `PATCH /api/v1/organizations/[orgId]` (`apps/admin/app/api/v1/organizations/[orgId]/route.ts`) validates
with `organizationUpdateSchema` (`packages/validation/src/organization.ts`) and maps only these 19 fields to columns:
`legal_name, trading_name, cipc_reg_no, vat_no, sars_tax_no, popia_information_officer, invoice_prefix,
deposit_interest_pct, ffc_number, ffc_issued, ffc_expires, support_contact_name, support_phone, support_email,
communication_footer, invoice_address, invoice_payment_instructions, invoice_notes_default, invoice_footer`.
All 19 are on the migration's allow-list (plus `management_fee_pct`, `maintenance_reserve_pct`, `updated_at`).

`Verified (static code search, 2026-11-09):` every other writer of `organizations` uses the service role or a
`SECURITY DEFINER` function: `lib/billing.ts` (status, overdue), `lib/systemJobs.ts` (trial reminder),
`lib/superAdmin.ts` via the Platform Admin activate/suspend/archive routes (service client), and the SQL functions
`create_organization`, `activate_trial_after_payment`, `expire_trials_and_suspend_overdue`. Module switches are set by
Proplyst in SQL. No UI lets an organisation user change a now-restricted column.

`Likely:` no user-visible change. Settled by V4 and a manual "save organisation settings" after the patch.

## 8. Apply (one transaction)

**Option A (recommended; same method as migrations 184/185):** from the local checkout of `7e0caf9`:

```bash
supabase link --project-ref <production project ref>
supabase db push --linked --dry-run     # must list exactly 20260101000186_organization_entitlement_guard.sql
supabase db push --linked               # applies 186 in one transaction and records the version
```

**Option B (plain psql):** one transaction that runs the file and records the version (psql 10 or later wraps
every `-f`/`-c` in the single `-1` transaction):

```bash
psql "$PROD_DB_URL" -1 -v ON_ERROR_STOP=1 \
  -f supabase/migrations/20260101000186_organization_entitlement_guard.sql \
  -c "insert into supabase_migrations.schema_migrations (version, name) values ('20260101000186', 'organization_entitlement_guard');"
```

`Unknown — settled by P5:` whether `schema_migrations` has other `NOT NULL` columns (for example `statements`) that the
insert must fill. The repo has a precedent for deleting history rows (`supabase/rollback/20260101000175_183_utilities_down.sql`)
but none for inserting them by hand, so Option A is preferred. `Likely:` `supabase db push` decides what to run by
`version` alone, so a recorded `20260101000186` is skipped later; confirm with `--dry-run` before the next push.

## 9. Post-apply verification

```sql
-- V1. Head is 186; trigger present; P4 now shows anon_exec = false, auth_exec = false.
select max(version) from supabase_migrations.schema_migrations;

-- V2. Impersonated manager is refused (rolled back). Pick a manager of the demo organisation, not a customer.
begin;
select set_config('request.jwt.claims',
  json_build_object('sub', '<manager user uuid>', 'role', 'authenticated')::text, true);
set local role authenticated;
update public.organizations set cemetery_enabled = true where id = '<that org uuid>';   -- expect ERROR 42501
rollback;

-- V3. Self-service field still editable (rolled back). Expect UPDATE 1.
begin;
select set_config('request.jwt.claims',
  json_build_object('sub', '<manager user uuid>', 'role', 'authenticated')::text, true);
set local role authenticated;
update public.organizations set trading_name = trading_name || ' ' where id = '<that org uuid>';
rollback;

-- V4. Billing paths unaffected (rolled back, no data kept).
begin;
set local role service_role;
update public.organizations set trial_reminder_sent_at = trial_reminder_sent_at + interval '1 second'
 where id = '<that org uuid>' and trial_reminder_sent_at is not null;          -- expect success (0 or 1 row)
rollback;
select p.oid::regprocedure, p.prosecdef, pg_get_userbyid(p.proowner)             -- expect true, owner not anon/authenticated
  from pg_proc p where p.proname in ('activate_trial_after_payment', 'expire_trials_and_suspend_overdue');
select has_function_privilege('service_role', 'public.expire_trials_and_suspend_overdue()', 'execute');  -- expect true
```

Then in the browser, as the demo manager: open organisation settings, save one harmless field, revert it. Next
morning, confirm the daily lifecycle job ran without error (Platform Admin → System, or Render logs).

## 10. Rollback

- **Command:** `psql "$PROD_DB_URL" -1 -v ON_ERROR_STOP=1 -f supabase/rollback/20260101000186_down.sql`, then
  `delete from supabase_migrations.schema_migrations where version = '20260101000186';`
- **What it does:** drops the trigger and its function, restores the exact pre-186 function grants. No data changes.
- **When to use:** only if the guard blocks a legitimate path and a fixed migration is not ready.
- **Blast radius:** **rollback re-opens the vulnerability** for every organisation. Prefer a forward fix (add the
  missing column to the allow-list in a new migration).

## 11. Communication

No customer notice is needed: no feature changes and no downtime. Do not describe the vulnerability publicly until the
patch is verified. Internally, record the patch in the WORKLOG (section 13). If V2 shows any organisation had already
changed its own module or trial columns, raise it with the owner separately (that review is out of scope here).

## 12. Go / no-go checklist

- [ ] Owner approval recorded
- [ ] Backup/PITR status confirmed by the owner
- [ ] Executor named; connection string in an environment variable only
- [ ] P1 = `20260101000185`; P2 shows the manager update policy; P3 = 0 rows; P4 = 3 rows
- [ ] Dry run lists exactly 186 (Option A), or P5 columns checked (Option B)
- [ ] Rehearsal passed on a current production-data copy
- [ ] Rollback script reviewed and at hand
- **Go** only if every box is ticked. **No-go** on any surprise: stop, record what was seen, ask.

## 13. Record-keeping

Add a dated entry at the top of `WORKLOG.md`: who applied it, when (SAST), Option A or B, the P1–P5 and V1–V4 results,
and the head after the patch. Update the project memory note on production head. Only after that, push/merge the branch
that contains `20260101000186_organization_entitlement_guard.sql`, and confirm `supabase db push --dry-run` no longer
lists 186.
