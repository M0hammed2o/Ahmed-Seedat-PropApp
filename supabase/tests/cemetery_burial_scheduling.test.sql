-- Cemetery burial scheduling (migration 194): configuration, hours / notice / exceptions / capacity, site and resource
-- conflicts, approval vs automatic mode, channel restrictions, invoices and tasks on confirmation, reschedule, cancel,
-- complete, tasks, idempotency and isolation.

begin;
select plan(46);

insert into auth.users (id, email) values
  ('e1000000-0000-0000-0000-000000000001', 'sched-a-manager@test.propertyvault.example'),
  ('e1000000-0000-0000-0000-000000000002', 'sched-a-accountant@test.propertyvault.example'),
  ('e1000000-0000-0000-0000-000000000003', 'sched-b-principal@test.propertyvault.example'),
  ('e1000000-0000-0000-0000-000000000004', 'sched-outsider@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('e1e10000-0000-0000-0000-00000000000a', 'Sched Test A', 'agency', 'active', true),
  ('e1e10000-0000-0000-0000-00000000000b', 'Sched Test B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e1e10000-0000-0000-0000-00000000000a', 'e1000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('e1e10000-0000-0000-0000-00000000000a', 'e1000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('e1e10000-0000-0000-0000-00000000000b', 'e1000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name) values
  ('e1e11000-0000-0000-0000-000000000001', 'e1e10000-0000-0000-0000-00000000000a', 'Park A');
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('e1e12000-0000-0000-0000-000000000001', 'e1e10000-0000-0000-0000-00000000000a', 'e1e11000-0000-0000-0000-000000000001', 'A', 'Section A', 5);
select public.cemetery_generate_sites('e1e12000-0000-0000-0000-000000000001', 5, 5000);
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('e1e13000-0000-0000-0000-000000000001', 'e1e10000-0000-0000-0000-00000000000a', 'Family Contact');
insert into public.cemetery_resources (id, org_id, cemetery_id, name, kind) values
  ('e1e14000-0000-0000-0000-000000000001', 'e1e10000-0000-0000-0000-00000000000a', 'e1e11000-0000-0000-0000-000000000001', 'Crew 1', 'crew');

-- The test day: 5 days from now, local date; slots at 09:00, 10:00, 11:00 (SAST).
create temporary table t_day as
  select ((now() at time zone 'Africa/Johannesburg')::date + 5) as d;
grant select on t_day to authenticated, service_role;

set local role authenticated;
set local "request.jwt.claim.sub" = 'e1000000-0000-0000-0000-000000000001';

select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:00') at time zone 'Africa/Johannesburg', 'Deceased One', 'Family', 'staff')$$,
  '22023', null, 'no booking is accepted before the cemetery is configured'
);

insert into public.cemetery_schedule_settings (cemetery_id, org_id, scheduling_mode, slot_minutes, min_notice_hours, max_advance_days) values
  ('e1e11000-0000-0000-0000-000000000001', 'e1e10000-0000-0000-0000-00000000000a', 'approval', 60, 24, 60);
insert into public.cemetery_operating_hours (org_id, cemetery_id, weekday, opens, closes, capacity_per_slot)
select 'e1e10000-0000-0000-0000-00000000000a', 'e1e11000-0000-0000-0000-000000000001', w, '08:00', '16:00', 2 from generate_series(0, 6) w;
insert into public.cemetery_price_books (id, org_id, cemetery_id, name, valid_from) values
  ('e1e15000-0000-0000-0000-000000000001', 'e1e10000-0000-0000-0000-00000000000a', 'e1e11000-0000-0000-0000-000000000001', 'Now', public.cemetery_today());
insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, amount) values
  ('e1e10000-0000-0000-0000-00000000000a', 'e1e15000-0000-0000-0000-000000000001', 'OPENING', 'Grave opening', 'opening', 2300);
select public.cemetery_activate_price_book('e1e15000-0000-0000-0000-000000000001');

-- ============ staff bookings and rules ============
select is(
  public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:00') at time zone 'Africa/Johannesburg',
    'Deceased One', 'Family', 'staff', '+27821234567', (select id from public.cemetery_sites where reference = 'A-001'), null,
    'e1e13000-0000-0000-0000-000000000001', null, null, false, null,
    'e1e15000-0000-0000-0000-000000000001', '{"items":[{"code":"OPENING"}]}', null,
    array['e1e14000-0000-0000-0000-000000000001'::uuid], 'idem-book-0001') ->> 'status',
  'confirmed', 'a staff booking is confirmed at once'
);
select is(
  (select jsonb_build_array(left(reference, 3), status, invoice_id is not null) from public.cemetery_burial_bookings where idempotency_key = 'idem-book-0001'),
  '["BK-", "confirmed", true]'::jsonb, 'it gets a BK- reference and its services invoice'
);
select is(
  (select gross_total from public.cemetery_invoices i join public.cemetery_burial_bookings b on b.invoice_id = i.id where b.idempotency_key = 'idem-book-0001'),
  2300.00::numeric, 'the invoice is priced from the active price book'
);
select is(
  (select count(*)::int from public.cemetery_tasks t join public.cemetery_burial_bookings b on b.id = t.booking_id where b.idempotency_key = 'idem-book-0001'),
  3, 'opening, preparation and closing tasks are created'
);
select is(
  public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:00') at time zone 'Africa/Johannesburg',
    'Other', 'Other', 'staff', null, null, null, null, null, null, false, null, null, null, null, null, 'idem-book-0001') ->> 'replayed',
  'true', 'a retried booking with the same key returns the original'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '17:00') at time zone 'Africa/Johannesburg', 'Late', 'Family', 'staff')$$,
  '22023', 'cemetery_slot_outside_hours: burials on that day are between 08:00 and 16:00', 'outside the operating hours is refused'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', now() + interval '3 hours', 'Soon', 'Family', 'staff')$$,
  '22023', null, 'less than the minimum notice is refused'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', now() + interval '3 hours', 'Soon', 'Family', 'staff', null, null, null, null, null, null, true, null)$$,
  '22023', 'cemetery_urgent_reason_required: give the reason the burial is urgent', 'an urgent booking needs a reason'
);
select is(
  public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', date_trunc('hour', now()) + interval '3 hours', 'Urgent One', 'Family', 'staff',
    null, null, null, null, null, null, true, 'Religious requirement: burial within 24 hours') ->> 'status',
  'confirmed', 'staff can book an urgent burial inside the notice period'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + 90) + time '09:00', 'Far', 'Family', 'staff')$$,
  '22023', null, 'beyond the booking horizon is refused'
);
insert into public.cemetery_schedule_exceptions (org_id, cemetery_id, on_date, closed, reason)
select 'e1e10000-0000-0000-0000-00000000000a', 'e1e11000-0000-0000-0000-000000000001', d + 1, true, 'Public holiday' from t_day;
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + 1 + time '09:00') at time zone 'Africa/Johannesburg', 'Holiday', 'Family', 'staff')$$,
  '22023', 'cemetery_slot_closed: the cemetery does not take burials on that day (Public holiday)', 'a closed exception day is refused, with its reason'
);

