-- Migration 232: membership-based billing / insight policies keep their exact meaning with the indexed helper.
begin;
select plan(10);

insert into auth.users (id, email) values
  ('d2320000-0000-0000-0000-0000000000a1', 'm232-active@test.propertyvault.example'),
  ('d2320000-0000-0000-0000-0000000000a2', 'm232-revoked@test.propertyvault.example'),
  ('d2320000-0000-0000-0000-0000000000a3', 'm232-invited@test.propertyvault.example'),
  ('d2320000-0000-0000-0000-0000000000a4', 'm232-outsider@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status) values
  ('d2320000-0000-0000-0000-0000000000b1', 'M232 Active', 'agency', 'active'),
  ('d2320000-0000-0000-0000-0000000000b2', 'M232 Suspended', 'agency', 'suspended'),
  ('d2320000-0000-0000-0000-0000000000b3', 'M232 Archived', 'agency', 'archived');
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('d2320000-0000-0000-0000-0000000000b1', 'd2320000-0000-0000-0000-0000000000a1', 'viewer', 'active', now()),
  ('d2320000-0000-0000-0000-0000000000b2', 'd2320000-0000-0000-0000-0000000000a1', 'manager', 'active', now()),
  ('d2320000-0000-0000-0000-0000000000b3', 'd2320000-0000-0000-0000-0000000000a1', 'manager', 'active', now()),
  ('d2320000-0000-0000-0000-0000000000b1', 'd2320000-0000-0000-0000-0000000000a2', 'manager', 'revoked', now()),
  ('d2320000-0000-0000-0000-0000000000b1', 'd2320000-0000-0000-0000-0000000000a3', 'manager', 'invited', null);
insert into public.portfolio_insights (id, org_id, insight_type, severity, message, data_source)
select ('d2320000-0000-0000-0000-0000000000c' || n)::uuid, o, 'rent_overdue', 'info', 'M232 insight', '{"source":"test"}'::jsonb
  from (values (1, 'd2320000-0000-0000-0000-0000000000b1'::uuid), (2, 'd2320000-0000-0000-0000-0000000000b2'::uuid),
               (3, 'd2320000-0000-0000-0000-0000000000b3'::uuid)) v(n, o);

create or replace function pg_temp.visible_orgs(p_user uuid) returns text language plpgsql as $$
declare v text;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  select string_agg(o.legal_name, ',' order by o.legal_name) into v
    from public.caller_active_member_org_ids() x join public.organizations o on o.id = x;
  perform set_config('role', 'postgres', true);
  return v;
end $$;

select is(pg_temp.visible_orgs('d2320000-0000-0000-0000-0000000000a1'), 'M232 Active,M232 Suspended',
  'an active member: their active and suspended organisations (billing stays visible), not the archived one');
select is(pg_temp.visible_orgs('d2320000-0000-0000-0000-0000000000a2'), null, 'a revoked membership gives nothing');
select is(pg_temp.visible_orgs('d2320000-0000-0000-0000-0000000000a3'), null, 'an invited (not yet accepted) membership gives nothing');
select is(pg_temp.visible_orgs('d2320000-0000-0000-0000-0000000000a4'), null, 'a non-member gets nothing');

-- The policies use the helper, and the helper is not callable anonymously.
select ok((select qual from pg_policies where tablename = 'organization_subscriptions' and policyname = 'organization_subscriptions_select_same_org')
          like '%caller_active_member_org_ids%', 'organization_subscriptions uses the helper');
select is((select count(*)::int from pg_policies where (coalesce(qual, '') || coalesce(with_check, '')) ilike '%organization_members%'), 0,
  'no policy sub-queries organization_members directly any more');
select ok(not has_function_privilege('anon', 'public.caller_active_member_org_ids()', 'execute'), 'anon cannot call the helper');

create or replace function pg_temp.dismiss_count() returns int language plpgsql as $$
declare n int;
begin
  update public.portfolio_insights set dismissed_at = now() where id::text like 'd2320000-0000-0000-0000-0000000000c%';
  get diagnostics n = row_count;
  return n;
end $$;
grant execute on function pg_temp.dismiss_count() to authenticated;
grant execute on function pg_temp.visible_orgs(uuid) to authenticated;

-- The insight dismiss (UPDATE) policy: an active member may dismiss their organisation's insight, an outsider may not.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d2320000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select is(pg_temp.dismiss_count(), 2,
  'an active member can dismiss insights of their active and suspended organisations');
set local "request.jwt.claims" = '{"sub":"d2320000-0000-0000-0000-0000000000a2","role":"authenticated"}';
select is(pg_temp.dismiss_count(), 0,
  'a revoked member cannot');
set local "request.jwt.claims" = '{"sub":"d2320000-0000-0000-0000-0000000000a4","role":"authenticated"}';
select is(pg_temp.dismiss_count(), 0,
  'nor can an outsider');
reset role;

select * from finish();
rollback;
