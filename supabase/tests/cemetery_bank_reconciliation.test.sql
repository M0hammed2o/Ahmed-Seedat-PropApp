-- Cemetery bank reconciliation (migration 196): import de-duplication (file and line), suggestions from references,
-- staff-confirmed matching that records an evidence-backed payment, one payment per bank line, debits and ignores,
-- immutability, roles and isolation.

begin;
select plan(24);

insert into auth.users (id, email) values
  ('b1000000-0000-0000-0000-000000000001', 'bank-a-accountant@test.propertyvault.example'),
  ('b1000000-0000-0000-0000-000000000002', 'bank-a-manager@test.propertyvault.example'),
  ('b1000000-0000-0000-0000-000000000003', 'bank-b-principal@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('b1b10000-0000-0000-0000-00000000000a', 'Bank Test A', 'agency', 'active', true),
  ('b1b10000-0000-0000-0000-00000000000b', 'Bank Test B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('b1b10000-0000-0000-0000-00000000000a', 'b1000000-0000-0000-0000-000000000001', 'accountant', 'active', now()),
  ('b1b10000-0000-0000-0000-00000000000a', 'b1000000-0000-0000-0000-000000000002', 'manager', 'active', now()),
  ('b1b10000-0000-0000-0000-00000000000b', 'b1000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name) values
  ('b1b11000-0000-0000-0000-000000000001', 'b1b10000-0000-0000-0000-00000000000a', 'Park A');
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('b1b12000-0000-0000-0000-000000000001', 'b1b10000-0000-0000-0000-00000000000a', 'b1b11000-0000-0000-0000-000000000001', 'A', 'Section A', 5);
select public.cemetery_generate_sites('b1b12000-0000-0000-0000-000000000001', 3, 5000);
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('b1b13000-0000-0000-0000-000000000001', 'b1b10000-0000-0000-0000-00000000000a', 'Holder One'),
  ('b1b13000-0000-0000-0000-000000000002', 'b1b10000-0000-0000-0000-00000000000a', 'Holder Two');
insert into public.cemetery_bank_accounts (id, org_id, label, bank, account_last4) values
  ('b1b14000-0000-0000-0000-000000000001', 'b1b10000-0000-0000-0000-00000000000a', 'FNB cheque', 'fnb', '1234');

set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'b1000000-0000-0000-0000-000000000002';
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'A-002'), 'b1b13000-0000-0000-0000-000000000002', 5000, public.cemetery_today() - 20);
select public.cemetery_invoice_manual('b1b13000-0000-0000-0000-000000000001', '[{"description":"Grave opening","amount":2300}]', 'Opening for burial', null, null, null, 'idem-bank-inv-1');

reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'b1000000-0000-0000-0000-000000000001';

create temporary table t_rows as select jsonb_build_array(
  jsonb_build_object('date', public.cemetery_today() - 3, 'amount', 2300, 'description', 'FNB APP PAYMENT FROM H ONE', 'reference', (select number from public.cemetery_invoices where idempotency_key = 'idem-bank-inv-1'), 'balance', 12300),
  jsonb_build_object('date', public.cemetery_today() - 2, 'amount', 1000, 'description', 'DEPOSIT', 'reference', 'A-002 maintenance', 'balance', 13300),
  jsonb_build_object('date', public.cemetery_today() - 2, 'amount', -450, 'description', 'BANK CHARGES', 'reference', '', 'balance', 12850),
  jsonb_build_object('date', public.cemetery_today() - 1, 'amount', 500, 'description', 'CASH DEPOSIT', 'reference', '', 'balance', 13350),
  jsonb_build_object('date', public.cemetery_today() - 1, 'amount', 500, 'description', 'CASH DEPOSIT', 'reference', '', 'balance', 13350)
) as rows;
grant select on t_rows to authenticated, service_role;

select throws_ok(
  $$select public.cemetery_import_bank_statement('b1b14000-0000-0000-0000-000000000001', repeat('1', 64), 'stmt-nov.csv', 'fnb_csv', (select rows from t_rows), 'b1000000-0000-0000-0000-000000000001')$$,
  '42501', null, 'a signed-in user cannot submit statement rows directly (only the server, from the uploaded file)'
);
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select throws_ok(
  $$select public.cemetery_import_bank_statement('b1b14000-0000-0000-0000-000000000001', repeat('1', 64), 'stmt-nov.csv', 'fnb_csv', (select rows from t_rows), 'b1000000-0000-0000-0000-000000000003')$$,
  '42501', null, 'the importer must be cemetery staff of this organisation'
);
select is(
  public.cemetery_import_bank_statement('b1b14000-0000-0000-0000-000000000001', repeat('1', 64), 'stmt-nov.csv', 'fnb_csv', (select rows from t_rows), 'b1000000-0000-0000-0000-000000000001') ->> 'rows_new',
  '5', 'the server imports 5 lines for the accountant (two identical same-day lines are both kept)'
);
select throws_ok(
  $$select public.cemetery_import_bank_statement('b1b14000-0000-0000-0000-000000000001', repeat('1', 64), 'stmt-nov.csv', 'fnb_csv', (select rows from t_rows), 'b1000000-0000-0000-0000-000000000001')$$,
  '22023', null, 'the same file cannot be imported twice'
);
select is(
  public.cemetery_import_bank_statement('b1b14000-0000-0000-0000-000000000001', repeat('2', 64), 'stmt-overlap.csv', 'fnb_csv', (select rows from t_rows), 'b1000000-0000-0000-0000-000000000001') ->> 'rows_new',
  '0', 'an overlapping statement adds no duplicate lines'
);
reset role;
set local "request.jwt.claim.role" = 'authenticated';
set local role authenticated;
set local "request.jwt.claim.sub" = 'b1000000-0000-0000-0000-000000000001';
select is(
  (select jsonb_build_array(suggestion_rule, suggested_purchaser_id) from public.cemetery_bank_transactions where amount = 2300),
  jsonb_build_array('invoice_number', 'b1b13000-0000-0000-0000-000000000001'::uuid),
  'an invoice number in the reference suggests the holder and invoice'
);
select is(
  (select jsonb_build_array(suggestion_rule, suggested_purchaser_id) from public.cemetery_bank_transactions where amount = 1000),
  jsonb_build_array('grave_reference', 'b1b13000-0000-0000-0000-000000000002'::uuid),
  'a grave reference suggests that grave''s current holder'
);
select is(
  (select suggestion_rule from public.cemetery_bank_transactions where amount = -450),
  null, 'debits get no customer suggestion'
);
select is((select count(*)::int from public.cemetery_ledger_payments), 0, 'importing records no payments by itself');

-- confirm: not by the importer; and never by citing the line directly
select throws_ok(
  $$select public.cemetery_confirm_bank_match((select id from public.cemetery_bank_transactions where amount = 2300), 'b1b13000-0000-0000-0000-000000000001')$$,
  '22023', null, 'the person who imported the statement cannot confirm its lines (four-eyes)'
);
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'b1000000-0000-0000-0000-000000000002';
select throws_ok(
  $$select public.cemetery_record_ledger_payment('b1b13000-0000-0000-0000-000000000001', 2300, public.cemetery_today(), 'eft', 'bank_statement_line', 'cited directly',
       null, null, null, null, (select id from public.cemetery_bank_transactions where amount = 2300))$$,
  '22023', null, 'a bank line cannot be cited by recording a payment directly (only through confirmation)'
);
select is(
  (public.cemetery_confirm_bank_match((select id from public.cemetery_bank_transactions where amount = 2300), 'b1b13000-0000-0000-0000-000000000001') ->> 'unallocated')::numeric,
  0::numeric, 'confirming records the payment and settles the invoice'
);
select is(
  (select jsonb_build_array(evidence_type, bank_transaction_id is not null, received_on = public.cemetery_today() - 3) from public.cemetery_ledger_payments),
  '["bank_statement_line", true, true]'::jsonb, 'the payment cites the statement line as its evidence, dated as on the statement'
);
select is(
  (select status from public.cemetery_bank_transactions where amount = 2300),
  'matched', 'the bank line is marked matched'
);
select throws_ok(
  $$select public.cemetery_confirm_bank_match((select id from public.cemetery_bank_transactions where amount = 2300), 'b1b13000-0000-0000-0000-000000000001')$$,
  '22023', null, 'a matched line cannot be matched again'
);
reset role;
select set_config('cemetery.bank_confirm', (select id::text from public.cemetery_bank_transactions where amount = 2300), true) is not null as flag_set;
select throws_ok(
  $$insert into public.cemetery_ledger_payments (org_id, purchaser_id, receipt_number, amount, received_on, method, evidence_type, evidence_ref, bank_transaction_id)
    select org_id, 'b1b13000-0000-0000-0000-000000000001', 'X-1', 2300, current_date, 'eft', 'bank_statement_line', 'dup', id from public.cemetery_bank_transactions where amount = 2300$$,
  '22023', null, 'a matched bank line cannot back a second payment, even for the service role holding the confirm flag (unique index is the backstop)'
);
select set_config('cemetery.bank_confirm', '', true) is not null as flag_cleared;
set local role authenticated;
set local "request.jwt.claim.sub" = 'b1000000-0000-0000-0000-000000000001';
select throws_ok(
  $$select public.cemetery_confirm_bank_match((select id from public.cemetery_bank_transactions where amount = -450), 'b1b13000-0000-0000-0000-000000000001')$$,
  '22023', null, 'money paid out cannot be recorded as a customer payment'
);
select throws_ok(
  $$select public.cemetery_ignore_bank_transaction((select id from public.cemetery_bank_transactions where amount = -450), '')$$,
  '22023', null, 'ignoring needs a reason'
);
select lives_ok(
  $$select public.cemetery_ignore_bank_transaction((select id from public.cemetery_bank_transactions where amount = -450), 'Bank charges (not a customer payment)')$$,
  'a debit is ignored with a reason'
);
select throws_ok(
  $$update public.cemetery_bank_transactions set amount = 999999 where amount = 1000$$,
  '42501', null, 'clients cannot edit bank lines'
);
reset role;
select throws_ok(
  $$update public.cemetery_bank_transactions set amount = 999999 where amount = 1000$$,
  '22023', null, 'imported bank lines are immutable even for the service role'
);

-- roles and isolation
set local role authenticated;
set local "request.jwt.claim.sub" = 'b1000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_bank_transactions), 0, 'another organisation sees no bank lines');
select throws_ok(
  $$select public.cemetery_import_bank_statement('b1b14000-0000-0000-0000-000000000001', repeat('3', 64), 'x.csv', 'fnb_csv', '[{"date":"2026-01-01","amount":1}]', 'b1000000-0000-0000-0000-000000000003')$$,
  '42501', null, 'another organisation cannot import into this account'
);
select throws_ok(
  $$select public.cemetery_confirm_bank_match((select id from public.cemetery_bank_transactions limit 1), 'b1b13000-0000-0000-0000-000000000001')$$,
  'P0002', null, 'another organisation cannot confirm matches (line invisible)'
);

reset role;
select * from finish();
rollback;
