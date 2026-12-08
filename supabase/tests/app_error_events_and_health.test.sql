-- Migration 190 (TD-82): platform error tracking and the health check. Error groups are platform data: no
-- organisation member (or anon) can read or write them; the service role records occurrences grouped by fingerprint.

begin;
select plan(10);

select ok(
  not has_table_privilege('authenticated', 'public.app_error_events', 'SELECT')
  and not has_table_privilege('anon', 'public.app_error_events', 'SELECT')
  and not has_table_privilege('authenticated', 'public.app_error_events', 'INSERT'),
  'signed-in users and anon have no access to app_error_events'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.app_error_events'::regclass)
  and not exists (select 1 from pg_policy where polrelid = 'public.app_error_events'::regclass),
  'RLS is on with no policies (service role only)'
);
select ok(
  not has_function_privilege('authenticated', 'public.record_app_error(text, text, text, text, text, text, text, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.health_check()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.mark_app_error_alerted(text)', 'EXECUTE'),
  'the functions are not executable by signed-in users or anon'
);

set local role service_role;
select results_eq(
  $$ select occurrences, is_new from public.record_app_error('fp-test-0001', 'request', 'Error', 'first', '/api/x', 'GET', 'd1', 'stack') $$,
  $$ values (1::bigint, true) $$,
  'a new problem is recorded as a new group'
);
select results_eq(
  $$ select occurrences, is_new from public.record_app_error('fp-test-0001', 'request', 'Error', 'second', '/api/x', 'GET', 'd2', null) $$,
  $$ values (2::bigint, false) $$,
  'the same problem again increments its group'
);
select results_eq(
  $$ select message, digest, stack from public.app_error_events where fingerprint = 'fp-test-0001' $$,
  $$ values ('second'::text, 'd2'::text, 'stack'::text) $$,
  'the group keeps the latest message and digest and the last known stack'
);
select public.mark_app_error_alerted('fp-test-0001');
update public.app_error_events set resolved_at = now() where fingerprint = 'fp-test-0001';
select results_eq(
  $$ select occurrences, last_alerted_at is not null from public.record_app_error('fp-test-0001', 'request', 'Error', 'third', '/api/x', 'GET', null, null) $$,
  $$ values (3::bigint, true) $$,
  'the alert time is returned so the app can throttle alerts'
);
select is(
  (select resolved_at from public.app_error_events where fingerprint = 'fp-test-0001'),
  null, 'a resolved problem that happens again is re-opened'
);
select ok((public.health_check() ->> 'ok')::boolean, 'health_check answers for the service role');
reset role;

set local role authenticated;
select throws_ok($$ select public.health_check() $$, '42501', null, 'signed-in users cannot call health_check directly');
reset role;

select * from finish();
rollback;
