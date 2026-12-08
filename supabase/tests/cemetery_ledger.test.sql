-- Cemetery ledger (migration 193): invoices from quotes and manual charges, numbering, evidence-backed payments,
-- allocation limits, idempotency, void and credit rules, instalment plans (fee gate), maintenance billing
-- idempotency, statements, roles and isolation.

begin;
select plan(54);

insert into auth.users (id, email) values
  ('d1000000-0000-0000-0000-000000000001', 'ledger-a-manager@test.propertyvault.example'),
  ('d1000000-0000-0000-0000-000000000002', 'ledger-a-accountant@test.propertyvault.example'),
  ('d1000000-0000-0000-0000-000000000003', 'ledger-a-agent@test.propertyvault.example'),
  ('d1000000-0000-0000-0000-000000000004', 'ledger-b-principal@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('d1d10000-0000-0000-0000-00000000000a', 'Ledger Test A', 'agency', 'active', true),
  ('d1d10000-0000-0000-0000-00000000000b', 'Ledger Test B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('d1d10000-0000-0000-0000-00000000000a', 'd1000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('d1d10000-0000-0000-0000-00000000000a', 'd1000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('d1d10000-0000-0000-0000-00000000000a', 'd1000000-0000-0000-0000-000000000003', 'agent', 'active', now()),
  ('d1d10000-0000-0000-0000-00000000000b', 'd1000000-0000-0000-0000-000000000004', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name) values
  ('d1d11000-0000-0000-0000-000000000001', 'd1d10000-0000-0000-0000-00000000000a', 'Park A');
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('d1d13000-0000-0000-0000-000000000001', 'd1d10000-0000-0000-0000-00000000000a', 'Holder One'),
  ('d1d13000-0000-0000-0000-000000000002', 'd1d10000-0000-0000-0000-00000000000a', 'Holder Two');
insert into public.cemetery_pricing_settings (org_id, vat_registered, vat_rate, prices_include_vat) values
  ('d1d10000-0000-0000-0000-00000000000a', true, 15, true);

set local role authenticated;
set local "request.jwt.claim.sub" = 'd1000000-0000-0000-0000-000000000001';
insert into public.cemetery_price_books (id, org_id, cemetery_id, name, valid_from) values
  ('d1d12000-0000-0000-0000-000000000001', 'd1d10000-0000-0000-0000-00000000000a', 'd1d11000-0000-0000-0000-000000000001', 'Current', public.cemetery_today()),
  ('d1d12000-0000-0000-0000-000000000002', 'd1d10000-0000-0000-0000-00000000000a', 'd1d11000-0000-0000-0000-000000000001', 'Draft', public.cemetery_today() + 400);
insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, amount) values
  ('d1d10000-0000-0000-0000-00000000000a', 'd1d12000-0000-0000-0000-000000000001', 'OPENING', 'Grave opening', 'opening', 2300),
  ('d1d10000-0000-0000-0000-00000000000a', 'd1d12000-0000-0000-0000-000000000001', 'PREP', 'Preparation', 'preparation', 450),
  ('d1d10000-0000-0000-0000-00000000000a', 'd1d12000-0000-0000-0000-000000000002', 'OPENING', 'Grave opening', 'opening', 2500);
select public.cemetery_activate_price_book('d1d12000-0000-0000-0000-000000000001');

-- ============ invoices ============
select throws_ok(
  $$select public.cemetery_invoice_from_quote('d1d13000-0000-0000-0000-000000000001', 'd1d12000-0000-0000-0000-000000000002', '{"items":[{"code":"OPENING"}]}')$$,
  '22023', 'cemetery_price_book_not_active: invoices can only be priced from an active price book',
  'a draft price book cannot be invoiced from'
);
select lives_ok(
  $$select public.cemetery_invoice_from_quote('d1d13000-0000-0000-0000-000000000001', 'd1d12000-0000-0000-0000-000000000001',
      '{"items":[{"code":"OPENING"},{"code":"PREP"}]}', null, null, null, 'Burial 12 March', 'idem-quote-0001')$$,
  'a manager invoices a quote from the active book'
);
select is(
  (select jsonb_build_array(number, net_total, vat_total, gross_total, source) from public.cemetery_invoices where idempotency_key = 'idem-quote-0001'),
  '["CI-000001", 2391.30, 358.70, 2750.00, "quote"]'::jsonb,
  'the invoice snapshots the quote: 2,750 incl. VAT, numbered CI-000001'
);
select is(
  (select count(*)::int from public.cemetery_invoice_lines l join public.cemetery_invoices i on i.id = l.invoice_id where i.idempotency_key = 'idem-quote-0001'),
  2, 'the invoice has its two priced lines'
);
select is(
  public.cemetery_invoice_from_quote('d1d13000-0000-0000-0000-000000000001', 'd1d12000-0000-0000-0000-000000000001',
      '{"items":[{"code":"OPENING"}]}', null, null, null, null, 'idem-quote-0001'),
  (select id from public.cemetery_invoices where idempotency_key = 'idem-quote-0001'),
  'a retry with the same idempotency key returns the original invoice'
);
select is((select count(*)::int from public.cemetery_invoices), 1, 'and creates nothing new');
select throws_ok(
  $$select public.cemetery_invoice_manual('d1d13000-0000-0000-0000-000000000001', '[{"description":"Extra digging","amount":600}]', '')$$,
  '22023', 'cemetery_reason_required: give the reason for this manual charge', 'a manual charge needs a reason'
);
select lives_ok(
  $$select public.cemetery_invoice_manual('d1d13000-0000-0000-0000-000000000001',
       '[{"description":"Extra digging (rock)","amount":600},{"description":"Admin","amount":100,"tax_treatment":"exempt"}]',
       'Rock encountered during opening', null, null, null, 'idem-manual-001')$$,
  'a manager raises a manual charge with a reason'
);
select is(
  (select jsonb_build_array(gross_total, vat_total) from public.cemetery_invoices where idempotency_key = 'idem-manual-001'),
  '[700.00, 78.26]'::jsonb, 'a manual charge totals its lines; VAT only on the standard line (600 x 15/115 = 78.26)'
);
select is(
  (select number from public.cemetery_invoices where source = 'manual'),
  'CI-000002', 'numbering continues per organisation'
);
select throws_ok(
  $$update public.cemetery_invoices set gross_total = 1 where number = 'CI-000001'$$,
  '42501', null, 'clients cannot edit invoices directly'
);
reset role;
select throws_ok(
  $$update public.cemetery_invoices set gross_total = 1 where number = 'CI-000001'$$,
  '22023', null, 'even the service role cannot edit an issued invoice''s amounts'
);
select throws_ok(
  $$delete from public.cemetery_invoices where number = 'CI-000001'$$,
  '22023', null, 'invoices are never deleted'
);

-- ============ payments ============
set local role authenticated;
set local "request.jwt.claim.sub" = 'd1000000-0000-0000-0000-000000000002';
select throws_ok(
  $$select public.cemetery_invoice_manual('d1d13000-0000-0000-0000-000000000001', '[{"description":"x","amount":1}]', 'test reason')$$,
  '42501', null, 'an accountant cannot raise invoices'
);
select throws_ok(
  $$select public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000001', 1000, public.cemetery_today(), 'eft', 'proof_of_payment', '')$$,
  '22023', null, 'a payment needs evidence'
);
select throws_ok(
  $$select public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000001', 1000, public.cemetery_today() + 1, 'eft', 'proof_of_payment', 'POP 123')$$,
  '22023', null, 'a payment cannot be dated in the future'
);
select is(
  (public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000001', 3000, public.cemetery_today(), 'eft',
     'card_slip', 'Speedpoint slip 000441', 'A-001', null, null, 'idem-pay-00001') ->> 'unallocated')::numeric,
  0.00::numeric,
  'an accountant records R3,000 with evidence; it is allocated oldest-due first (2,750 + 250 of 700)'
);
select is(
  (select jsonb_agg(outstanding order by number) from public.cemetery_invoice_balances),
  '[0.00, 450.00]'::jsonb, 'the first invoice is paid and R450 remains on the second'
);
select is(
  (public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000001', 3000, public.cemetery_today(), 'eft',
     'card_slip', 'duplicate', null, null, null, 'idem-pay-00001') ->> 'replayed')::boolean,
  true, 'a retried payment with the same key is not recorded twice'
);
select is((select count(*)::int from public.cemetery_ledger_payments), 1, 'still one payment');
select is((select receipt_number from public.cemetery_ledger_payments), 'CR-000001', 'receipts are numbered per organisation');
select is(
  (public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000001', 1000, public.cemetery_today(), 'cash',
     'cash_receipt', 'Cash book p.4') ->> 'unallocated')::numeric,
  550.00::numeric, 'an overpayment stays as unallocated credit, never over-allocated'
);
select throws_ok(
  $$select public.cemetery_allocate_payment((select id from public.cemetery_ledger_payments where receipt_number = 'CR-000002'),
                                            (select id from public.cemetery_invoices where number = 'CI-000001'), 10)$$,
  '22023', null, 'nothing can be allocated to a fully paid invoice'
);
select throws_ok(
  $$select public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000002', 100, public.cemetery_today(), 'eft', 'card_slip', 'Slip 9',
       null, jsonb_build_array(jsonb_build_object('invoice_id', (select id from public.cemetery_invoices where number = 'CI-000002'), 'amount', 100)))$$,
  'P0002', null, 'a payment cannot be allocated to another holder''s invoice'
);
select throws_ok(
  $$select public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000002', 50, public.cemetery_today(), 'eft', 'card_slip', 'speedpoint SLIP 000441 ')$$,
  '23505', null, 'the same piece of evidence cannot back a second payment'
);
select throws_ok(
  $$select public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000002', 50, public.cemetery_today(), 'eft', 'bank_statement_line', 'FNB 2026-11-08 typed by hand')$$,
  '22023', null, 'bank-statement evidence must come from an imported bank line, not typed text'
);
select throws_ok(
  $$select public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000002', 50, public.cemetery_today(), 'eft', 'proof_of_payment', 'POP 77')$$,
  '22023', null, 'a proof of payment must be an uploaded document'
);

