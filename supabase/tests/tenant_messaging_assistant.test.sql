-- Migration 219: tenant conversations, assistant actions and settings -- isolation and permission checks.
begin;
select plan(24);

insert into auth.users (id, email) values
  ('d2190000-0000-0000-0000-000000000001', 'm219-principal-a@test.propertyvault.example'),
  ('d2190000-0000-0000-0000-000000000002', 'm219-viewer-a@test.propertyvault.example'),
  ('d2190000-0000-0000-0000-000000000003', 'm219-agent-a@test.propertyvault.example'),
  ('d2190000-0000-0000-0000-000000000004', 'm219-principal-b@test.propertyvault.example'),
  ('d2190000-0000-0000-0000-000000000005', 'm219-selected-agent-a@test.propertyvault.example');

-- Org A (two properties) and org B.
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000001';
select isnt((select public.create_organization('M219 Org A', 'agency')), null, 'org A created');
set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000004';
select isnt((select public.create_organization('M219 Org B', 'agency')), null, 'org B created');
reset role;
select public.activate_trial_after_payment(id) from public.organizations where legal_name in ('M219 Org A', 'M219 Org B');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M219 Org A'),
  'M219 A Property 1', '1 St', 'Durban', 'ZA', 'house'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M219 Org A'),
  'M219 A Property 2', '2 St', 'Durban', 'ZA', 'house'::public.property_type);
reset role;

-- property_access_mode 'selected' (084): without it a new member is granted every property automatically.
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, u.id::uuid, u.role::public.organization_member_role, 'active', now(), 'selected'
from public.organizations o,
     (values ('d2190000-0000-0000-0000-000000000002', 'viewer'),
             ('d2190000-0000-0000-0000-000000000003', 'agent'),
             ('d2190000-0000-0000-0000-000000000005', 'agent')) as u(id, role)
where o.legal_name = 'M219 Org A';

-- Viewer and agent get access to property 1; the "selected" agent only to property 2.
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, u.id::uuid, u.prole::public.property_role, 'd2190000-0000-0000-0000-000000000001'
from public.properties p,
     (values ('d2190000-0000-0000-0000-000000000002', 'read_only', 'M219 A Property 1'),
             ('d2190000-0000-0000-0000-000000000003', 'property_manager', 'M219 A Property 1'),
             ('d2190000-0000-0000-0000-000000000005', 'property_manager', 'M219 A Property 2')) as u(id, prole, nick)
where p.nickname = u.nick
on conflict (property_id, user_id) do nothing;

insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, 'M219 U1', 'occupied' from public.properties p where p.nickname = 'M219 A Property 1';
insert into public.tenants (org_id, full_name, status)
select id, 'M219 Tenant A', 'active' from public.organizations where legal_name = 'M219 Org A';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, current_date - 30, 6000, 0, 'active', 'manual' from public.units u where u.unit_label = 'M219 U1';
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l join public.units u on u.id = l.unit_id and u.unit_label = 'M219 U1'
join public.tenants t on t.full_name = 'M219 Tenant A';

insert into public.tenant_conversations (org_id, tenant_id, phone_e164, last_inbound_at)
select t.org_id, t.id, '+27820000219', now() from public.tenants t where t.full_name = 'M219 Tenant A';
insert into public.tenant_conversation_messages (org_id, conversation_id, direction, sender, body, status, provider_message_id)
select c.org_id, c.id, 'inbound', 'tenant', 'How much do I owe?', 'received', 'wamid.m219-1' from public.tenant_conversations c
where c.phone_e164 = '+27820000219';
insert into public.assistant_actions (org_id, conversation_id, tenant_id, source, kind, status, payload)
select c.org_id, c.id, c.tenant_id, 'tenant_assistant', 'create_maintenance_ticket', 'proposed', '{"summary":"Leaking tap"}'
from public.tenant_conversations c where c.phone_e164 = '+27820000219';