-- capacity 2 at 09:00 (one already taken)
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:00') at time zone 'Africa/Johannesburg', 'Same grave', 'Family', 'staff', null,
      (select id from public.cemetery_sites where reference = 'A-001'))$$,
  '23P01', null, 'the same grave site cannot have overlapping bookings (even with capacity left)'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:00') at time zone 'Africa/Johannesburg', 'Crew clash', 'Family', 'staff', null, null, null, null, null, null, false, null,
      null, null, null, array['e1e14000-0000-0000-0000-000000000001'::uuid])$$,
  '23P01', null, 'a crew cannot be in two burials at the same time'
);
select is(
  public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:00') at time zone 'Africa/Johannesburg', 'Deceased Two', 'Family', 'staff') ->> 'status',
  'confirmed', 'a second burial fits the 09:00 slot (capacity 2)'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:00') at time zone 'Africa/Johannesburg', 'Deceased Three', 'Family', 'staff')$$,
  '22023', 'cemetery_slot_full: that time is fully booked', 'a third burial in the same slot is refused'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:30') at time zone 'Africa/Johannesburg', 'Overlap', 'Family', 'staff')$$,
  '22023', 'cemetery_slot_full: that time is fully booked', 'an overlapping time counts against the same capacity'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '09:30') at time zone 'Africa/Johannesburg', 'Crew clash', 'Family', 'staff', null, null, null, null, null, null, true, 'test urgent',
      null, null, null, array['e1e14000-0000-0000-0000-000000000001'::uuid])$$,
  '22023', null, 'capacity is checked before resources (the slot is full)'
);
select is(
  (select count(*)::int from public.cemetery_available_slots('e1e11000-0000-0000-0000-000000000001', (select d from t_day))),
  7, 'available slots: 8 hourly slots, 09:00 is full'
);
reset role;
update public.cemetery_resources set active = false where name = 'Crew 1';
set local role authenticated;
set local "request.jwt.claim.sub" = 'e1000000-0000-0000-0000-000000000001';
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '15:00') at time zone 'Africa/Johannesburg', 'Inactive crew', 'Family', 'staff', null, null, null, null, null, null, false, null,
      null, null, null, array['e1e14000-0000-0000-0000-000000000001'::uuid])$$,
  '22023', null, 'an inactive crew cannot be booked'
);
reset role;
update public.cemetery_resources set active = true where name = 'Crew 1';
set local role authenticated;
set local "request.jwt.claim.sub" = 'e1000000-0000-0000-0000-000000000001';