-- ============ void and credit ============
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd1000000-0000-0000-0000-000000000001';
select throws_ok(
  $$select public.cemetery_void_invoice((select id from public.cemetery_invoices where number = 'CI-000001'), 'Wrong person')$$,
  '22023', null, 'an invoice with payments cannot be voided'
);
select lives_ok(
  $$select public.cemetery_invoice_manual('d1d13000-0000-0000-0000-000000000001', '[{"description":"Headstone foundation","amount":800}]',
       'Foundation requested by family', null, null, null, 'idem-credit-inv')$$,
  'another invoice (R800, unpaid)'
);
select throws_ok(
  $$select public.cemetery_credit_invoice((select id from public.cemetery_invoices where idempotency_key = 'idem-credit-inv'), 900, 'Goodwill')$$,
  '22023', null, 'a credit cannot exceed the outstanding amount'
);
select throws_ok(
  $$select public.cemetery_credit_invoice((select id from public.cemetery_invoices where idempotency_key = 'idem-credit-inv'), 300, '')$$,
  '22023', null, 'a credit needs a reason'
);
select lives_ok(
  $$select public.cemetery_credit_invoice((select id from public.cemetery_invoices where idempotency_key = 'idem-credit-inv'), 300, 'Goodwill: delay was our error')$$,
  'a manager credits R300'
);
select is(
  (select jsonb_build_array(number, kind, gross_total, vat_total) from public.cemetery_invoices where kind = 'credit_note'),
  '["CN-000001", "credit_note", 300.00, 39.13]'::jsonb, 'the credit note has its own number series and proportional VAT'
);
select is(
  (select outstanding from public.cemetery_invoice_balances b join public.cemetery_invoices i on i.id = b.invoice_id where i.idempotency_key = 'idem-credit-inv'),
  500.00::numeric, 'the invoice now owes R500'
);
select lives_ok(
  $$select public.cemetery_void_invoice(public.cemetery_invoice_manual('d1d13000-0000-0000-0000-000000000002',
       '[{"description":"Mistake","amount":50}]', 'Raised in error test'), 'Raised on the wrong holder')$$,
  'an invoice without activity can be voided with a reason'
);
select is(
  (select outstanding from public.cemetery_invoice_balances where status = 'void'),
  0::numeric, 'a void invoice owes nothing'
);

