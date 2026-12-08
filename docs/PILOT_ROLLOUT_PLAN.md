# Pilot rollout plan: security fixes, WhatsApp reliability and the tenant assistant

**Status: prepared 2026-11-22. Not executed.** Every step that touches production needs the owner's
explicit approval in the conversation where it is run. Companion documents:

- `docs/MIGRATION_COMPATIBILITY_186_222.md`: order, pre-checks, per-migration compatibility;
- `docs/SECURITY_HARDENING_2026-11-22.md`: what 220–222 fix;
- `docs/phase0/PHASE0_DEPLOYMENT_PLAN.md`: 186–190 decisions and procedure (still valid);
- `docs/WHATSAPP_AI_AUDIT.md`: audit and test results.

## 0. Decisions needed from the owner

| #   | Decision                                                                 | Options                                                                                         | Recommendation                                                                                                                 |
| --- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| D1  | Deploy 186–222 as one release                                            | Yes; or patch security first with a regenerated 220 variant                                     | One release, after D2–D4. A separate security patch only if the cemetery release slips by more than a week.                    |
| D2  | Phase 0 decisions (Next.js upgrade, demo reservations A-030/B-035)       | See the Phase 0 plan                                                                            | As in that plan                                                                                                                |
| D3  | Selected-property staff behaviour change (220)                           | Accept, or give named accountants the `accountant` property role first                          | Accept; list affected members with pre-check 5 and adjust roles before go-live                                                 |
| D4  | WhatsApp default for orgs that never saved notification settings (WA-08) | Keep sending by default (the settings screen now says so); or default off                       | **Default off is safer for POPIA.** Alternatively keep it on and require recorded consent per org (`require_recorded_consent`) |
| D5  | AI vendor for "AI understanding" mode                                    | Stay on keyword rules (R0); or Anthropic (key, POPIA s72 cross-border approval, privacy notice) | Rules mode for the pilot; AI mode later                                                                                        |
| D6  | isiZulu replies                                                          | Keep English replies (current); or commission a first-language review                           | Commission the review; then set `ZULU_REPLIES_REVIEWED = true` in `lib/tenantAssistant/i18n.ts`                                |
| D7  | Pilot organisation(s)                                                    | One org with a few consenting tenants                                                           | The Umhlanga demo org first, then one real client org                                                                          |

## 1. Pre-deployment (no production writes)

1. **CI on a private runner, or locally:** full `tsc`, lint, format check, vitest, the pgTAP suite
   on a fresh database, `next build`, and the Playwright smoke suite. The repository is public, so
   do not push this branch to a public CI before production is patched.
2. **Read-only production pre-checks:** items 1–6 in the compatibility report §4.
3. **Backups.**
   - Confirm today's Supabase backup (PITR is off).
   - `pg_dump` these tables:
     - billing and rent: `organizations`, `invoices`, `invoice_payments`, `rent_schedules`;
     - access: `property_access`, `organization_members`, `tenants`;
     - messaging: `whatsapp_messages`, `notification_preferences`, `organization_notification_settings`.
4. **Rehearsal** on a copy of production data, never production itself:
   - apply 186→221, then 222;
   - run the read-only post-checks in §3;
   - run the rollbacks in reverse (222→186) and confirm the schema fingerprint matches;
   - reapply.

## 2. Deployment (owner present)

1. **Freeze** writes for the 15-minute window (announce it; daily jobs run at about 08:00 SAST, so
   avoid that time).
2. `supabase db push --linked --dry-run`: it must list exactly 186…221. Then `supabase db push
--linked`.
3. **Deploy** the application build from this branch on Render. Wait for `/api/health` to return
   200 and the new build to be serving.
4. **Apply 222** (rate limiter). It must come after step 3 (see the compatibility report).
5. **Merge and push** the branches only now (public repository).
6. **Add the cron job:** `POST /api/v1/system/whatsapp-outbox` every 5 minutes with `Authorization:
Bearer $CRON_JOB_SECRET`, next to the existing cemetery-outbox and daily-jobs crons.
7. **Set `ERROR_ALERT_EMAIL`** if it is not set yet. Job failures and stale daily runs alert there.

## 3. Post-deployment checks (read-only, plus one test send in §5)

- Head is 222.
- `select count(*) from pg_proc …` returns the 25 anon-executable functions on the allow-list (the
  query is in `function_privileges_allowlist.test.sql`).
