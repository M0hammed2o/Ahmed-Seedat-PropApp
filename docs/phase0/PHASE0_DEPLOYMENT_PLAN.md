# Phase 0 deployment plan (prepared 2026-11-01; NOT executed)

**Status: waiting for the owner's approval.**

- Nothing in this plan has been run against production.
- Production on 2026-11-01 (read-only check): migration head `20260101000185`, `main` = `fd250a2`, no guard trigger
  on `organizations`, 0 voided invoices, 1 `billing_events` row, `/api/health` 404.

## What would be deployed

| Item                                                                                  | Commit    | Migration | Backward compatible with the running code?                                                |
| ------------------------------------------------------------------------------------- | --------- | --------- | ----------------------------------------------------------------------------------------- |
| Format-only reformat                                                                  | `7823c09` | —         | Yes (no behaviour change)                                                                 |
| Organisation entitlement guard (TD-77)                                                | `7e0caf9` | 186       | Yes: every current writer of the protected columns uses the service role                  |
| `main` CI repair (TD-78)                                                              | `077d121` | —         | Yes (CI only)                                                                             |
| Invoice void reversal and rent-invoice lock (TD-79 part)                              | `e71dde4` | 187       | Yes (same function signatures)                                                            |
| PayFast webhook processing state (TD-80)                                              | `17f9fbe` | 188       | Mostly: the old code leaves `processed_at` null on events it records (see step 4)         |
| Cemetery reservation expiry (TD-83)                                                   | `bb4577f` | 189       | Yes (additive)                                                                            |
| Health, uptime, error tracking (TD-82 part)                                           | `5a3ef4b` | 190       | Yes (additive)                                                                            |
| Rate limiting on public routes (TD-82 part)                                           | `e59c0b4` | —         | Yes                                                                                       |
| Test fixture for the 187 invariant                                                    | `c7931cc` | —         | Tests only                                                                                |
| **Next.js 16.2.11 → 16.4.3** (critical RCE advisories) and the `shell-quote` override | `459a995` | —         | Framework upgrade, not a schema change. The code rollback (`fd250a2`) brings back 16.2.11 |

Plus the docs commits on the same branch: the audit, the Phase 0 plan, and this plan.

## Decisions needed from the owner before deploying

0. **Next.js upgrade.** `pnpm audit --prod` found 6 critical advisories, already present before this work: 5 in the
   Next.js 16.2.11 that production runs (unauthenticated remote code execution) and 1 in a mobile-toolchain package.
   The branch upgrades Next.js to 16.4.3. This is the most urgent part of the deployment, and it is independent of the
   migrations.

1. **Approve the deployment** of migrations 186–190 and the merge of `phase0/security-reliability` into `main`.
2. **Demo reservations.** The first daily run after deployment (about 08:02 SAST) will release production demo sites
   **A-030** (reserved until 2026-10-04) and **B-035** (until 2026-10-19). Both have no burial. Choose one:
   - let them lapse, which demonstrates the feature;
   - extend them or place holds first, using the demo login after deployment;
   - set `CEMETERY_RESERVATION_EXPIRY_DISABLED=true` on Render until decided.
3. **Optional settings on Render:**
   - `ERROR_ALERT_EMAIL`: where new-error alerts go (needs Resend, which is configured);
   - the health-check path `/api/health` (dashboard setting).
4. **Pushing the branch.** The repository is **public**, and the branch describes TD-77 and the other fixes. Pushing it
   before production is patched discloses an open vulnerability. Push it and merge it as one step, right after the
   migrations.

## Procedure (after approval)

Follow the same procedure as migrations 184/185 (docs/CEMETERY_DEPLOYMENT_PLAN_2026-10-26.md).

1. **Backup.**
   - Confirm today's Supabase daily backup exists (dashboard). PITR is off.
   - Take a schema-plus-data `pg_dump` of `organizations`, `invoices`, `journal_entries`, `journal_lines`,
     `rent_schedules`, `billing_events`, `subscription_payments`, `cemetery_sites` and `cemetery_site_events`.
   - Record the existing-data fingerprint (scratchpad `fingerprint_p0.sql`).
2. **Pre-checks, read-only:**
   - head = 185;
   - no duplicate active rent invoices per (lease, period), since the 187 index would refuse to build;
   - no unprocessed-looking `billing_events`.
3. **Dry run:** `supabase db push --dry-run --linked` must list exactly 186, 187, 188, 189 and 190.
4. **Apply** 186→190: `supabase db push --linked`.
   - Each migration is one transaction. On the production-data rehearsal each took under 2.5 s, including client
     overhead.
   - Then deploy the code immediately (step 5). In the minutes between the two, an ITN processed by the old code
     would be recorded with `processed_at` null. That is harmless: the event is applied, and only its "processed"
     timestamp is missing. Production has had one billing event in total (2026-08-29).
5. **Code.** Fast-forward `main` to the approved branch commit and push. Render auto-deploys (about 4 minutes last
   time). Watch the deploy.
6. **Verify:**
   - `/api/health` returns 200;
   - head = 190;
   - the guard trigger is in the catalog;
   - in a rolled-back impersonated transaction, a manager's `update organizations set cemetery_enabled = true` is
     refused with 42501;
   - the fingerprint is unchanged;
   - `/`, `/login` and the demo login's cemetery pages work (read-only live spec);
   - existing-org isolation spec;
   - Platform Admin → System shows "Recent server errors";
   - the GitHub CI run on `main` is green (both jobs);
   - the first uptime run passes.
7. **Next morning:** confirm the daily-job audit row and the `cemeteryReservations` result (expired / held /
   needsReview).

## Rollback

**Code:** redeploy `fd250a2` on Render. The pre-186 code works with the 186–190 schema, except:

- `processed_at` on new billing events stays null (harmless);
- `/api/health` disappears.

**Database:** run the scripts in reverse order (190→186), each as one transaction:
`psql -1 -v ON_ERROR_STOP=1 -f supabase/rollback/<file>`.

| Script                    | Behaviour                                                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `20260101000190_down.sql` | Drops error tracking and the health function. Platform diagnostics only                                                                                                  |
| `20260101000189_down.sql` | **Refuses once any expiry, extension or hold history exists** (site history is immutable). Use `CEMETERY_RESERVATION_EXPIRY_DISABLED=true` and the code rollback instead |
| `20260101000188_down.sql` | Refuses while any `billing_events` row is unprocessed; review those first                                                                                                |
| `20260101000187_down.sql` | Restores the 038/158 function bodies verbatim. Reversal entries already posted stay (they are correct)                                                                   |
| `20260101000186_down.sql` | Restores the exact pre-186 grants. **Re-opens TD-77**                                                                                                                    |

All five ran cleanly in sequence (190→186) on the production-data rehearsal clone, inside a rolled-back transaction. The refusals of 189 (expiry history present) and 188 (an unprocessed event present) were triggered and checked there too (2026-11-01).