-- ============ instalment plans ============
select lives_ok(
  $$select public.cemetery_invoice_manual('d1d13000-0000-0000-0000-000000000002', '[{"description":"Grave rights","amount":10000}]',
       'Pre-need sale, agreed price', null, null, null, 'idem-plan-inv-1')$$,
  'an invoice to be paid in instalments'
);
select throws_ok(
  $$select public.cemetery_create_payment_plan((select id from public.cemetery_invoices where idempotency_key = 'idem-plan-inv-1'), 1000, 6, 'monthly', public.cemetery_today() + 30, 600)$$,
  '22023', null, 'instalment fees are refused until the organisation records legal clearance'
);
select throws_ok(
  $$update public.cemetery_pricing_settings set credit_fees_cleared = true$$,
  '42501', null, 'the legal-clearance flag cannot be switched on directly'
);
select throws_ok(
  $$select public.cemetery_set_credit_fee_clearance('d1d10000-0000-0000-0000-00000000000a', true, '')$$,
  '22023', null, 'recording clearance needs the adviser''s reference'
);
select lives_ok(
  $$select public.cemetery_create_payment_plan((select id from public.cemetery_invoices where idempotency_key = 'idem-plan-inv-1'), 1000, 6, 'monthly', date '2027-01-15')$$,
  'a fee-free plan: R1,000 deposit and 6 monthly instalments'
);
select is(
  (select jsonb_agg(jsonb_build_array(seq, due_date, amount) order by seq) from public.cemetery_plan_schedule),
  '[[1, "2027-01-15", 1500.00], [2, "2027-02-15", 1500.00], [3, "2027-03-15", 1500.00], [4, "2027-04-15", 1500.00], [5, "2027-05-15", 1500.00], [6, "2027-06-15", 1500.00]]'::jsonb,
  'the schedule splits the R9,000 balance into 6 x R1,500'
);
select throws_ok(
  $$select public.cemetery_create_payment_plan((select id from public.cemetery_invoices where idempotency_key = 'idem-plan-inv-1'), 0, 3, 'monthly', date '2027-01-15')$$,
  '22023', null, 'an invoice has at most one active plan'
);