-- ==== Privileges ====
select ok(not has_function_privilege('anon', 'public.tenant_conversation_set_state(uuid, text)', 'execute'), 'anon cannot change conversation state');
select ok(not has_function_privilege('anon', 'public.assistant_action_decide(uuid, boolean)', 'execute'), 'anon cannot decide actions');
select ok(not has_function_privilege('anon', 'public.upsert_tenant_messaging_settings(uuid, jsonb)', 'execute'), 'anon cannot change settings');
select ok(not has_function_privilege('anon', 'public.tenant_conversation_record_staff_reply(uuid, text)', 'execute'), 'anon cannot record replies');

-- ==== Reads ====
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000002';
select is((select count(*) from public.tenant_conversations), 1::bigint, 'viewer with access to the tenant''s property sees the conversation');
select is((select count(*) from public.tenant_conversation_messages), 1::bigint, '...and its messages');
select is((select count(*) from public.whatsapp_channel_blocks), 0::bigint, 'the STOP list is not readable by staff');

set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000005';
select is((select count(*) from public.tenant_conversations), 0::bigint, 'agent restricted to another property does not see it');
select is((select count(*) from public.tenant_conversation_messages), 0::bigint, '...nor its messages');
select is((select count(*) from public.assistant_actions), 0::bigint, '...nor its actions');

set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000004';
select is((select count(*) from public.tenant_conversations), 0::bigint, 'another organisation sees nothing');
select is((select count(*) from public.assistant_actions), 0::bigint, 'another organisation sees no actions');

-- ==== Direct writes are refused (no client write policies) ====
set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000001';
select throws_ok(
  $$ insert into public.tenant_conversation_messages (org_id, conversation_id, direction, sender, body, status)
     select org_id, id, 'outbound', 'staff', 'x', 'sent' from public.tenant_conversations limit 1 $$,
  '42501', null, 'even the principal cannot insert messages directly'
);

-- ==== Staff functions ====
set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000002';
select throws_ok(
  $$ select public.tenant_conversation_set_state((select id from public.tenant_conversations limit 1), 'handover') $$,
  'P0002', null, 'a viewer cannot take a conversation over'
);

set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000003';
select is(
  (select (public.tenant_conversation_set_state((select id from public.tenant_conversations limit 1), 'handover')).state),
  'handover', 'an agent with property-manager access can take it over'
);
select isnt(
  public.tenant_conversation_record_staff_reply((select id from public.tenant_conversations limit 1), 'Hello, Sam here'),
  null, 'the agent can record a reply'
);
select throws_ok(
  $$ select public.assistant_action_decide((select id from public.assistant_actions limit 1), true) $$,
  'P0002', null, 'an agent cannot approve actions (manager+ only)'
);

reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000004';
select throws_ok(
  $$ select public.assistant_action_decide((select id from public.assistant_actions where payload ->> 'summary' = 'Leaking tap'), true) $$,
  'P0002', null, 'another organisation''s principal cannot approve it'
);

set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000001';
select is(
  (select (public.assistant_action_decide((select id from public.assistant_actions limit 1), true)).status),
  'approved', 'the principal approves it'
);
select throws_ok(
  $$ select public.assistant_action_decide((select id from public.assistant_actions limit 1), false) $$,
  'P0001', null, 'a decided action cannot be decided again'
);

select is(
  (select (public.upsert_tenant_messaging_settings((select id from public.organizations where legal_name = 'M219 Org A'),
     '{"assistant_mode":"rules","rent_due_days_before":5}'::jsonb)).rent_due_days_before),
  5, 'a principal can save settings'
);
set local "request.jwt.claim.sub" = 'd2190000-0000-0000-0000-000000000003';
select throws_ok(
  $$ select public.upsert_tenant_messaging_settings((select id from public.organizations where legal_name = 'M219 Org A'), '{"assistant_mode":"ai"}'::jsonb) $$,
  '42501', null, 'an agent cannot change settings'
);

select * from finish();
rollback;
