-- Migration 187 (TD-79 in part; Phase 0 approved 2026-11-01). Requirements, from the audit findings, not the code:
--   * voiding an invoice must take its income out of the books (a balanced reversing entry; the original stays,
--     append-only) and reopen the rent obligation so it can be invoiced correctly;
--   * a rent obligation can never carry two active invoices or two income journals, whatever the path.
-- The concurrent double-click itself (two simultaneous requests) is proven in
-- apps/admin/lib/__tests__/invoicingRpc.test.ts -- pgTAP runs in one session.

begin;
select plan(22);

insert into auth.users (id, email) values
  ('e7000000-0000-0000-0000-000000000001', 'void-reversal-principal@test.propertyvault.example');

set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';
select public.create_organization('Void Reversal Test Org', 'agency');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'Void Reversal Test Org'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';

select public.create_property(
  (select id from public.organizations where legal_name = 'Void Reversal Test Org'),
  'Void Reversal Property', '2 Test St', 'Durban', 'ZA', 'house'::public.property_type
);
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, 'VR Unit', 'occupied' from public.properties p where p.nickname = 'Void Reversal Property';
insert into public.tenants (org_id, full_name, status)
select id, 'VR Tenant', 'active' from public.organizations where legal_name = 'Void Reversal Test Org';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select o.id, u.id, '2026-01-01', 2500, 2500, 'active', 'manual'
from public.organizations o join public.units u on u.org_id = o.id and u.unit_label = 'VR Unit'
where o.legal_name = 'Void Reversal Test Org';
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l
join public.units u on u.id = l.unit_id and u.unit_label = 'VR Unit'
join public.tenants t on t.org_id = l.org_id and t.full_name = 'VR Tenant';

reset role;
insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
select l.org_id, l.id, '2026-09-01', 2500, 'pending'
from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'VR Unit';

create temporary table vr_ids on commit drop as
select l.org_id, l.id as lease_id, rs.id as schedule_id, t.id as tenant_id
from public.leases l
join public.units u on u.id = l.unit_id and u.unit_label = 'VR Unit'
join public.rent_schedules rs on rs.lease_id = l.id and rs.due_date = '2026-09-01'
join public.tenants t on t.org_id = l.org_id and t.full_name = 'VR Tenant';
grant select on vr_ids to authenticated;

set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';

-- ===== One active invoice per rent obligation =====
select lives_ok(
  $$ select public.invoice_rent_schedule((select schedule_id from vr_ids)) $$,
  'the rent obligation is invoiced once'
);
select throws_like(
  $$ select public.invoice_rent_schedule((select schedule_id from vr_ids)) $$,
  '%is not pending%', 'a second invoice request for the same obligation is refused'
);
reset role;
select throws_ok(
  $$ insert into public.invoices (org_id, lease_id, tenant_id, period, amount, status, issued_at)
     select org_id, lease_id, tenant_id, '2026-09-01', 2500, 'issued', now() from vr_ids $$,
  '23505', null,
  'a second active rent-schedule invoice for the same lease and due date is impossible even for the database owner'
);
select is(
  (select count(*)::int from public.journal_entries
    where source_type = 'rent_invoice' and source_id = (select schedule_id from vr_ids)),
  1, 'exactly one income journal exists for the obligation'
);

-- ===== Void: reversal + reopen, one transaction =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';
select lives_ok(
  $$ select public.void_invoice(
       (select id from public.invoices where lease_id = (select lease_id from vr_ids) and voided_at is null),
       'Issued with the wrong amount') $$,
  'the invoice can be voided'
);
reset role;

create temporary table vr_entries on commit drop as
select
  (select id from public.journal_entries where source_type = 'rent_invoice' and source_id = (select schedule_id from vr_ids)) as original_id,
  (select je.reversed_by_entry_id from public.journal_entries je where je.source_type = 'rent_invoice' and je.source_id = (select schedule_id from vr_ids)) as reversal_id;

