-- Migration 239 (TD-100): accounting cutover. Fictional data only. Derived from the requirement:
-- opening balances at an agreed date, approval, reconciliation preview, duplicate protection, deposits
-- not as receipts, evidence never posted, corrections by reversal, never both history and opening
-- balances for the same amounts.
begin;
select plan(48);

insert into auth.users (id, email) values
  ('d2390000-0000-0000-0000-000000000001', 'm239-principal@test.propertyvault.example'),
  ('d2390000-0000-0000-0000-000000000002', 'm239-accountant@test.propertyvault.example'),
  ('d2390000-0000-0000-0000-000000000003', 'm239-manager-x@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000001';
select public.create_organization('M239 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M239 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M239 Group'), 'M239 X', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
reset role;
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, v.l, 'vacant' from public.properties p, (values ('X1'), ('X2'), ('X3')) v(l) where p.nickname = 'M239 X';
insert into public.tenants (org_id, full_name)
select id, v.n from public.organizations, (values ('M239 One'), ('M239 Two'), ('M239 Three')) v(n) where legal_name = 'M239 Group';
-- Accountant with access to every property; manager with selected access.
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, v.u::uuid, v.r::public.organization_member_role, 'active', now(), v.m::public.property_access_mode
from public.organizations o, (values ('d2390000-0000-0000-0000-000000000002', 'accountant', 'all'),
                                     ('d2390000-0000-0000-0000-000000000003', 'manager', 'selected')) v(u, r, m)
where o.legal_name = 'M239 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, v.u::uuid, v.r::public.property_role, 'd2390000-0000-0000-0000-000000000001'
from public.properties p, (values ('d2390000-0000-0000-0000-000000000003', 'property_manager')) v(u, r)
where p.nickname = 'M239 X';
-- Three tenancies: L1 One, L2 Two, L3 Three (who already has an invoice before the cutover).
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, date '2026-06-01', 5000, 0, 'active', 'manual' from public.units u
where u.unit_label in ('X1', 'X2', 'X3') and u.property_id = (select id from public.properties where nickname = 'M239 X');
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l join public.units u on u.id = l.unit_id
join public.tenants t on t.full_name = case u.unit_label when 'X1' then 'M239 One' when 'X2' then 'M239 Two' else 'M239 Three' end
where l.org_id = (select id from public.organizations where legal_name = 'M239 Group');

create temp table m239 as select
  (select id from public.organizations where legal_name = 'M239 Group') as org,
  (select id from public.properties where nickname = 'M239 X') as px,
  (select id from public.tenants where full_name = 'M239 One') as t1,
  (select id from public.tenants where full_name = 'M239 Two') as t2,
  (select id from public.tenants where full_name = 'M239 Three') as t3,
  (select l.id from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'X1' and l.org_id = (select id from public.organizations where legal_name = 'M239 Group')) as l1,
  (select l.id from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'X2' and l.org_id = (select id from public.organizations where legal_name = 'M239 Group')) as l2,
  (select l.id from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'X3' and l.org_id = (select id from public.organizations where legal_name = 'M239 Group')) as l3,
  date '2026-11-30' as cut;
grant select on m239 to authenticated;

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000001';
select public.issue_manual_invoice(public.create_manual_invoice((select org from m239), (select l3 from m239), (select t3 from m239),
  date '2026-11-01', date '2026-11-07', 'H-1', 'November rent tracked in Proplyst', null, '[{"description": "Rent", "quantity": 1, "unitPrice": 5000}]'::jsonb));
reset role;

select ok(not has_function_privilege('anon', 'public.create_accounting_cutover(uuid, date, text, text, text, uuid)', 'execute'),
  'anon cannot prepare a cutover');

-- ---- who may prepare
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000003';
select throws_ok($$ select public.create_accounting_cutover((select org from m239), (select cut from m239), 'Cutover') $$,
  '42501', null, 'a manager with selected property access cannot prepare a cutover');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000002';
select throws_ok($$ select public.create_accounting_cutover((select org from m239), current_date + 5, 'Cutover') $$,
  '22023', 'invalid_field: the cutover date must be today or earlier', 'a future cutover date is refused');
create temp table m239c as select public.create_accounting_cutover((select org from m239), (select cut from m239),
  'Move from spreadsheet', 'Fictional schedule November 2026', 'sheet-sha-0001') as c1;
select throws_ok($$ select public.set_accounting_cutover_lines((select c1 from m239c), '[{"kind": "bogus", "amount": 1}]') $$,
  '22023', null, 'unknown line kinds are refused');
select throws_ok($$ select public.set_accounting_cutover_lines((select c1 from m239c),
  jsonb_build_array(jsonb_build_object('kind', 'tenant_debit', 'amount', 10, 'tenantId', gen_random_uuid(), 'leaseId', (select l1 from m239)))) $$,
  '22023', null, 'a tenant outside the organisation is refused');
select throws_ok($$ select public.set_accounting_cutover_lines((select c1 from m239c),
  jsonb_build_array(jsonb_build_object('kind', 'tenant_debit', 'amount', -10, 'tenantId', (select t1 from m239), 'leaseId', (select l1 from m239)))) $$,
  '22023', null, 'negative amounts are refused (credits are their own line kind)');
select is(public.set_accounting_cutover_lines((select c1 from m239c), jsonb_build_array(
  jsonb_build_object('kind', 'tenant_debit', 'category', 'rent', 'tenantId', (select t1 from m239), 'leaseId', (select l1 from m239), 'amount', 5000, 'description', 'Rent arrears', 'sourceReference', 'Sched!R6'),
  jsonb_build_object('kind', 'tenant_debit', 'category', 'utilities', 'tenantId', (select t1 from m239), 'leaseId', (select l1 from m239), 'amount', 750.50, 'description', 'Utilities arrears', 'sourceReference', 'Sched!R6'),
  jsonb_build_object('kind', 'tenant_credit', 'tenantId', (select t2 from m239), 'leaseId', (select l2 from m239), 'amount', 1200, 'description', 'Paid in advance', 'sourceReference', 'Sched!R7'),
  jsonb_build_object('kind', 'deposit_held', 'tenantId', (select t1 from m239), 'leaseId', (select l1 from m239), 'amount', 10000, 'description', 'Deposit held'),
  jsonb_build_object('kind', 'unallocated_receipt', 'propertyId', (select px from m239), 'amount', 300, 'description', 'Unidentified EFT'),
  jsonb_build_object('kind', 'historical_receipt', 'tenantId', (select t1 from m239), 'amount', 4000, 'description', 'October receipt', 'evidenceDate', '2026-10-28'),
  jsonb_build_object('kind', 'tenant_debit', 'tenantId', (select t3 from m239), 'leaseId', (select l3 from m239), 'amount', 999, 'description', 'Arrears'),
  jsonb_build_object('kind', 'tenant_debit', 'tenantId', (select t2 from m239), 'leaseId', (select l2 from m239), 'amount', 50, 'description', 'Disputed', 'status', 'excluded', 'exclusionReason', 'Tenant disputes this amount')
)), 8, 'a draft takes its lines');
reset role;

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000003';
select is((select count(*) from public.accounting_cutovers where org_id = (select org from m239)), 0::bigint,
  'a selected-access manager cannot read the cutover');
reset role;

-- ---- preview and blocking findings
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000002';
create temp table m239p as select public.accounting_cutover_preview((select c1 from m239c)) as p;
select is(((select p from m239p)->'totals'->>'openingReceivables')::numeric, 6749.50, 'receivables total the included debits');
select is(((select p from m239p)->'totals'->>'historicalReceiptsEvidence')::numeric, 4000::numeric, 'evidence is totalled separately');
select ok(exists (select 1 from jsonb_array_elements((select p from m239p)->'issues') e
                  where e->>'code' = 'tenant_has_history' and (e->>'line')::int = 7 and e->>'severity' = 'blocking'),
  'an opening balance for a tenant already invoiced in Proplyst before the cutover is blocked (never both)');
select is(((select p from m239p)->'counts'->>'excludedAmount')::numeric, 50::numeric, 'excluded lines are reported');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000001';
select throws_ok($$ select public.approve_accounting_cutover((select c1 from m239c)) $$,
  '22023', 'cutover_blocked: resolve the blocking findings before approving', 'a cutover with blocking findings cannot be approved');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000002';
-- Exclude line 7 by resubmitting the lines with it excluded.
select public.set_accounting_cutover_lines((select c1 from m239c), (
  select jsonb_agg(case when l.line_no = 7
      then jsonb_build_object('kind', l.kind, 'tenantId', l.tenant_id, 'leaseId', l.lease_id, 'amount', l.amount, 'description', l.description,
                              'status', 'excluded', 'exclusionReason', 'Already invoiced in Proplyst')
      else jsonb_build_object('kind', l.kind, 'category', l.category, 'tenantId', l.tenant_id, 'leaseId', l.lease_id, 'propertyId', l.property_id,
                              'amount', l.amount, 'description', l.description, 'sourceReference', l.source_reference,
                              'evidenceDate', l.evidence_date, 'status', l.status, 'exclusionReason', l.exclusion_reason) end order by l.line_no)
  from public.accounting_cutover_lines l where l.cutover_id = (select c1 from m239c)));
create temp table m239q as select public.accounting_cutover_preview((select c1 from m239c)) as p;
select is(((select p from m239q)->>'blocking')::int, 0, 'no blocking findings once the history line is excluded');
select is((select sum((e->>'debit')::numeric) from jsonb_array_elements((select p from m239q)->'ledger') e),
          (select sum((e->>'credit')::numeric) from jsonb_array_elements((select p from m239q)->'ledger') e),
  'the proposed ledger impact balances');
select is((select (e->>'credit')::numeric from jsonb_array_elements((select p from m239q)->'ledger') e where e->>'code' = '3900'), 4250.50,
  'opening balance equity takes the net (5,750.50 owed - 1,200 credit - 300 unallocated)');
select throws_ok($$ select public.approve_accounting_cutover((select c1 from m239c)) $$,
  '42501', null, 'the preparer cannot approve their own cutover unless they are the principal');
reset role;

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000001';
select lives_ok($$ select public.approve_accounting_cutover((select c1 from m239c), 'Checked against the signed-off schedule') $$,
  'the principal approves');
reset role;
select is((select self_approved from public.accounting_cutovers where id = (select c1 from m239c)), false, 'four-eyes approval is recorded');
select is((select count(*) from public.invoices where org_id = (select org from m239) and source = 'opening_balance'), 0::bigint,
  'approval posts nothing');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000002';
select throws_ok($$ select public.set_accounting_cutover_lines((select c1 from m239c), '[]') $$,
  '22023', null, 'an approved cutover cannot be edited without reopening');
create temp table m239r as select public.post_accounting_cutover((select c1 from m239c)) as r;
select is((select r from m239r), '{"credits": 1, "deposits": 1, "invoices": 2, "unallocated": 1, "evidenceOnly": 1}'::jsonb,
  'posting creates two opening invoices, one credit, one deposit, one suspense entry and keeps the evidence unposted');
select throws_ok($$ select public.post_accounting_cutover((select c1 from m239c)) $$,
  '22023', null, 'a cutover posts once');
reset role;

select is((select count(*) from public.invoices where org_id = (select org from m239) and source = 'opening_balance'
           and status = 'issued' and period = (select cut from m239) and tenant_id = (select t1 from m239)), 2::bigint,
  'opening invoices are issued, dated the cutover date, for the right tenant');
select is((select sum(amount) from public.invoices where org_id = (select org from m239) and source = 'opening_balance'), 5750.50::numeric,
  'for the approved amounts');
select is((select sum(jl.debit) - sum(jl.credit) from public.journal_lines jl join public.journal_entries je on je.id = jl.journal_entry_id
           where je.org_id = (select org from m239) and je.source_type = 'adjustment'), 0::numeric, 'every cutover journal balances');
select is((select sum(jl.credit) - sum(jl.debit) from public.journal_lines jl join public.journal_entries je on je.id = jl.journal_entry_id
           join public.chart_of_accounts a on a.id = jl.account_id where je.org_id = (select org from m239) and a.code = '3900'), 4250.50::numeric,
  'opening balance equity matches the preview');
select is((select current_balance from public.trust_ledgers where lease_id = (select l1 from m239)), 10000.00::numeric(12,2),
  'the deposit is held in the lease''s trust ledger');
select is((select entry_type::text from public.trust_ledger_entries e join public.trust_ledgers tl on tl.id = e.trust_ledger_id where tl.lease_id = (select l1 from m239)),
  'opening_balance', 'as an opening balance, not a deposit received');
select is((select count(*) from public.invoice_payments p join public.invoices i on i.id = p.invoice_id where i.org_id = (select org from m239)), 0::bigint,
  'no receipt was created for the deposit or anything else');
select is((select journal_entry_id from public.accounting_cutover_lines where cutover_id = (select c1 from m239c) and kind = 'historical_receipt'), null::uuid,
  'historical receipts are never posted');

-- ---- duplicates and the never-both rule on a second batch
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000002';
create temp table m239d as select public.create_accounting_cutover((select org from m239), (select cut from m239), 'Second try') as c2;
select public.set_accounting_cutover_lines((select c2 from m239d), jsonb_build_array(
  jsonb_build_object('kind', 'tenant_debit', 'category', 'rent', 'tenantId', (select t1 from m239), 'leaseId', (select l1 from m239), 'amount', 5000, 'description', 'Rent arrears again'),
  jsonb_build_object('kind', 'deposit_held', 'tenantId', (select t1 from m239), 'leaseId', (select l1 from m239), 'amount', 10000, 'description', 'Deposit again')));
select ok(exists (select 1 from jsonb_array_elements(public.accounting_cutover_preview((select c2 from m239d))->'issues') e where e->>'code' = 'already_in_other_cutover'),
  'the same balance cannot be brought in twice');
select ok(exists (select 1 from jsonb_array_elements(public.accounting_cutover_preview((select c2 from m239d))->'issues') e where e->>'code' = 'deposit_already_recorded'),
  'nor the same deposit');
reset role;
insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
values ((select org from m239), (select l2 from m239), date '2026-11-01', 5000, 'pending');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2390000-0000-0000-0000-000000000002';
select public.set_accounting_cutover_lines((select c2 from m239d), jsonb_build_array(
  jsonb_build_object('kind', 'tenant_debit', 'tenantId', (select t2 from m239), 'leaseId', (select l2 from m239), 'amount', 5000, 'description', 'November rent')));
select ok(exists (select 1 from jsonb_array_elements(public.accounting_cutover_preview((select c2 from m239d))->'issues') e where e->>'code' = 'tenant_has_history'),
  'rent already tracked in Proplyst before the cutover also blocks an opening balance (never both)');
select lives_ok($$ select public.cancel_accounting_cutover((select c2 from m239d)) $$, 'a draft can be cancelled');

-- ---- opening invoices are collected normally but cannot be voided or forged
select throws_ok($$ select public.void_invoice((select id from public.invoices where org_id = (select org from m239) and source = 'opening_balance' and amount = 5000), 'oops') $$,
  '42501', null, 'an opening invoice cannot be voided directly');
select throws_ok($$ insert into public.invoices (org_id, lease_id, tenant_id, period, amount, status, source, invoice_number)
                    values ((select org from m239), (select l1 from m239), (select t1 from m239), current_date, 1, 'draft', 'opening_balance', 'X-1') $$,
  '42501', null, 'an opening invoice cannot be created outside a cutover');
select lives_ok($$ select public.record_invoice_payment((select id from public.invoices where org_id = (select org from m239) and source = 'opening_balance' and amount = 5000),
  1000, current_date, 'eft', 'ARREARS-1', null) $$, 'arrears are paid through the normal payment flow');
select throws_ok($$ select public.reverse_accounting_cutover((select c1 from m239c), 'test') $$,
  '22023', null, 'a cutover with payments against it cannot be reversed');

-- ---- opening credits
create temp table m239i as select public.create_manual_invoice((select org from m239), (select l2 from m239), (select t2 from m239),
  current_date, current_date + 7, 'DEC', 'December rent', null, '[{"description": "Rent", "quantity": 1, "unitPrice": 2000}]'::jsonb) as inv;
select public.issue_manual_invoice((select inv from m239i));
create temp table m239a as select public.apply_opening_credit((select id from public.accounting_cutover_lines where cutover_id = (select c1 from m239c) and kind = 'tenant_credit'),
  (select inv from m239i), 500) as pay;
select is((select credit_applied from public.accounting_cutover_lines where cutover_id = (select c1 from m239c) and kind = 'tenant_credit'), 500.00::numeric(12,2),
  'an opening credit can be applied to a later invoice');
select throws_ok($$ select public.apply_opening_credit((select id from public.accounting_cutover_lines where cutover_id = (select c1 from m239c) and kind = 'tenant_credit'),
  (select inv from m239i), 800) $$, '22023', null, 'never more than the remaining credit');
select throws_ok($$ select public.reverse_invoice_payment((select pay from m239a), 'oops') $$,
  '42501', null, 'a credit application cannot be reversed as if it were cash');
select lives_ok($$ select public.reverse_opening_credit_application((select pay from m239a), 'Applied to the wrong month') $$,
  'it is reversed through its own path');
select is((select credit_applied from public.accounting_cutover_lines where cutover_id = (select c1 from m239c) and kind = 'tenant_credit'), 0.00::numeric(12,2),
  'and the credit is available again');

-- ---- reversal
select public.reverse_invoice_payment((select p.id from public.invoice_payments p join public.invoices i on i.id = p.invoice_id
  where i.source = 'opening_balance' and i.org_id = (select org from m239) and p.reversed_at is null), 'Bounced');
select lives_ok($$ select public.reverse_accounting_cutover((select c1 from m239c), 'Wrong cutover date agreed') $$,
  'a posted cutover is reversed once nothing depends on it');
reset role;
select is((select count(*) from public.invoices where org_id = (select org from m239) and source = 'opening_balance' and voided_at is null), 0::bigint,
  'its opening invoices are voided, not deleted');
select is((select coalesce(sum(jl.credit) - sum(jl.debit), 0) from public.journal_lines jl join public.journal_entries je on je.id = jl.journal_entry_id
           join public.chart_of_accounts a on a.id = jl.account_id where je.org_id = (select org from m239) and a.code = '3900'), 0::numeric,
  'its journals are reversed, so opening balance equity is back to zero');
select is((select current_balance from public.trust_ledgers where lease_id = (select l1 from m239)), 0.00::numeric(12,2),
  'and the deposit is no longer held');

select * from finish();
rollback;
