-- SEC-05 (migration 220): the public anon key may execute only an explicit allow-list of functions.
-- If this fails after adding a function, either revoke anon from it, or -- only for a deliberate
-- unauthenticated endpoint or an auth.uid()-keyed RLS predicate -- add it to the list below with a
-- reason in the migration.
begin;
select plan(17);

select is(
  (select coalesce(array_agg(p.proname::text order by p.proname::text), '{}')
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prokind = 'f'
     and has_function_privilege('anon', p.oid, 'execute')
     and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
     and p.proname::text <> all (array[
       -- unauthenticated token endpoints (apply page, tenant invitation page)
       'get_application_by_token', 'get_application_document_requirements_by_token',
       'record_application_document_upload', 'submit_application_by_token', 'get_tenant_invitation_context',
       -- RLS predicates keyed on auth.uid(); false/empty for anon
       'has_org_role', 'has_property_access', 'has_tenant_property_access', 'has_lease_property_access',
       'has_property_finance_write', 'has_lease_finance_write', 'has_property_operations_write', 'lease_property_id',
       'caller_accessible_property_ids', 'caller_accessible_lease_ids',
       'caller_tenant_ids', 'caller_is_tenant_of_lease', 'caller_is_tenant_of_unit', 'caller_is_tenant_of_property',
       'caller_platform_admin_id', 'lease_is_prepared_and_sent', 'tenant_can_view_property_announcement',
       'property_rule_property_id', 'org_commercially_active', 'owner_portal_property_restricted',
       'available_staff_seats', 'available_owner_slots'
     ])),
  '{}'::text[],
  'no function outside the allow-list is executable by anon'
);

select ok(not has_function_privilege('anon', 'public.compliance_requirements_due_soon(integer)', 'execute'), 'anon cannot list compliance requirements due soon');
select ok(not has_function_privilege('authenticated', 'public.compliance_requirements_due_soon(integer)', 'execute'), 'authenticated cannot either');
select ok(not has_function_privilege('authenticated', 'public.compliance_requirements_overdue_unreminded()', 'execute'), 'authenticated cannot list overdue compliance requirements');
select ok(not has_function_privilege('authenticated', 'public.expire_stale_subscription_checkouts(integer)', 'execute'), 'authenticated cannot expire checkouts');
select ok(not has_function_privilege('anon',
  'public.write_lifecycle_audit_event(uuid, public.audit_actor_type, uuid, text, text, uuid, jsonb, jsonb)', 'execute'),
  'anon cannot write audit events directly');
select ok(has_function_privilege('service_role', 'public.compliance_requirements_due_soon(integer)', 'execute'), 'the daily job (service role) still can');
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prorettype = 'trigger'::regtype
     and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
     and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')),
  0, 'no trigger function is directly executable by anon or authenticated');
select ok(has_function_privilege('authenticated', 'public.create_property(uuid, text, text, text, text, public.property_type, text, text, text, text, text, text)', 'execute'),
  'signed-in users keep EXECUTE on ordinary RPCs');
select ok(has_function_privilege('anon', 'public.get_tenant_invitation_context(text)', 'execute'), 'the invitation page still works signed out');

-- Default privileges: a function created by postgres from now on is not executable by anon.
create function public.m220_probe() returns int language sql as $$ select 1 $$;
select ok(not has_function_privilege('anon', 'public.m220_probe()', 'execute'), 'new functions are closed to anon by default');
select ok(has_function_privilege('authenticated', 'public.m220_probe()', 'execute'), 'new functions remain executable by authenticated');

-- Cross-organisation recurring cost write and deletion-blocker reads.
insert into auth.users (id, email) values
  ('d2200000-0000-0000-0000-0000000000a1', 'm220-allow-a@test.propertyvault.example'),
  ('d2200000-0000-0000-0000-0000000000b1', 'm220-allow-b@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-0000000000a1';
select public.create_organization('M220L Org A', 'agency');
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-0000000000b1';
select public.create_organization('M220L Org B', 'agency');
reset role;
select public.activate_trial_after_payment(id) from public.organizations where legal_name in ('M220L Org A', 'M220L Org B');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-0000000000a1';
select public.create_property((select id from public.organizations where legal_name = 'M220L Org A'),
  'M220L PA', '1 St', 'Durban', 'ZA', 'house'::public.property_type);
select public.set_recurring_property_cost((select id from public.organizations where legal_name = 'M220L Org A'),
  (select id from public.properties where nickname = 'M220L PA'), null, 'levy', 900, current_date - 10, null);
reset role;
select set_config('m220l.org_b', (select id::text from public.organizations where legal_name = 'M220L Org B'), true);
select set_config('m220l.pa', (select id::text from public.properties where nickname = 'M220L PA'), true);

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-0000000000b1';
select throws_ok(
  $$ select public.set_recurring_property_cost(current_setting('m220l.org_b')::uuid, current_setting('m220l.pa')::uuid,
       null, 'levy', null, current_date, null) $$,
  '42501', null, 'org B cannot retire org A''s recurring cost');
select throws_ok(
  $$ select public.get_property_deletion_blockers(current_setting('m220l.pa')::uuid) $$,
  '42501', null, 'org B cannot read org A''s deletion blockers');
reset role;
select is((select count(*)::int from public.recurring_property_costs where property_id = current_setting('m220l.pa')::uuid and effective_to is null),
  1, 'org A recurring cost is still current');

-- Audit writer: an outsider cannot write into org A's log; a member cannot name someone else.
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-0000000000b1';
select throws_ok(
  $$ select public.write_lifecycle_audit_event((select org_id from public.properties where id = current_setting('m220l.pa')::uuid),
       'user', auth.uid(), 'forged', 'properties', current_setting('m220l.pa')::uuid) $$,
  '42501', null, 'a non-member cannot write into another org''s audit log');
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-0000000000a1';
select throws_ok(
  $$ select public.write_lifecycle_audit_event((select org_id from public.properties where id = current_setting('m220l.pa')::uuid),
       'user', 'd2200000-0000-0000-0000-0000000000b1', 'impersonated', 'properties', current_setting('m220l.pa')::uuid) $$,
  '42501', null, 'a member cannot record another user as the actor');
reset role;

select * from finish();
rollback;