select ok((select reversal_id is not null from vr_entries), 'the original income journal is marked reversed');
select results_eq(
  $$ select is_reversal, source_type::text, source_id from public.journal_entries where id = (select reversal_id from vr_entries) $$,
  $$ select true, 'reversal', (select original_id from vr_entries) $$,
  'the reversing entry is a reversal of the original (append-only; the original row is unchanged)'
);
select is(
  (select count(*)::int from public.journal_lines where journal_entry_id = (select original_id from vr_entries)),
  2, 'the original entry still has its two lines'
);
select is(
  (select coalesce(sum(jl.debit) - sum(jl.credit), 0) from public.journal_lines jl
     join public.chart_of_accounts co on co.id = jl.account_id
    where co.code = '1100' and jl.journal_entry_id in ((select original_id from vr_entries), (select reversal_id from vr_entries))),
  0::numeric, 'Accounts receivable (1100) for the voided invoice nets to zero'
);
select is(
  (select coalesce(sum(jl.credit) - sum(jl.debit), 0) from public.journal_lines jl
     join public.chart_of_accounts co on co.id = jl.account_id
    where co.code = '4000' and jl.journal_entry_id in ((select original_id from vr_entries), (select reversal_id from vr_entries))),
  0::numeric, 'Rent income (4000) for the voided invoice nets to zero'
);
select is(
  (select entry_date from public.journal_entries where id = (select reversal_id from vr_entries)),
  (now() at time zone 'Africa/Johannesburg')::date, 'the reversal is dated the South African business day of the void'
);
select is(
  (select status::text from public.rent_schedules where id = (select schedule_id from vr_ids)),
  'pending', 'the rent obligation is reopened (pending) so it can be invoiced again'
);
select results_eq(
  $$ select (after ->> 'journalReversalEntryId')::uuid, (after ->> 'rentScheduleReopened')::boolean
       from public.audit_events where action = 'invoice.voided'
        and entity_id = (select id from public.invoices where lease_id = (select lease_id from vr_ids) and voided_at is not null) $$,
  $$ select (select reversal_id from vr_entries), true $$,
  'the void audit event records the reversal entry and the reopened obligation'
);

-- ===== Re-invoice after the void =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';
select lives_ok(
  $$ select public.invoice_rent_schedule((select schedule_id from vr_ids)) $$,
  'the reopened obligation can be invoiced again'
);
reset role;
select results_eq(
  $$ select count(*)::int, count(*) filter (where voided_at is null)::int
       from public.invoices where lease_id = (select lease_id from vr_ids) and period = '2026-09-01' $$,
  $$ values (2, 1) $$,
  'two invoices exist for the obligation (one void, one active)'
);
select is(
  (select count(*)::int from public.journal_entries
    where source_type = 'rent_invoice' and source_id = (select schedule_id from vr_ids)
      and not is_reversal and reversed_by_entry_id is null),
  1, 'exactly one open income journal exists after re-invoicing'
);
select is(
  (select status::text from public.rent_schedules where id = (select schedule_id from vr_ids)),
  'invoiced', 'the obligation is invoiced again'
);

-- ===== Manual invoices: the journal keyed by the invoice itself is reversed too =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';
select public.create_manual_invoice(
  (select org_id from vr_ids), (select lease_id from vr_ids), (select tenant_id from vr_ids),
  '2026-10-01', '2026-10-08', 'REF-VR-M', 'VR manual issued', null,
  '[{"description":"Water","quantity":1,"unitPrice":700}]'::jsonb
);
select public.issue_manual_invoice((select id from public.invoices where description = 'VR manual issued'));
select lives_ok(
  $$ select public.void_invoice((select id from public.invoices where description = 'VR manual issued'), 'Duplicate charge') $$,
  'an issued manual invoice can be voided'
);
reset role;
select ok(
  (select reversed_by_entry_id is not null from public.journal_entries
    where source_type = 'rent_invoice' and source_id = (select id from public.invoices where description = 'VR manual issued')),
  'the manual invoice''s income journal is reversed'
);
select is(
  (select status::text from public.rent_schedules where id = (select schedule_id from vr_ids)),
  'invoiced', 'voiding a manual invoice does not touch the rent obligation'
);

-- A draft manual invoice was never posted: voiding it reverses nothing and does not fail.
set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';
select public.create_manual_invoice(
  (select org_id from vr_ids), (select lease_id from vr_ids), (select tenant_id from vr_ids),
  '2026-10-02', '2026-10-09', 'REF-VR-D', 'VR manual draft', null,
  '[{"description":"Keys","quantity":1,"unitPrice":150}]'::jsonb
);
select lives_ok(
  $$ select public.void_invoice((select id from public.invoices where description = 'VR manual draft'), 'Created by mistake') $$,
  'a draft (never-posted) manual invoice can be voided'
);
reset role;
select ok(
  (select (after ->> 'journalReversalEntryId') is null from public.audit_events
    where action = 'invoice.voided' and entity_id = (select id from public.invoices where description = 'VR manual draft')),
  'voiding a never-posted invoice records that there was nothing to reverse'
);

select * from finish();
rollback;
