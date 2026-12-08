-- Migration 226: change stamping, fair due-list, backoff, dead letters, privileges.
begin;
select plan(14);

insert into public.organizations (id, legal_name, org_type, status, utilities_enabled) values
  ('d2260000-0000-0000-0000-00000000000a', 'M226 Org A', 'agency', 'active', true),
  ('d2260000-0000-0000-0000-00000000000b', 'M226 Org B', 'agency', 'active', true),
  ('d2260000-0000-0000-0000-00000000000c', 'M226 Org C (utilities off)', 'agency', 'active', false);
insert into public.properties (id, org_id, nickname, address_line1, city) values
  ('d2260000-0000-0000-0000-0000000000a1', 'd2260000-0000-0000-0000-00000000000a', 'M226 A1', '1 St', 'Durban'),
  ('d2260000-0000-0000-0000-0000000000b1', 'd2260000-0000-0000-0000-00000000000b', 'M226 B1', '2 St', 'Durban'),
  ('d2260000-0000-0000-0000-0000000000c1', 'd2260000-0000-0000-0000-00000000000c', 'M226 C1', '3 St', 'Durban');
-- Org A has three accounts, org B one, org C one (utilities disabled).
insert into public.municipal_accounts (id, org_id, property_id, municipality_code, account_number) values
  ('d2260000-0000-0000-0000-000000000a01', 'd2260000-0000-0000-0000-00000000000a', 'd2260000-0000-0000-0000-0000000000a1', 'ethekwini', 'M226-A-1'),
  ('d2260000-0000-0000-0000-000000000a02', 'd2260000-0000-0000-0000-00000000000a', 'd2260000-0000-0000-0000-0000000000a1', 'ethekwini', 'M226-A-2'),
  ('d2260000-0000-0000-0000-000000000a03', 'd2260000-0000-0000-0000-00000000000a', 'd2260000-0000-0000-0000-0000000000a1', 'ethekwini', 'M226-A-3'),
  ('d2260000-0000-0000-0000-000000000b01', 'd2260000-0000-0000-0000-00000000000b', 'd2260000-0000-0000-0000-0000000000b1', 'ethekwini', 'M226-B-1'),
  ('d2260000-0000-0000-0000-000000000c01', 'd2260000-0000-0000-0000-00000000000c', 'd2260000-0000-0000-0000-0000000000c1', 'ethekwini', 'M226-C-1');
insert into public.municipal_statements (org_id, property_id, account_id, source, statement_date, period_start, period_end, opening_balance, closing_balance)
select a.org_id, a.property_id, a.id, 'manual', '2026-10-28', '2026-09-25', '2026-10-25', 0, 100 from public.municipal_accounts a where a.account_number like 'M226-%';
-- Confirm directly (no auth context in this test): the trigger fires on the status change.
update public.municipal_accounts set reconcile_input_changed_at = '2026-01-01' where account_number like 'M226-%';
select set_config('proplyst.municipal_transition', 'on', true);
update public.municipal_statements set status = 'confirmed', confirmed_at = now() where account_id in (select id from public.municipal_accounts where account_number like 'M226-%');

select ok((select bool_and(reconcile_input_changed_at > '2026-01-02') from public.municipal_accounts where account_number like 'M226-%'),
  'confirming a statement stamps the account as changed');

create temp table due as select * from public.municipal_due_accounts(50) where account_id::text like 'd2260000%';
select is((select count(*)::int from due), 4, 'never-reconciled accounts of utilities-enabled orgs are due (utilities-off org excluded)');
select is((select count(*)::int from (select * from public.municipal_due_accounts(50) where account_id::text like 'd2260000%' limit 2) x
            where x.org_id = 'd2260000-0000-0000-0000-00000000000b'), 1,
  'fairness: org B''s single account is among the first two, not after all three of org A''s');