- A "selected" staff account sees only its properties on Rent Due, Invoices and the dashboard
  totals.
- Sign-in, the apply link and the tenant invitation page still work (anon paths).
- `system_job_runs` shows `whatsapp-outbox` runs every 5 minutes, and the next `daily-jobs` run.
- Conversations → Delivery shows the WhatsApp status: live provider, templates approved, no dead
  letters.

## 4. Rollback

| Symptom                                                             | Action                                                                                                                                                                               |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Application error after the deploy                                  | Redeploy the previous build. If 222 is applied, run `rollback/20260101000222_down.sql` first (the old limiter needs it).                                                             |
| A permission regression in 220 (staff lose access they should have) | Fix the property role if it is a data issue. Otherwise roll back 220 only after rolling back 221 and 222 (scripts in reverse order). Rolling back 220 re-opens SEC-02/04/05.         |
| WhatsApp outbox misbehaving                                         | Disable the cron job (messages stay queued; nothing is lost); then investigate. Free-text replies are never sent outside the 24-hour window.                                         |
| Assistant misbehaving                                               | Set the org's assistant mode to Off (Settings), or set every org's `assistant_mode = 'off'` via SQL. Messages keep arriving in the inbox.                                            |
| Full revert                                                         | Restore from the pre-deploy backup only if data was corrupted. The rollback scripts restore schema and privileges, not data. Export `tenant_consent_events` before rolling back 221. |

## 5. Supervised WhatsApp test procedure

**Goal:** prove the real Meta integration end to end without contacting a real tenant.

**Prerequisites:**