-- ============ channels ============
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '11:00') at time zone 'Africa/Johannesburg', 'Web', 'Family', 'web')$$,
  '42501', null, 'a signed-in user cannot create a customer-channel booking directly'
);
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
select is(
  public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '11:00') at time zone 'Africa/Johannesburg',
    'Web Deceased', 'Web Family', 'web', '+27831234567', null, null, 'e1e13000-0000-0000-0000-000000000001', null, null, false, null,
    'e1e15000-0000-0000-0000-000000000001', '{"items":[{"code":"OPENING"}]}', null, null, 'idem-web-00001') ->> 'status',
  'requested', 'in approval mode a website request waits for staff'
);
select is(
  (select invoice_id from public.cemetery_burial_bookings where idempotency_key = 'idem-web-00001'),
  null, 'no invoice until it is confirmed'
);
update public.cemetery_schedule_settings set scheduling_mode = 'automatic' where cemetery_id = 'e1e11000-0000-0000-0000-000000000001';
select is(
  public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '12:00') at time zone 'Africa/Johannesburg',
    'Web Auto Deceased', 'Web Family', 'web') ->> 'status',
  'confirmed', 'in automatic mode a website request that fits every rule is confirmed at once (by message: see cemetery_assistant.test.sql)'
);
select is(
  public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '13:00') at time zone 'Africa/Johannesburg',
    'Urgent SMS', 'SMS Family', 'sms', null, null, null, null, null, null, true, 'Family request') ->> 'status',
  'requested', 'an urgent customer request always waits for staff, even in automatic mode'
);
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', now() + interval '3 hours', 'Rush', 'Family', 'sms', null, null, null, null, null, null, true, 'Family request')$$,
  '22023', null, 'customer channels cannot bypass the notice period, even when urgent'
);
reset role;
update public.organizations set cemetery_enabled = false where id = 'e1e10000-0000-0000-0000-00000000000a';
set local role service_role;
select throws_ok(
  $$select public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '15:00') at time zone 'Africa/Johannesburg', 'Module off', 'Family', 'web')$$,
  '42501', null, 'the channel service cannot book for an organisation with the module switched off'
);
select is((select count(*)::int from public.cemetery_available_slots('e1e11000-0000-0000-0000-000000000001', (select d from t_day))), 0,
  'and sees no availability for it');
reset role;
update public.organizations set cemetery_enabled = true where id = 'e1e10000-0000-0000-0000-00000000000a';
set local role service_role;

-- ============ decisions ============
reset role;
set local "request.jwt.claim.role" = 'authenticated';
set local role authenticated;
set local "request.jwt.claim.sub" = 'e1000000-0000-0000-0000-000000000001';
select throws_ok(
  $$select public.cemetery_decide_booking((select id from public.cemetery_burial_bookings where idempotency_key = 'idem-web-00001'), false, '')$$,
  '22023', null, 'declining needs a reason'
);
insert into public.cemetery_schedule_exceptions (org_id, cemetery_id, on_date, closed, reason)
select 'e1e10000-0000-0000-0000-00000000000a', 'e1e11000-0000-0000-0000-000000000001', d, true, 'Flooding' from t_day;
select throws_ok(
  $$select public.cemetery_decide_booking((select id from public.cemetery_burial_bookings where idempotency_key = 'idem-web-00001'), true)$$,
  '22023', null, 'approval re-checks the rules: a day closed since the request cannot be confirmed'
);
delete from public.cemetery_schedule_exceptions where reason = 'Flooding';
select is(
  public.cemetery_decide_booking((select id from public.cemetery_burial_bookings where idempotency_key = 'idem-web-00001'), true),
  'confirmed', 'a manager approves the website request'
);
select isnt(
  (select invoice_id from public.cemetery_burial_bookings where idempotency_key = 'idem-web-00001'),
  null, 'approval raises the services invoice'
);
select throws_ok(
  $$select public.cemetery_decide_booking((select id from public.cemetery_burial_bookings where idempotency_key = 'idem-web-00001'), true)$$,
  '22023', null, 'a decided booking cannot be decided again'
);