-- ============ maintenance billing ============
-- Since 205 a maintenance charge names its plot (sale) and starts pending until the payer is confirmed.
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('d1d14000-0000-0000-0000-000000000001', 'd1d10000-0000-0000-0000-00000000000a', 'd1d11000-0000-0000-0000-000000000001', 'A', 'Section A', 5);
select public.cemetery_generate_sites('d1d14000-0000-0000-0000-000000000001', 1);
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'A-001'),
                                   'd1d13000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 100, 0, 'eft', null, null);
select lives_ok(
  $$select public.cemetery_create_maintenance_plan('d1d13000-0000-0000-0000-000000000001', 'Grave maintenance A-001', 150, 'monthly', (date_trunc('month', public.cemetery_today()) - interval '1 month')::date,
                                                   (select s.id from public.cemetery_sales s join public.cemetery_sites t on t.id = s.site_id where t.reference = 'A-001'))$$,
  'a monthly maintenance plan from last month'
);
select public.cemetery_confirm_maintenance_plans(array(select id from public.cemetery_maintenance_plans), 'Holder confirmed');
select is(
  public.cemetery_run_maintenance_billing('d1d10000-0000-0000-0000-00000000000a', date_trunc('month', public.cemetery_today())::date),
  1, 'the monthly run bills the plan once'
);
select is(
  public.cemetery_run_maintenance_billing('d1d10000-0000-0000-0000-00000000000a', date_trunc('month', public.cemetery_today())::date),
  0, 'running the same month again creates nothing (idempotent)'
);
select throws_ok(
  $$select public.cemetery_run_maintenance_billing('d1d10000-0000-0000-0000-00000000000a', (date_trunc('month', public.cemetery_today()) + interval '1 month')::date)$$,
  '22023', null, 'a future month cannot be billed'
);
select is(
  (select gross_total from public.cemetery_invoices where source = 'maintenance'),
  150.00::numeric, 'the maintenance invoice is R150'
);
select lives_ok(
  $$select public.cemetery_set_maintenance_plan_status((select id from public.cemetery_maintenance_plans limit 1), 'suspended')$$,
  'a plan can be suspended'
);
select is(
  public.cemetery_run_maintenance_billing('d1d10000-0000-0000-0000-00000000000a', (date_trunc('month', public.cemetery_today()) - interval '1 month')::date),
  0, 'a suspended plan is not billed (even for an unbilled earlier month)'
);

-- ============ statement ============
select is(
  (select jsonb_build_array(s ->> 'opening_balance', s ->> 'closing_balance', jsonb_array_length(s -> 'lines'))
     from public.cemetery_statement('d1d13000-0000-0000-0000-000000000001', public.cemetery_today() - 365, public.cemetery_today()) s),
  '["0", "100.00", 7]'::jsonb,
  'statement: 2,750 + 700 + 800 + 150 invoiced, 300 credited, 3,000 + 1,000 paid = R100 owed (= R650 outstanding - R550 unallocated); 7 lines'
);

-- ============ roles and isolation ============
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd1000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_invoices), 0, 'an agent sees no invoices');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd1000000-0000-0000-0000-000000000004';
select is((select count(*)::int from public.cemetery_invoices) + (select count(*)::int from public.cemetery_ledger_payments), 0,
  'another organisation sees no invoices or payments');
select throws_ok(
  $$select public.cemetery_record_ledger_payment('d1d13000-0000-0000-0000-000000000001', 10, public.cemetery_today(), 'eft', 'card_slip', 'Slip B1')$$,
  '42501', null, 'another organisation cannot record payments for org A''s holder'
);

reset role;
select * from finish();
rollback;
