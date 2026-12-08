-- Isolation fix 2026-11-22: every site lookup is scoped to this test's three orgs; before, a database holding
-- other cemetery data with the same references (A-003...) made the fixture reserve another org's site and fail.
-- Migration 189 (TD-83): cemetery reservation expiry. Requirements (owner, 2026-11-01): reliable expiry, audit history,
-- protection for legitimate exceptions; V2 rules: never automatically resell anything occupied, never assume a fixed
-- term. Dates use cemetery_today() (South African business date), never current_date.

begin;
select plan(29);

insert into auth.users (id, email) values
  ('ee000000-0000-0000-0000-000000000001', 'expiry-a-manager@test.propertyvault.example'),
  ('ee000000-0000-0000-0000-000000000002', 'expiry-a-accountant@test.propertyvault.example'),
  ('ee000000-0000-0000-0000-000000000003', 'expiry-b-principal@test.propertyvault.example');

insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('ee1a0000-0000-0000-0000-00000000000a', 'Expiry Test A', 'agency', 'active', true),
  ('ee1a0000-0000-0000-0000-00000000000b', 'Expiry Test B', 'agency', 'active', true),
  ('ee1a0000-0000-0000-0000-00000000000c', 'Expiry Test C (module off)', 'agency', 'active', true);

insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('ee1a0000-0000-0000-0000-00000000000a', 'ee000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('ee1a0000-0000-0000-0000-00000000000a', 'ee000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('ee1a0000-0000-0000-0000-00000000000b', 'ee000000-0000-0000-0000-000000000003', 'principal', 'active', now());

-- Structure for all three orgs (as the database owner; the workflow below runs through RLS).
insert into public.cemeteries (id, org_id, name, is_demo) values
  ('ee1c0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000a', 'Expiry Park A', true),
  ('ee1c0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000b', 'Expiry Park B', true),
  ('ee1c0000-0000-0000-0000-00000000000c', 'ee1a0000-0000-0000-0000-00000000000c', 'Expiry Park C', true);
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('ee2c0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000a', 'ee1c0000-0000-0000-0000-00000000000a', 'A', 'Section A', 5),
  ('ee2c0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1c0000-0000-0000-0000-00000000000b', 'B', 'Section B', 5),
  ('ee2c0000-0000-0000-0000-00000000000c', 'ee1a0000-0000-0000-0000-00000000000c', 'ee1c0000-0000-0000-0000-00000000000c', 'C', 'Section C', 5);
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('ee3c0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000a', 'Family A'),
  ('ee3c0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000b', 'Family B'),
  ('ee3c0000-0000-0000-0000-00000000000c', 'ee1a0000-0000-0000-0000-00000000000c', 'Family C');
select public.cemetery_generate_sites('ee2c0000-0000-0000-0000-00000000000a', 6);
select public.cemetery_generate_sites('ee2c0000-0000-0000-0000-00000000000b', 1);
select public.cemetery_generate_sites('ee2c0000-0000-0000-0000-00000000000c', 1);

-- Reservations made ten days ago. A-001, A-002, A-005, B-001, C-001 ended yesterday; A-003 has no end date; A-004
-- ends today (still valid today).
select public.cemetery_reserve_site(s.id, p.id,
         case when s.reference in ('A-003') then null
              when s.reference in ('A-004') then public.cemetery_today()
              else public.cemetery_today() - 1 end,
         null, public.cemetery_today() - 10)
  from public.cemetery_sites s
  join public.cemetery_purchasers p on p.org_id = s.org_id
 where s.org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c')
   and s.reference in ('A-001', 'A-002', 'A-003', 'A-004', 'A-005', 'B-001', 'C-001');

-- A-005: reserved AND occupied. Not reachable through the normal workflow, so it is crafted here with triggers off,
-- to prove the job's defensive rule (never release an occupied site automatically).
set local session_replication_role = replica;
update public.cemetery_sites set burial_status = 'occupied' where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-005';
set local session_replication_role = origin;

-- Org C switches the module off: its data stays, and the job must not touch it.
update public.organizations set cemetery_enabled = false where id = 'ee1a0000-0000-0000-0000-00000000000c';

-- ===== Manager actions: validation =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000001';

select throws_like(
  $$ select public.cemetery_extend_reservation((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-001'),
                                               public.cemetery_today() - 1, 'Family asked for more time') $$,
  'cemetery_reservation_end_in_past%', 'an extension cannot end in the past'
);
select throws_ok(
  $$ select public.cemetery_extend_reservation((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-001'),
                                               public.cemetery_today() + 30, '  ') $$,
  '22023', 'cemetery_reason_required', 'an extension needs a reason'
);
select throws_ok(
  $$ select public.cemetery_set_reservation_hold((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002'), true, null) $$,
  '22023', 'cemetery_reason_required', 'an expiry hold needs a reason'
);
select lives_ok(
  $$ select public.cemetery_set_reservation_hold((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002'), true,
                                                 'Family awaiting estate funds; office agreed to hold') $$,
  'a manager can place an expiry hold with a reason'
);
select throws_like(
  $$ select public.cemetery_set_reservation_hold((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-006'), true, 'x') $$,
  'cemetery_site_not_reserved%', 'a hold can only be placed on a reserved site'
);

set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000002';
select throws_ok(
  $$ select public.cemetery_set_reservation_hold((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-001'), true, 'accountant tries') $$,
  'P0002', 'cemetery_site_not_found', 'an accountant (read-only for cemetery records) cannot place a hold'
);
select throws_ok(
  $$ select * from public.cemetery_expire_reservations() $$,
  '42501', null, 'signed-in users cannot run the expiry sweep'
);

set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000003';
select throws_ok(
  $$ select public.cemetery_extend_reservation((select id from public.cemetery_sites s where s.org_id = 'ee1a0000-0000-0000-0000-00000000000a' and s.reference = 'A-001'),
                                               public.cemetery_today() + 30, 'other org') $$,
  'P0002', 'cemetery_site_not_found', 'another organisation cannot extend org A''s reservation'
);
reset role;

-- ===== The daily sweep (no signed-in user: the system acts) =====
set local "request.jwt.claim.sub" = '';
set local role service_role;
create temporary table run1 on commit drop as
select reference, outcome from public.cemetery_expire_reservations();
reset role;

select results_eq(
  $$ select reference, outcome from run1 order by reference $$,
  $$ values ('A-001', 'expired'), ('A-002', 'held'), ('A-005', 'occupied_needs_review'), ('B-001', 'expired') $$,
  'the sweep releases lapsed reservations in every cemetery organisation and reports the protected ones'
);
select results_eq(
  $$ select sale_status::text, reserved_for_purchaser_id, reserved_until from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-001' $$,
  $$ values ('available', null::uuid, null::date) $$,
  'a lapsed, unprotected reservation is released (the site is available again)'
);
select results_eq(
  $$ select event_type, event_date, notes, purchaser_id, actor_user_id from public.cemetery_site_events
      where site_id = (select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-001')
        and event_type <> 'reserved' $$,
  $$ select 'reservation_expired'::text, public.cemetery_today(), 'Reserved until ' || (public.cemetery_today() - 1)::text,
            'ee3c0000-0000-0000-0000-00000000000a'::uuid, null::uuid $$,
  'the history records one expiry (not a manual release), the end date, the former holder and a system actor'
);
select ok(
  exists (select 1 from public.audit_events
           where entity_id = (select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-001')
             and action = 'cemetery_sites.update' and actor_type = 'system'
             and before ->> 'sale_status' = 'reserved' and after ->> 'sale_status' = 'available'
             and before ? 'reserved_until'),
  'audit_events records the release as a system action, including the end date'
);
select results_eq(
  $$ select sale_status::text, reservation_hold_reason is not null from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002' $$,
  $$ values ('reserved', true) $$,
  'a held reservation is never released by the sweep'
);
select is(
  (select sale_status::text from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-005'),
  'reserved', 'a reserved site with a burial recorded is never released automatically'
);
select is(
  (select string_agg(reference || '=' || sale_status, ',' order by reference) from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference in ('A-003', 'A-004')),
  'A-003=reserved,A-004=reserved', 'an open-ended reservation and one that ends today are untouched'
);
select is(
  (select sale_status::text from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'C-001'),
  'reserved', 'organisations with the module switched off are not touched'
);

set local role service_role;
create temporary table run2 on commit drop as
select reference, outcome from public.cemetery_expire_reservations();
reset role;
select results_eq(
  $$ select reference, outcome from run2 order by reference $$,
  $$ values ('A-002', 'held'), ('A-005', 'occupied_needs_review') $$,
  'the sweep is idempotent: a second run releases nothing new and still reports the protected ones'
);
select is(
  (select count(*)::int from public.cemetery_site_events where event_type = 'reservation_expired'
     and site_id in (select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference in ('A-001', 'B-001'))),
  2, 'each expiry is recorded exactly once'
);

-- ===== Extension and hold lifecycle on the held reservation =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000001';
select lives_ok(
  $$ select public.cemetery_extend_reservation((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002'),
                                               public.cemetery_today() + 30, 'Estate funds expected next month') $$,
  'a manager can extend a lapsed (held) reservation to a new end date'
);
select lives_ok(
  $$ select public.cemetery_set_reservation_hold((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002'), false, 'Extension agreed instead') $$,
  'a manager can lift the hold'
);
reset role;
select results_eq(
  $$ select reserved_until, reservation_hold_reason from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002' $$,
  $$ select public.cemetery_today() + 30, null::text $$,
  'the reservation now runs to the new date without a hold'
);
-- (Order within one test transaction cannot be asserted: every row shares the transaction's now().)
select is(
  (select string_agg(event_type, ',' order by event_type) from public.cemetery_site_events
    where site_id = (select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002')),
  'reservation_extended,reservation_hold_cleared,reservation_hold_set,reserved',
  'the history records the reservation, the hold, the extension and the lifted hold, once each'
);
select ok(
  (select notes like '%to ' || (public.cemetery_today() + 30)::text || ': Estate funds expected next month'
     from public.cemetery_site_events
    where site_id = (select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002') and event_type = 'reservation_extended'),
  'the extension note records the old and new end date and the reason'
);
select ok(
  (select notes = 'Family awaiting estate funds; office agreed to hold' from public.cemetery_site_events
    where site_id = (select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-002') and event_type = 'reservation_hold_set'),
  'the hold event records the reason'
);
set local role service_role;
select is(
  (select count(*)::int from public.cemetery_expire_reservations() where org_id = 'ee1a0000-0000-0000-0000-00000000000a' and reference = 'A-002'),
  0, 'after the extension the reservation is no longer lapsed'
);
reset role;

-- ===== A hold belongs to the reservation =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'ee000000-0000-0000-0000-000000000001';
select public.cemetery_set_reservation_hold((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-004'), true, 'Pre-need agreement');
select lives_ok(
  $$ select public.cemetery_release_reservation((select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-004')) $$,
  'a held reservation can still be released by hand'
);
reset role;
select results_eq(
  $$ select sale_status::text, reservation_hold_reason from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-004' $$,
  $$ values ('available', null::text) $$,
  'releasing the reservation clears its hold'
);
select results_eq(
  $$ select count(*) filter (where event_type = 'reservation_released')::int,
            count(*) filter (where event_type = 'reservation_expired')::int
       from public.cemetery_site_events where site_id = (select id from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-004') $$,
  $$ values (1, 0) $$,
  'a manual release is still logged as a release, not an expiry'
);
update public.cemetery_sites set reservation_hold_reason = 'stray' where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-001';
select is(
  (select reservation_hold_reason from public.cemetery_sites where org_id in ('ee1a0000-0000-0000-0000-00000000000a', 'ee1a0000-0000-0000-0000-00000000000b', 'ee1a0000-0000-0000-0000-00000000000c') and reference = 'A-001'),
  null, 'a hold cannot exist on a site that is not reserved, whatever the path'
);

select * from finish();
rollback;