-- A successful run after the change: no longer due.
update public.municipal_accounts set reconcile_last_success_at = now(), reconcile_last_attempt_at = now()
 where id = 'd2260000-0000-0000-0000-000000000a01';
select ok(not exists (select 1 from public.municipal_due_accounts(50) where account_id = 'd2260000-0000-0000-0000-000000000a01'),
  'an account reconciled after its last change is not due');
-- A new payment makes it due again.
insert into public.municipal_account_payments (org_id, property_id, account_id, paid_on, amount)
values ('d2260000-0000-0000-0000-00000000000a', 'd2260000-0000-0000-0000-0000000000a1', 'd2260000-0000-0000-0000-000000000a01', '2026-11-01', 500);
update public.municipal_accounts set reconcile_last_success_at = now() - interval '1 second' where id = 'd2260000-0000-0000-0000-000000000a01';
select ok(exists (select 1 from public.municipal_due_accounts(50) where account_id = 'd2260000-0000-0000-0000-000000000a01'),
  'recording a payment makes the account due again');

-- Least recently attempted first: a02 attempted long ago comes before a03 attempted just now.
update public.municipal_accounts set reconcile_last_attempt_at = now() - interval '3 days' where id = 'd2260000-0000-0000-0000-000000000a02';
update public.municipal_accounts set reconcile_last_attempt_at = now() where id = 'd2260000-0000-0000-0000-000000000a03';
select ok((select array_position(array_agg(account_id), 'd2260000-0000-0000-0000-000000000a02')
             < array_position(array_agg(account_id), 'd2260000-0000-0000-0000-000000000a03')
             from public.municipal_due_accounts(50) where org_id = 'd2260000-0000-0000-0000-00000000000a'),
  'within an organisation, the least recently attempted account comes first (no starvation)');

-- Backoff and dead letter.
update public.municipal_accounts set reconcile_failures = 2, reconcile_next_attempt_at = now() + interval '2 hours'
 where id = 'd2260000-0000-0000-0000-000000000a02';
select ok(not exists (select 1 from public.municipal_due_accounts(50) where account_id = 'd2260000-0000-0000-0000-000000000a02'),
  'an account in failure backoff is not due');
update public.municipal_accounts set reconcile_failures = 8, reconcile_next_attempt_at = null
 where id = 'd2260000-0000-0000-0000-000000000a02';
select ok(not exists (select 1 from public.municipal_due_accounts(50) where account_id = 'd2260000-0000-0000-0000-000000000a02'),
  'after 8 consecutive failures the account is parked');
select is((select failures from public.municipal_reconcile_dead_letters() where account_id = 'd2260000-0000-0000-0000-000000000a02'), 8,
  'and reported as a dead letter');

-- Settings change stamps; an unrelated update does not.
update public.municipal_accounts set reconcile_input_changed_at = '2026-01-01' where id = 'd2260000-0000-0000-0000-000000000b01';
update public.municipal_accounts set account_holder = 'x' where id = 'd2260000-0000-0000-0000-000000000b01';
select is((select reconcile_input_changed_at from public.municipal_accounts where id = 'd2260000-0000-0000-0000-000000000b01'),
  '2026-01-01'::timestamptz, 'an unrelated account edit does not stamp');
update public.municipal_accounts set balance_tolerance = 2 where id = 'd2260000-0000-0000-0000-000000000b01';
select ok((select reconcile_input_changed_at > '2026-01-02' from public.municipal_accounts where id = 'd2260000-0000-0000-0000-000000000b01'),
  'changing a reconciliation tolerance stamps');

select ok((select count(*) from public.municipal_due_accounts(3)) <= 3, 'the limit is honoured');
select ok(not has_function_privilege('authenticated', 'public.municipal_due_accounts(integer)', 'execute'), 'clients cannot list due accounts');
select ok(not has_function_privilege('anon', 'public.municipal_reconcile_dead_letters()', 'execute'), 'anon cannot list dead letters');

select * from finish();
rollback;