-- ============ reschedule, cancel, complete ============
select throws_ok(
  $$select public.cemetery_reschedule_booking((select id from public.cemetery_burial_bookings where idempotency_key = 'idem-web-00001'), ((select d from t_day) + time '09:00') at time zone 'Africa/Johannesburg', 'Family asked')$$,
  '22023', 'cemetery_slot_full: that time is fully booked', 'rescheduling into a full slot is refused'
);
select lives_ok(
  $$select public.cemetery_reschedule_booking((select id from public.cemetery_burial_bookings where idempotency_key = 'idem-book-0001'), ((select d from t_day) + time '14:00') at time zone 'Africa/Johannesburg', 'Family asked for the afternoon')$$,
  'a booking moves to a free slot'
);
select is(
  (select min(due_at) from public.cemetery_tasks t join public.cemetery_burial_bookings b on b.id = t.booking_id where b.idempotency_key = 'idem-book-0001'),
  ((select d from t_day) + time '14:00') at time zone 'Africa/Johannesburg' - interval '1 day',
  'its open tasks move with it'
);
select lives_ok(
  $$select public.cemetery_cancel_booking((select id from public.cemetery_burial_bookings where idempotency_key = 'idem-book-0001'), 'Family moved the burial elsewhere')$$,
  'a booking can be cancelled with a reason'
);
select is(
  (select count(*)::int from public.cemetery_tasks t join public.cemetery_burial_bookings b on b.id = t.booking_id where b.idempotency_key = 'idem-book-0001' and t.status = 'cancelled'),
  3, 'cancelling cancels its open tasks'
);
select is(
  public.cemetery_create_booking('e1e11000-0000-0000-0000-000000000001', ((select d from t_day) + time '14:00') at time zone 'Africa/Johannesburg', 'Crew free again', 'Family', 'staff',
    null, (select id from public.cemetery_sites where reference = 'A-001'), null, null, null, null, false, null, null, null, null,
    array['e1e14000-0000-0000-0000-000000000001'::uuid]) ->> 'status',
  'confirmed', 'the cancelled booking released its grave site and crew'
);
select throws_ok(
  $$select public.cemetery_complete_booking((select id from public.cemetery_burial_bookings where deceased_name = 'Deceased Two'))$$,
  '22023', null, 'a burial cannot be completed before it starts'
);

-- ============ tasks ============
select throws_ok(
  $$select public.cemetery_save_task('e1e11000-0000-0000-0000-000000000001', 'Mow section A', now() + interval '1 day', 'maintenance', 'e1000000-0000-0000-0000-000000000004')$$,
  '22023', null, 'tasks cannot be assigned to someone outside the organisation'
);
select lives_ok(
  $$select public.cemetery_save_task('e1e11000-0000-0000-0000-000000000001', 'Mow section A', now() + interval '1 day', 'maintenance', 'e1000000-0000-0000-0000-000000000002')$$,
  'a manager assigns a task to a staff member'
);
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'e1000000-0000-0000-0000-000000000002';
select lives_ok(
  $$select public.cemetery_update_task((select id from public.cemetery_tasks where title = 'Mow section A'), 'done')$$,
  'the assignee marks their task done'
);
select throws_ok(
  $$select public.cemetery_update_task((select id from public.cemetery_tasks where kind = 'grave_opening' and status = 'open' limit 1), 'done')$$,
  '42501', null, 'a non-manager cannot complete someone else''s task'
);

-- ============ isolation ============
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'e1000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_burial_bookings) + (select count(*)::int from public.cemetery_tasks), 0,
  'another organisation sees no bookings or tasks');
select is((select count(*)::int from public.cemetery_available_slots('e1e11000-0000-0000-0000-000000000001', (select d from t_day))), 0,
  'another organisation cannot read this cemetery''s availability');

reset role;
select * from finish();
rollback;
