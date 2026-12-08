-- Migration 221: outbox claim/backoff/dead-letter, consent log, preferences, privileges.
begin;
select plan(31);

insert into auth.users (id, email) values
  ('d2210000-0000-0000-0000-000000000001', 'm221-principal@test.propertyvault.example'),
  ('d2210000-0000-0000-0000-000000000002', 'm221-tenant@test.propertyvault.example'),
  ('d2210000-0000-0000-0000-000000000003', 'm221-other-principal@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000001';
select public.create_organization('M221 Org', 'agency');
set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000003';
select public.create_organization('M221 Other', 'agency');
reset role;
select public.activate_trial_after_payment(id) from public.organizations where legal_name in ('M221 Org', 'M221 Other');
insert into public.tenants (org_id, full_name, status, user_id)
select id, 'M221 Tenant', 'active', 'd2210000-0000-0000-0000-000000000002' from public.organizations where legal_name = 'M221 Org';
select set_config('m221.tenant', (select id::text from public.tenants where full_name = 'M221 Tenant'), true);
select set_config('m221.org', (select id::text from public.organizations where legal_name = 'M221 Org'), true);

-- ==== privileges ====
select ok(not has_function_privilege('authenticated', 'public.whatsapp_claim_outbox(integer)', 'execute'), 'authenticated cannot claim the outbox');
select ok(not has_function_privilege('anon', 'public.whatsapp_record_send_result(uuid, boolean, text, text, boolean)', 'execute'), 'anon cannot record send results');
select ok(not has_function_privilege('authenticated', 'public.whatsapp_cancel_queued(uuid, text)', 'execute'), 'authenticated cannot cancel messages');
select ok(not has_table_privilege('authenticated', 'public.system_job_runs', 'select'), 'job runs are not readable by clients');
select ok(not has_table_privilege('authenticated', 'public.whatsapp_sender_contexts', 'select'), 'sender contexts are not readable by clients');

-- ==== outbox ====
insert into public.whatsapp_messages (org_id, direction, to_number, from_number, related_entity_type, related_entity_id,
  template_name, status, message_kind, payload, next_attempt_at)
values (current_setting('m221.org')::uuid, 'outbound', '+27820000221', '+27000000000', 'rent_schedule', gen_random_uuid(),
  'rent_overdue_notice', 'queued', 'template', '{"variables":{"a":"1"}}', now() - interval '1 minute');
select set_config('m221.msg', (select id::text from public.whatsapp_messages where to_number = '+27820000221'), true);

set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select is((select count(*)::int from public.whatsapp_claim_outbox(10) c where c.id = current_setting('m221.msg')::uuid), 1, 'a due message is claimed');
select is((select count(*)::int from public.whatsapp_claim_outbox(10) c where c.id = current_setting('m221.msg')::uuid), 0, 'a leased message is not claimed twice');
select is((select attempt_count from public.whatsapp_messages where id = current_setting('m221.msg')::uuid), 1, 'claim counts the attempt');

select is((public.whatsapp_record_send_result(current_setting('m221.msg')::uuid, false, null, 'HTTP 503', false)).status::text, 'queued', 'a transient failure stays queued');
select ok((select next_attempt_at > now() from public.whatsapp_messages where id = current_setting('m221.msg')::uuid), 'and is scheduled for a later retry');
select is((select count(*)::int from public.whatsapp_claim_outbox(10) c where c.id = current_setting('m221.msg')::uuid), 0, 'not claimed before its retry time');

-- Exhaust the retries.
reset role;
update public.whatsapp_messages set attempt_count = 4, next_attempt_at = now() - interval '1 second', lease_until = null where id = current_setting('m221.msg')::uuid;
set local role service_role;
select is((select count(*)::int from public.whatsapp_claim_outbox(10) c where c.id = current_setting('m221.msg')::uuid), 1, 'the retry is claimed when due');
select is((public.whatsapp_record_send_result(current_setting('m221.msg')::uuid, false, null, 'HTTP 503', false)).failure_reason, 'retries_exhausted', 'the 5th failure dead-letters');
select ok((select dead_lettered_at is not null and payload ? 'variables' from public.whatsapp_messages where id = current_setting('m221.msg')::uuid), 'a dead-lettered template keeps its variables for a manager re-queue');

-- A second message: success path and idempotency.
reset role;
insert into public.whatsapp_messages (org_id, direction, to_number, from_number, related_entity_type, related_entity_id,
  template_name, status, message_kind, payload)
values (current_setting('m221.org')::uuid, 'outbound', '+27820000222', '+27000000000', 'rent_schedule', gen_random_uuid(),
  'rent_overdue_notice', 'queued', 'template', '{"variables":{"a":"1"}}');
select set_config('m221.msg2', (select id::text from public.whatsapp_messages where to_number = '+27820000222'), true);
set local role service_role;
select is((public.whatsapp_record_send_result(current_setting('m221.msg2')::uuid, true, 'wamid.ok', null, false)).status::text, 'sent', 'success marks the message sent');
select is((public.whatsapp_record_send_result(current_setting('m221.msg2')::uuid, false, null, 'late', true)).status::text, 'sent', 'a late failure report does not undo a sent message');
reset role;

-- Requeue: only a manager of the org, only dead letters.
set local "request.jwt.claim.role" = 'authenticated';
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000003';
select throws_ok($$ select public.whatsapp_requeue_dead_letter(current_setting('m221.msg')::uuid, '{"a":"1"}') $$, 'P0002', null, 'another org cannot requeue');
set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000001';
select throws_ok($$ select public.whatsapp_requeue_dead_letter(current_setting('m221.msg2')::uuid, '{"a":"1"}') $$, 'P0001', null, 'a sent message cannot be requeued');
select isnt(public.whatsapp_requeue_dead_letter(current_setting('m221.msg')::uuid), null, 'the principal can requeue a dead letter (kept variables) as a new row');
reset role;
select ok((select payload is null from public.whatsapp_messages where id = current_setting('m221.msg')::uuid), 're-queueing clears the old row''s payload');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000001';

-- ==== whatsapp_messages visibility: managers only ====
reset role;
insert into auth.users (id, email) values ('d2210000-0000-0000-0000-000000000004', 'm221-viewer@test.propertyvault.example');
insert into public.organization_members (org_id, user_id, role, status, joined_at)
values (current_setting('m221.org')::uuid, 'd2210000-0000-0000-0000-000000000004', 'viewer', 'active', now());
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000004';
select is((select count(*)::int from public.whatsapp_messages), 0, 'a viewer cannot read WhatsApp message bodies');
set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000001';
select ok((select count(*) from public.whatsapp_messages) >= 2, 'the principal can read the org''s messages');

-- ==== consent ====
set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000002';
select throws_ok($$ select public.record_tenant_consent(current_setting('m221.tenant')::uuid, 'granted', 'stop_keyword') $$,
  '22023', null, 'a tenant cannot claim a WhatsApp-keyword source');
select is((public.record_tenant_consent(current_setting('m221.tenant')::uuid, 'granted', 'tenant_portal', 'v1')).whatsapp_consent, 'granted', 'a tenant can grant consent from the portal');
select is((public.set_tenant_communication_preferences(current_setting('m221.tenant')::uuid, '{"preferred_language":"zu"}')).preferred_language, 'zu', 'a tenant can choose isiZulu');
select throws_ok($$ select public.set_tenant_communication_preferences(current_setting('m221.tenant')::uuid, '{"preferred_language":"fr"}') $$, '22023', null, 'unsupported languages are refused');

set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000003';
select throws_ok($$ select public.record_tenant_consent(current_setting('m221.tenant')::uuid, 'withdrawn', 'staff_recorded', null, 'phone call') $$,
  'P0002', null, 'another org cannot record consent for this tenant');
select is((select count(*)::int from public.tenant_consent_events), 0, 'another org cannot read the consent log');

set local "request.jwt.claim.sub" = 'd2210000-0000-0000-0000-000000000001';
select throws_ok($$ select public.record_tenant_consent(current_setting('m221.tenant')::uuid, 'withdrawn', 'staff_recorded', null, '') $$,
  '22023', null, 'staff must give evidence when recording consent');
reset role;
select throws_ok($$ delete from public.tenant_consent_events $$, '42501', null, 'the consent log is append-only');
select lives_ok($$ delete from public.tenants where id = current_setting('m221.tenant')::uuid $$,
  'deleting the tenant itself still works (its consent events go by cascade)');

select * from finish();
rollback;