- a dedicated test handset and number the owner controls;
- the production Meta configuration (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`,
  `WHATSAPP_WEBHOOK_SECRET`, and `WHATSAPP_WEBHOOK_VERIFY_TOKEN` for the webhook handshake) present
  on Render;
- the webhook URL registered in the Meta App Dashboard.

1. **Synthetic data, in the pilot org only:**
   - a property "PILOT TEST – do not use" with one unit;
   - tenant "Test Tenant", phone = the test number;
   - an active lease and one issued invoice of R100.

   Never use a real tenant's details.

2. **Verify the number** through the tenant portal OTP (`phone-verification`), signed in as the
   test tenant. The assistant answers only verified numbers.
3. **Record consent** from the test tenant's portal (Communication preferences: grant).
4. **Optionally, restrict all sends to the handset.** During the test, `WHATSAPP_UAT_MODE=enabled`
   with `WHATSAPP_UAT_OVERRIDE_NUMBER=<test number>` redirects every outbound message to the
   handset. Remove both afterwards.
5. **Turn the assistant on** for the pilot org only: Settings → WhatsApp assistant → "keyword
   rules".
6. **From the handset, send and check each of these:**

   | Send                           | Expected                                                                                                                                                    |
   | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | "hi"                           | Numbered menu                                                                                                                                               |
   | "1"                            | Balance R100.00 and the portal link                                                                                                                         |
   | "3"                            | "What needs fixing…"                                                                                                                                        |
   | "kitchen tap leaking"          | Repair logged; staff notification                                                                                                                           |
   | A photo                        | "added your photo"; the file appears on the ticket in the dashboard (needs a malware scanner configured; otherwise "couldn't save the photo automatically") |
   | "person"                       | Handover message; the conversation shows "Needs a person"                                                                                                   |
   | Staff reply from Conversations | The reply arrives on the handset                                                                                                                            |
   | "STOP"                         | Confirmation; consent shows withdrawn                                                                                                                       |
   | Trigger a rent reminder        | Not sent (opted out)                                                                                                                                        |
   | "START"                        | Confirmation                                                                                                                                                |

7. **Delivery status:**
   - Conversations → Delivery shows sent, then delivered, then read for the test messages.
   - `whatsapp_messages.status` moves through `sent`, `delivered`, `read` as Meta's status webhooks
     arrive.
8. **Failure path.**
   - Temporarily set an invalid `WHATSAPP_ACCESS_TOKEN` in a staging environment (not production).
   - Trigger one send: it stays `queued` and is retried after 1, 2, 4 and 8 minutes, then becomes
     undeliverable.
   - The managers of the org get one "could not be delivered" notification.
   - Re-queue it from the Delivery tab after restoring the token.
9. **Clean up:**
   - turn the assistant off again unless the pilot continues;
   - archive the test property;
   - remove the UAT variables.

Record the evidence (screenshots and timestamps) in `WORKLOG.md`. Only then may the audit doc
say "verified against Meta".

## 6. Outstanding credentials and external configuration

| Item                                                                                  | Where                 | Needed for                                                  | Status                                                                          |
| ------------------------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Meta WhatsApp Cloud API token, phone number id, app secret, verify token              | Render env            | Live WhatsApp                                               | Present in production per earlier notes (UAT 2026-09); **not re-verified**      |
| Meta-approved templates (13 registered as approved in `whatsappTemplates.ts`)         | Meta Business Manager | Template sends                                              | Registry says approved; re-confirm in WhatsApp Manager before the pilot         |
| Webhook URL and subscription (messages, statuses)                                     | Meta App Dashboard    | Inbound and delivery status                                 | Unknown: confirm                                                                |
| Cron: `/api/v1/system/whatsapp-outbox` every 5 min                                    | Render cron           | Retries, health alerts, payload purge                       | **New: to add**                                                                 |
| `ERROR_ALERT_EMAIL`                                                                   | Render env            | Job failure alerts                                          | Unknown: confirm                                                                |
| Malware scanner (Cloudmersive key)                                                    | Render env            | Storing tenant photos from WhatsApp                         | Present for uploads per earlier notes; the photo path uses the same scanner     |
| `ANTHROPIC_API_KEY` and `TENANT_AI_PROVIDER=anthropic`                                | Render env            | AI understanding mode only                                  | Not set; blocked on D5                                                          |
| isiZulu review                                                                        | Person                | isiZulu replies                                             | Blocked on D6                                                                   |
| `MUNICIPAL_INBOUND_WEBHOOK_SECRET` + an inbound-mail provider or mailbox forwarder    | Render env + provider | Statement e-mails into municipal reconciliation (223)       | Not chosen; the webhook refuses all requests until set                          |
| Google Document AI (already used for bills)                                           | Render env            | Reading uploaded municipal statements                       | Optional: without it, statements are typed in from the document                 |
| `MUNICIPAL_INBOUND_DOMAIN` (with the secret above)                                    | Render env            | The `statements+<token>@<domain>` address shown to managers | Not set                                                                         |
| A named person to verify each municipal tariff schedule (`scripts/municipal-tariffs`) | Owner                 | Published-tariff checks (224)                               | 5 official schedules loaded unverified; pro-rating rule to confirm              |
| Authorised redacted real statements (eThekwini, Tshwane, Cape Town)                   | Owner                 | Parser validation per municipality                          | Not provided; pilot starts with manual entry (`docs/MUNICIPAL_PILOT_SCRIPT.md`) |
| Real municipal statements from the pilot municipalities                               | Owner                 | Validating the statement parser                             | Needed before relying on automatic extraction                                   |

## 7. Consent requirements (POPIA and Meta)

- **Business-initiated templates** (reminders, notices) need the tenant's opt-in under Meta policy
  and a lawful basis under POPIA. The platform now records consent per tenant
  (`tenant_consent_events`, append-only), and STOP/START also writes to it.
- **Recommended for the pilot:** `require_recorded_consent = true`, so tenants without a recorded
  opt-in receive no automatic templates. Consent can be recorded by the tenant in the portal, by
  staff with evidence (e.g. "signed lease clause 14, 2026-11-01"), or by the tenant replying START.
- **Free-text replies** are sent only within 24 hours of the tenant's own message. The outbox
  re-checks this before every retry.
- **Privacy notice:** state the WhatsApp number used, what the assistant does, that messages are
  stored and seen by property staff, the retention period, and how to stop (STOP). Add the AI
  vendor and cross-border transfer only if AI mode is enabled (D5).
- **Retention:** message payloads kept for a retry are cleared on send. Dead-letter payloads are
  cleared after 30 days.
- **Gap (TD-92):** the account-deletion flow (migration 174) predates the conversation tables, so
  it does not yet anonymise `tenant_conversation_messages`, `whatsapp_messages` bodies or the
  consent log. A retention period for conversation history has not been set. Both are needed
  before a general launch; acceptable for a supervised pilot with consenting tenants.
