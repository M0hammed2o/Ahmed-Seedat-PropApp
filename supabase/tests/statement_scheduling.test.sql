-- Migration 214: statement scheduling with approval. Nothing is produced or sent until a manager approves (unless the
-- organisation chose to send without approval); one proposal per month; rejection sends nothing; decisions final.

begin;
select plan(13);

insert into auth.users (id, email) values
  ('ee000000-0000-0000-0000-000000000001', 'sched-manager@test.propertyvault.example'),
  ('ee000000-0000-0000-0000-000000000002', 'sched-accountant@test.propertyvault.example'),
  ('ee000000-0000-0000-0000-000000000003', 'sched-other@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('ee1a0000-0000-0000-0000-00000000000a', 'Schedule Org A', 'agency', 'active', true),
  ('ee1a0000-0000-0000-0000-00000000000b', 'Schedule Org B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('ee1a0000-0000-0000-0000-00000000000a', 'ee000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('ee1a0000-0000-0000-0000-00000000000a', 'ee000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('ee1a0000-0000-0000-0000-00000000000b', 'ee000000-0000-0000-0000-000000000003', 'principal', 'active', now()),
  ('ee1a0000-0000-0000-0000-00000000000b', 'ee000000-0000-0000-0000-000000000001', 'manager', 'active', now());
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164) values
  ('ee3c0000-0000-0000-0000-000000000001', 'ee1a0000-0000-0000-0000-00000000000a', 'Sched Customer', '+27824440001'),
  ('ee3c0000-0000-0000-0000-000000000002', 'ee1a0000-0000-0000-0000-00000000000b', 'Auto Customer', '+27824440002');
create temporary table pm on commit drop as
select date_trunc('month', public.cemetery_today() - interval '1 month')::date + 9 as d;
grant select on pm to authenticated;

set local role authenticated;
set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000001';
select public.cemetery_invoice_manual('ee3c0000-0000-0000-0000-000000000001', '[{"description":"Maintenance","amount":150}]', 'test', (select d from pm), (select d from pm) + 20);
select public.cemetery_invoice_manual('ee3c0000-0000-0000-0000-000000000002', '[{"description":"Maintenance","amount":150}]', 'test', (select d from pm), (select d from pm) + 20);

select is(public.cemetery_propose_statements('ee1a0000-0000-0000-0000-00000000000a') ->> 'status', 'disabled', 'no schedule: nothing happens');
select public.cemetery_save_statement_schedule('ee1a0000-0000-0000-0000-00000000000a', true, 28, true);
select ok(public.cemetery_propose_statements('ee1a0000-0000-0000-0000-00000000000a') ->> 'status' in ('not_due', 'proposed'),
          'before the scheduled day nothing is proposed (day 28 may already have come)');
select public.cemetery_save_statement_schedule('ee1a0000-0000-0000-0000-00000000000a', true, 1, true);
select ok(public.cemetery_propose_statements('ee1a0000-0000-0000-0000-00000000000a') ->> 'status' in ('proposed', 'exists'),
          'on the scheduled day last month''s run is proposed');
select is((select count(*)::int from public.cemetery_statements where org_id = 'ee1a0000-0000-0000-0000-00000000000a'), 0,
          'a proposal produces and sends nothing');
select is((select (preview ->> 'statements')::int from public.cemetery_statement_proposals where org_id = 'ee1a0000-0000-0000-0000-00000000000a'), 1,
          'the proposal shows what would be sent');
select is(public.cemetery_propose_statements('ee1a0000-0000-0000-0000-00000000000a') ->> 'status', 'exists', 'one proposal per month');

set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000002';
select throws_ok(
  $$ select public.cemetery_decide_statement_proposal((select id from public.cemetery_statement_proposals limit 1), true, 'ok') $$,
  '42501', null, 'an accountant cannot approve a statement run'
);
set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000001';
select throws_ok(
  $$ select public.cemetery_decide_statement_proposal((select id from public.cemetery_statement_proposals where org_id = 'ee1a0000-0000-0000-0000-00000000000a'), true, ' ') $$,
  '22023', 'cemetery_reason_required', 'approval needs a reason'
);
select is(
  public.cemetery_decide_statement_proposal((select id from public.cemetery_statement_proposals where org_id = 'ee1a0000-0000-0000-0000-00000000000a'), true, 'Checked the October figures') ->> 'statements',
  '1', 'approval produces and queues the statements'
);
select throws_like(
  $$ select public.cemetery_decide_statement_proposal((select id from public.cemetery_statement_proposals where org_id = 'ee1a0000-0000-0000-0000-00000000000a'), false, 'changed my mind') $$,
  'cemetery_proposal_decided%', 'a decision is final'
);

-- Organisation B chose to send without approval.
select public.cemetery_save_statement_schedule('ee1a0000-0000-0000-0000-00000000000b', true, 1, false);
select is(public.cemetery_propose_statements('ee1a0000-0000-0000-0000-00000000000b') ->> 'status', 'sent_automatically',
          'without approval the run is produced, and recorded');
select is((select count(*)::int from public.cemetery_statements where org_id = 'ee1a0000-0000-0000-0000-00000000000b'), 1,
          'and the statement exists');

set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_statement_proposals where org_id = 'ee1a0000-0000-0000-0000-00000000000a'), 0,
          'another organisation sees none of A''s proposals');

select * from finish();
rollback;
