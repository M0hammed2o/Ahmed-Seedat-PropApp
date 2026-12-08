-- Audit 2026-11-21, SEC-01 (migration 217): the daily job's SECURITY DEFINER listing functions
-- must be callable by the service role only. Before 217, anon (the public key) could read every
-- organisation's rent schedules, leases and trial orgs through them.
begin;
select plan(13);

select ok(not has_function_privilege('anon', 'public.rent_schedules_due_soon(integer)', 'execute'),
  'anon cannot execute rent_schedules_due_soon');
select ok(not has_function_privilege('authenticated', 'public.rent_schedules_due_soon(integer)', 'execute'),
  'authenticated cannot execute rent_schedules_due_soon');
select ok(has_function_privilege('service_role', 'public.rent_schedules_due_soon(integer)', 'execute'),
  'service_role can execute rent_schedules_due_soon');

select ok(not has_function_privilege('anon', 'public.rent_schedules_overdue_unreminded()', 'execute'),
  'anon cannot execute rent_schedules_overdue_unreminded');
select ok(not has_function_privilege('authenticated', 'public.rent_schedules_overdue_unreminded()', 'execute'),
  'authenticated cannot execute rent_schedules_overdue_unreminded');
select ok(has_function_privilege('service_role', 'public.rent_schedules_overdue_unreminded()', 'execute'),
  'service_role can execute rent_schedules_overdue_unreminded');

select ok(not has_function_privilege('anon', 'public.leases_expiring_unreminded(integer)', 'execute'),
  'anon cannot execute leases_expiring_unreminded');
select ok(not has_function_privilege('authenticated', 'public.leases_expiring_unreminded(integer)', 'execute'),
  'authenticated cannot execute leases_expiring_unreminded');
select ok(has_function_privilege('service_role', 'public.leases_expiring_unreminded(integer)', 'execute'),
  'service_role can execute leases_expiring_unreminded');

select ok(not has_function_privilege('anon', 'public.trials_expiring_soon(integer)', 'execute'),
  'anon cannot execute trials_expiring_soon');
select ok(not has_function_privilege('authenticated', 'public.trials_expiring_soon(integer)', 'execute'),
  'authenticated cannot execute trials_expiring_soon');
select ok(has_function_privilege('service_role', 'public.trials_expiring_soon(integer)', 'execute'),
  'service_role can execute trials_expiring_soon');

-- Behavioural check, not only the catalog: an anon call is refused outright.
set local role anon;
select throws_ok(
  'select * from public.rent_schedules_due_soon(3650)',
  '42501',
  null,
  'an anon RPC call to rent_schedules_due_soon is refused with insufficient_privilege'
);
reset role;

select * from finish();
rollback;
