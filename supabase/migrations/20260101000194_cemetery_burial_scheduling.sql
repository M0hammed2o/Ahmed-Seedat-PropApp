-- Cemetery burial scheduling: operating hours, exceptions, capacity, bookings from staff and customer channels,
-- approval or automatic mode, resources (crews / equipment), staff tasks, burial-service invoicing on confirmation
-- (docs/cemetery-v2/BURIAL_SCHEDULING.md).
--
-- Design rules:
--   * Nothing about any cemetery's rules is assumed. Operating days, hours, slot length, capacity, notice and the
--     scheduling mode are per-cemetery configuration. A cemetery with no operating hours accepts no bookings.
--   * Times are stored as timestamptz; opening hours are local (Africa/Johannesburg) wall-clock times.
--   * Conflicts are refused by the database:
--       - the same grave site cannot have two active bookings that overlap (exclusion constraint);
--       - a resource cannot be in two active bookings at the same time (exclusion constraint);
--       - the number of active bookings starting in one slot cannot exceed that slot's capacity (checked under a
--         row lock on the cemetery, so two simultaneous requests cannot both take the last place).
--   * Mode: in 'approval' mode every customer-channel request waits for staff; in 'automatic' mode a request that
--     fits every rule is confirmed at once. Staff bookings are confirmed directly. Urgent requests from customer
--     channels always wait for staff.
--   * On confirmation a burial-services invoice is raised from the cemetery's ACTIVE price book when a priced
--     selection and a rights holder are attached (idempotent per booking), and default preparation tasks are
--     created if the cemetery enables them.
--   * Writes go through SECURITY DEFINER functions with explicit role checks (manager+ for staff actions; the service
--     role for customer channels, which the app calls only after its own channel checks). Tables are read-only to
--     clients.
--
-- Additive only. Rollback: supabase/rollback/20260101000194_down.sql.

-- ---------------------------------------------------------------------------------------------------------------
-- Configuration
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_schedule_settings (
  cemetery_id uuid primary key,
  org_id uuid not null references public.organizations(id) on delete restrict,
  id uuid not null default gen_random_uuid() unique,
  scheduling_mode text not null default 'approval' check (scheduling_mode in ('approval', 'automatic')),
  slot_minutes integer not null default 60 check (slot_minutes between 15 and 480),
  min_notice_hours integer not null default 24 check (min_notice_hours between 0 and 720),
  max_advance_days integer not null default 90 check (max_advance_days between 1 and 730),
  auto_tasks boolean not null default true,
  burial_price_book_selection jsonb,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict
);

create table public.cemetery_operating_hours (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  cemetery_id uuid not null,
  weekday integer not null check (weekday between 0 and 6), -- 0 = Sunday (extract(dow))
  opens time not null,
  closes time not null,
  capacity_per_slot integer not null default 1 check (capacity_per_slot between 1 and 50),
  unique (cemetery_id, weekday),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict,
  check (closes > opens)
);

create table public.cemetery_schedule_exceptions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  cemetery_id uuid not null,
  on_date date not null,
  closed boolean not null default true,
  opens time,
  closes time,
  capacity_per_slot integer check (capacity_per_slot is null or capacity_per_slot between 1 and 50),
  reason text not null check (length(btrim(reason)) between 1 and 200),
  unique (cemetery_id, on_date),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict,
  check (closed or (opens is not null and closes is not null and closes > opens))
);

create table public.cemetery_resources (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  cemetery_id uuid not null,
  name text not null check (length(btrim(name)) between 1 and 120),
  kind text not null check (kind in ('crew', 'equipment', 'venue')),
  active boolean not null default true,
  unique (id, org_id),
  unique (cemetery_id, name),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict
);

-- ---------------------------------------------------------------------------------------------------------------
-- Bookings, resources, tasks
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_burial_bookings (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  cemetery_id uuid not null,
  reference text not null,
  site_id uuid,
  sale_id uuid,
  purchaser_id uuid,
  deceased_name text not null check (length(btrim(deceased_name)) between 1 and 200),
  date_of_death date,
  contact_name text not null check (length(btrim(contact_name)) between 1 and 200),
  contact_phone_e164 text check (contact_phone_e164 is null or contact_phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  funeral_undertaker text check (funeral_undertaker is null or length(funeral_undertaker) <= 200),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'requested' check (status in ('requested', 'confirmed', 'completed', 'cancelled', 'declined')),
  source text not null check (source in ('staff', 'web', 'whatsapp', 'sms')),
  urgent boolean not null default false,
  urgent_reason text check (urgent_reason is null or length(urgent_reason) <= 500),
  price_book_id uuid,
  price_selection jsonb,
  invoice_id uuid,
  burial_id uuid,
  notes text check (notes is null or length(notes) <= 2000),
  decision_reason text check (decision_reason is null or length(decision_reason) <= 1000),
  idempotency_key text check (idempotency_key is null or length(idempotency_key) between 8 and 120),
  requested_by uuid references auth.users(id) on delete set null,
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, reference),
  unique (org_id, idempotency_key),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict,
  foreign key (site_id, org_id) references public.cemetery_sites(id, org_id) on delete restrict,
  foreign key (sale_id, org_id) references public.cemetery_sales(id, org_id) on delete restrict,
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (price_book_id, org_id) references public.cemetery_price_books(id, org_id) on delete restrict,
  foreign key (invoice_id, org_id) references public.cemetery_invoices(id, org_id) on delete restrict,
  check (ends_at > starts_at),
  check (not urgent or urgent_reason is not null),
  constraint cemetery_bookings_no_site_overlap exclude using gist (
    site_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  ) where (site_id is not null and status in ('requested', 'confirmed'))
);

create index cemetery_bookings_cemetery_time_idx on public.cemetery_burial_bookings (cemetery_id, starts_at);

create sequence public.cemetery_booking_reference_seq;

create table public.cemetery_booking_resources (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  booking_id uuid not null,
  resource_id uuid not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  unique (booking_id, resource_id),
  foreign key (booking_id, org_id) references public.cemetery_burial_bookings(id, org_id) on delete cascade,
  foreign key (resource_id, org_id) references public.cemetery_resources(id, org_id) on delete restrict,
  constraint cemetery_resource_no_overlap exclude using gist (
    resource_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  )
);

create table public.cemetery_tasks (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  cemetery_id uuid not null,
  booking_id uuid,
  title text not null check (length(btrim(title)) between 1 and 200),
  kind text not null default 'other' check (kind in ('grave_opening', 'preparation', 'closing', 'maintenance', 'other')),
  assigned_to uuid references auth.users(id) on delete set null,
  due_at timestamptz not null,
  status text not null default 'open' check (status in ('open', 'done', 'cancelled')),
  completed_at timestamptz,
  completed_by uuid references auth.users(id) on delete set null,
  notes text check (notes is null or length(notes) <= 2000),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict,
  foreign key (booking_id, org_id) references public.cemetery_burial_bookings(id, org_id) on delete restrict,
  check ((status = 'done') = (completed_at is not null))
);

create index cemetery_tasks_due_idx on public.cemetery_tasks (org_id, status, due_at);

create trigger set_cemetery_bookings_updated_at before update on public.cemetery_burial_bookings
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------------------------------------------
-- Rules
-- ---------------------------------------------------------------------------------------------------------------

-- Opening window and capacity for a cemetery on a local date (null opens = closed).
create or replace function public.cemetery_day_hours(p_cemetery_id uuid, p_date date)
returns table (opens time, closes time, capacity integer, reason text)
language sql
stable
security definer
set search_path = public
as $$
  select case when e.id is not null then (case when e.closed then null else e.opens end) else h.opens end,
         case when e.id is not null then (case when e.closed then null else e.closes end) else h.closes end,
         coalesce(e.capacity_per_slot, h.capacity_per_slot, 1),
         e.reason
    from (select 1) one
    left join public.cemetery_schedule_exceptions e on e.cemetery_id = p_cemetery_id and e.on_date = p_date
    left join public.cemetery_operating_hours h on h.cemetery_id = p_cemetery_id and h.weekday = extract(dow from p_date)::int;
$$;

-- Raises unless [p_start, p_end) fits the cemetery's hours, notice, horizon and capacity (excluding p_ignore_booking).
create or replace function public.cemetery_check_slot(
  p_cemetery_id uuid, p_start timestamptz, p_end timestamptz, p_urgent_staff boolean, p_ignore_booking uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_schedule_settings%rowtype;
  v_local_start timestamp := p_start at time zone 'Africa/Johannesburg';
  v_local_end timestamp := p_end at time zone 'Africa/Johannesburg';
  v_day record;
  v_taken integer;
begin
  select * into v_s from public.cemetery_schedule_settings where cemetery_id = p_cemetery_id;
  if not found then
    raise exception 'cemetery_schedule_not_configured: this cemetery has no booking settings yet' using errcode = '22023';
  end if;
  if v_local_start::date <> v_local_end::date and v_local_end::time <> time '00:00' then
    raise exception 'cemetery_slot_spans_days: a booking must start and end on the same day' using errcode = '22023';
  end if;
  if p_start < now() then
    raise exception 'cemetery_slot_in_past: that time has already passed' using errcode = '22023';
  end if;
  if not p_urgent_staff and p_start < now() + make_interval(hours => v_s.min_notice_hours) then
    raise exception 'cemetery_slot_notice: bookings need at least % hours'' notice (urgent burials: ask staff)', v_s.min_notice_hours
      using errcode = '22023';
  end if;
  if p_start > now() + make_interval(days => v_s.max_advance_days) then
    raise exception 'cemetery_slot_too_far: bookings can be made up to % days ahead', v_s.max_advance_days using errcode = '22023';
  end if;
  select * into v_day from public.cemetery_day_hours(p_cemetery_id, v_local_start::date);
  if v_day.opens is null then
    raise exception 'cemetery_slot_closed: the cemetery does not take burials on that day%',
      coalesce(' (' || v_day.reason || ')', '') using errcode = '22023';
  end if;
  if not p_urgent_staff and (v_local_start::time < v_day.opens or v_local_end::time > v_day.closes
                             or (v_local_end::time = time '00:00' and v_day.closes <> time '23:59:59')) then
    raise exception 'cemetery_slot_outside_hours: burials on that day are between % and %',
      to_char(v_day.opens, 'HH24:MI'), to_char(v_day.closes, 'HH24:MI') using errcode = '22023';
  end if;
  select count(*) into v_taken
    from public.cemetery_burial_bookings b
   where b.cemetery_id = p_cemetery_id and b.status in ('requested', 'confirmed')
     and b.id is distinct from p_ignore_booking
     and tstzrange(b.starts_at, b.ends_at, '[)') && tstzrange(p_start, p_end, '[)');
  if v_taken >= v_day.capacity then
    raise exception 'cemetery_slot_full: that time is fully booked' using errcode = '22023';
  end if;
end;
$$;

-- Available start times for a day with remaining places (for staff, website and channels).
create or replace function public.cemetery_available_slots(p_cemetery_id uuid, p_date date)
returns table (starts_at timestamptz, ends_at timestamptz, remaining integer)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_schedule_settings%rowtype;
  v_day record;
  v_t timestamp;
  v_start timestamptz;
  v_end timestamptz;
  v_left integer;
begin
  select * into v_s from public.cemetery_schedule_settings where cemetery_id = p_cemetery_id;
  if not found then return; end if;
  -- Tenant isolation: staff see their own cemeteries; the public website and channels call through the service role,
  -- and only for organisations with the module switched on.
  if auth.role() = 'service_role' then
    if not exists (select 1 from public.organizations where id = v_s.org_id and cemetery_enabled) then
      return;
    end if;
  elsif v_s.org_id not in (select public.cemetery_org_ids('accountant')) then
    return;
  end if;
  select * into v_day from public.cemetery_day_hours(p_cemetery_id, p_date);
  if v_day.opens is null then return; end if;
  v_t := p_date + v_day.opens;
  while v_t + make_interval(mins => v_s.slot_minutes) <= p_date + v_day.closes loop
    v_start := v_t at time zone 'Africa/Johannesburg';
    v_end := (v_t + make_interval(mins => v_s.slot_minutes)) at time zone 'Africa/Johannesburg';
    select v_day.capacity - count(*) into v_left
      from public.cemetery_burial_bookings b
     where b.cemetery_id = p_cemetery_id and b.status in ('requested', 'confirmed')
       and tstzrange(b.starts_at, b.ends_at, '[)') && tstzrange(v_start, v_end, '[)');
    if v_start >= now() + make_interval(hours => v_s.min_notice_hours) and v_left > 0 then
      starts_at := v_start;
      ends_at := v_end;
      remaining := v_left;
      return next;
    end if;
    v_t := v_t + make_interval(mins => v_s.slot_minutes);
  end loop;
end;
$$;

-- Internal: on confirmation, raise the services invoice (idempotent) and create default tasks.
create or replace function public.cemetery_on_booking_confirmed(p_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b public.cemetery_burial_bookings%rowtype;
  v_s public.cemetery_schedule_settings%rowtype;
  v_invoice uuid;
begin
  select * into v_b from public.cemetery_burial_bookings where id = p_booking_id;
  select * into v_s from public.cemetery_schedule_settings where cemetery_id = v_b.cemetery_id;
  if v_b.invoice_id is null and v_b.purchaser_id is not null and v_b.price_book_id is not null and v_b.price_selection is not null then
    v_invoice := public.cemetery_invoice_from_quote(v_b.purchaser_id, v_b.price_book_id, v_b.price_selection, null, null,
                                                    v_b.sale_id, 'Burial ' || v_b.reference || ' — ' || v_b.deceased_name,
                                                    'booking-' || v_b.id::text);
    update public.cemetery_burial_bookings set invoice_id = v_invoice where id = v_b.id;
  end if;
  if coalesce(v_s.auto_tasks, false) and not exists (select 1 from public.cemetery_tasks where booking_id = v_b.id) then
    insert into public.cemetery_tasks (org_id, cemetery_id, booking_id, title, kind, due_at, created_by)
    values (v_b.org_id, v_b.cemetery_id, v_b.id, 'Open grave for ' || v_b.reference, 'grave_opening',
            v_b.starts_at - interval '1 day', auth.uid()),
           (v_b.org_id, v_b.cemetery_id, v_b.id, 'Prepare area for ' || v_b.reference, 'preparation',
            v_b.starts_at - interval '2 hours', auth.uid()),
           (v_b.org_id, v_b.cemetery_id, v_b.id, 'Close grave after ' || v_b.reference, 'closing',
            v_b.ends_at + interval '2 hours', auth.uid());
  end if;
end;
$$;

-- Create a booking. Staff (manager+): p_source = 'staff', confirmed at once (urgent allowed outside hours / notice).
-- Customer channels (service role only): 'web' | 'whatsapp' | 'sms', confirmed only in automatic mode and never when
-- urgent. Idempotent by key.
create or replace function public.cemetery_create_booking(
  p_cemetery_id uuid,
  p_starts_at timestamptz,
  p_deceased_name text,
  p_contact_name text,
  p_source text,
  p_contact_phone text default null,
  p_site_id uuid default null,
  p_sale_id uuid default null,
  p_purchaser_id uuid default null,
  p_date_of_death date default null,
  p_funeral_undertaker text default null,
  p_urgent boolean default false,
  p_urgent_reason text default null,
  p_price_book_id uuid default null,
  p_price_selection jsonb default null,
  p_notes text default null,
  p_resource_ids uuid[] default null,
  p_idempotency_key text default null,
  p_duration_minutes integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_s public.cemetery_schedule_settings%rowtype;
  v_existing public.cemetery_burial_bookings%rowtype;
  v_end timestamptz;
  v_status text;
  v_id uuid;
  v_ref text;
  r uuid;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id for update;
  if v_org is null then
    raise exception 'cemetery_not_found: cemetery not found' using errcode = 'P0002';
  end if;
  if p_source = 'staff' then
    perform public.cemetery_require_role(v_org, 'manager');
  elsif p_source in ('web', 'whatsapp', 'sms') then
    if auth.role() is distinct from 'service_role' then
      raise exception 'cemetery_forbidden: customer-channel bookings are accepted only through the channel service'
        using errcode = '42501';
    end if;
    perform public.cemetery_require_role(v_org, 'manager'); -- service role: module must be enabled
  else
    raise exception 'cemetery_invalid_source: unknown booking source' using errcode = '22023';
  end if;
  if p_idempotency_key is not null then
    select * into v_existing from public.cemetery_burial_bookings where org_id = v_org and idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('booking_id', v_existing.id, 'reference', v_existing.reference, 'status', v_existing.status,
                                'replayed', true);
    end if;
  end if;
  select * into v_s from public.cemetery_schedule_settings where cemetery_id = p_cemetery_id;
  if not found then
    raise exception 'cemetery_schedule_not_configured: this cemetery has no booking settings yet' using errcode = '22023';
  end if;
  if p_urgent and (p_urgent_reason is null or length(btrim(p_urgent_reason)) < 3) then
    raise exception 'cemetery_urgent_reason_required: give the reason the burial is urgent' using errcode = '22023';
  end if;
  v_end := p_starts_at + make_interval(mins => coalesce(p_duration_minutes, v_s.slot_minutes));
  perform public.cemetery_check_slot(p_cemetery_id, p_starts_at, v_end, p_source = 'staff' and p_urgent, null);
  if p_site_id is not null and not exists (select 1 from public.cemetery_sites where id = p_site_id and cemetery_id = p_cemetery_id) then
    raise exception 'cemetery_site_not_found' using errcode = 'P0002';
  end if;
  if p_purchaser_id is not null and not exists (select 1 from public.cemetery_purchasers where id = p_purchaser_id and org_id = v_org) then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;

  v_status := case
                when p_source = 'staff' then 'confirmed'
                when v_s.scheduling_mode = 'automatic' and not p_urgent then 'confirmed'
                else 'requested'
              end;
  v_ref := 'BK-' || lpad(nextval('public.cemetery_booking_reference_seq')::text, 6, '0');
  begin
    insert into public.cemetery_burial_bookings (org_id, cemetery_id, reference, site_id, sale_id, purchaser_id, deceased_name,
                                                 date_of_death, contact_name, contact_phone_e164, funeral_undertaker,
                                                 starts_at, ends_at, status, source, urgent, urgent_reason, price_book_id,
                                                 price_selection, notes, idempotency_key, requested_by, decided_at, decided_by)
    values (v_org, p_cemetery_id, v_ref, p_site_id, p_sale_id, p_purchaser_id, p_deceased_name, p_date_of_death, p_contact_name,
            p_contact_phone, p_funeral_undertaker, p_starts_at, v_end, v_status, p_source, coalesce(p_urgent, false),
            p_urgent_reason, p_price_book_id, p_price_selection, p_notes, p_idempotency_key, auth.uid(),
            case when v_status = 'confirmed' then now() end, case when v_status = 'confirmed' then auth.uid() end)
    returning id into v_id;
    foreach r in array coalesce(p_resource_ids, '{}'::uuid[]) loop
      if not exists (select 1 from public.cemetery_resources where id = r and cemetery_id = p_cemetery_id and active) then
        raise exception 'cemetery_resource_unavailable: a chosen crew / resource is inactive or belongs to another cemetery'
          using errcode = '22023';
      end if;
      insert into public.cemetery_booking_resources (org_id, booking_id, resource_id, starts_at, ends_at)
      values (v_org, v_id, r, p_starts_at, v_end);
    end loop;
  exception when exclusion_violation then
    raise exception 'cemetery_booking_conflict: that grave site or a chosen crew / resource is already booked at that time'
      using errcode = '23P01';
  end;
  if v_status = 'confirmed' then
    perform public.cemetery_on_booking_confirmed(v_id);
  end if;
  return jsonb_build_object('booking_id', v_id, 'reference', v_ref, 'status', v_status, 'replayed', false);
end;
$$;

-- Approve or decline a requested booking (manager+). Approval re-checks the slot.
create or replace function public.cemetery_decide_booking(p_booking_id uuid, p_approve boolean, p_reason text default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b public.cemetery_burial_bookings%rowtype;
begin
  select * into v_b from public.cemetery_burial_bookings where id = p_booking_id;
  if not found then
    raise exception 'cemetery_booking_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_b.org_id, 'manager');
  perform 1 from public.cemeteries where id = v_b.cemetery_id for update;
  select * into v_b from public.cemetery_burial_bookings where id = p_booking_id for update;
  if v_b.status <> 'requested' then
    raise exception 'cemetery_booking_not_requested: only a waiting request can be approved or declined' using errcode = '22023';
  end if;
  if p_approve then
    if v_b.starts_at < now() then
      raise exception 'cemetery_slot_in_past: that time has already passed; reschedule it first' using errcode = '22023';
    end if;
    -- Re-check the rules as they are now (a day may have been closed since the request); staff approving an urgent
    -- request may confirm it outside the normal hours and notice.
    perform public.cemetery_check_slot(v_b.cemetery_id, v_b.starts_at, v_b.ends_at, v_b.urgent, v_b.id);
    update public.cemetery_burial_bookings set status = 'confirmed', decided_by = auth.uid(), decided_at = now(),
           decision_reason = p_reason where id = v_b.id;
    perform public.cemetery_on_booking_confirmed(v_b.id);
    return 'confirmed';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'cemetery_reason_required: give the reason for declining' using errcode = '22023';
  end if;
  update public.cemetery_burial_bookings set status = 'declined', decided_by = auth.uid(), decided_at = now(),
         decision_reason = p_reason where id = v_b.id;
  delete from public.cemetery_booking_resources where booking_id = v_b.id;
  return 'declined';
end;
$$;

-- Move a requested or confirmed booking (manager+). Staff may move urgent bookings outside the normal rules.
create or replace function public.cemetery_reschedule_booking(p_booking_id uuid, p_new_start timestamptz, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b public.cemetery_burial_bookings%rowtype;
  v_end timestamptz;
begin
  select * into v_b from public.cemetery_burial_bookings where id = p_booking_id;
  if not found then
    raise exception 'cemetery_booking_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_b.org_id, 'manager');
  perform 1 from public.cemeteries where id = v_b.cemetery_id for update;
  select * into v_b from public.cemetery_burial_bookings where id = p_booking_id for update;
  if v_b.status not in ('requested', 'confirmed') then
    raise exception 'cemetery_booking_closed: a completed, cancelled or declined booking cannot be moved' using errcode = '22023';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'cemetery_reason_required: give the reason for rescheduling' using errcode = '22023';
  end if;
  v_end := p_new_start + (v_b.ends_at - v_b.starts_at);
  perform public.cemetery_check_slot(v_b.cemetery_id, p_new_start, v_end, v_b.urgent, v_b.id);
  begin
    update public.cemetery_burial_bookings
       set starts_at = p_new_start, ends_at = v_end,
           notes = left(coalesce(notes || E'\n', '') || 'Rescheduled from ' ||
                        to_char(v_b.starts_at at time zone 'Africa/Johannesburg', 'YYYY-MM-DD HH24:MI') || ': ' || p_reason, 2000)
     where id = v_b.id;
    update public.cemetery_booking_resources set starts_at = p_new_start, ends_at = v_end where booking_id = v_b.id;
  exception when exclusion_violation then
    raise exception 'cemetery_booking_conflict: that grave site or a chosen crew / resource is already booked at that time'
      using errcode = '23P01';
  end;
  update public.cemetery_tasks
     set due_at = due_at + (p_new_start - v_b.starts_at)
   where booking_id = v_b.id and status = 'open';
end;
$$;

-- Cancel (manager+, reason required). Releases resources and cancels open tasks; an invoice stays for staff to credit.
create or replace function public.cemetery_cancel_booking(p_booking_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b public.cemetery_burial_bookings%rowtype;
begin
  select * into v_b from public.cemetery_burial_bookings where id = p_booking_id for update;
  if not found then
    raise exception 'cemetery_booking_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_b.org_id, 'manager');
  if v_b.status not in ('requested', 'confirmed') then
    raise exception 'cemetery_booking_closed: this booking is already closed' using errcode = '22023';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'cemetery_reason_required: give the reason for cancelling' using errcode = '22023';
  end if;
  update public.cemetery_burial_bookings set status = 'cancelled', decision_reason = p_reason, decided_by = auth.uid(),
         decided_at = now() where id = v_b.id;
  delete from public.cemetery_booking_resources where booking_id = v_b.id;
  update public.cemetery_tasks set status = 'cancelled' where booking_id = v_b.id and status = 'open';
end;
$$;

-- Mark a confirmed booking completed, optionally linking the burial-register entry (manager+).
create or replace function public.cemetery_complete_booking(p_booking_id uuid, p_burial_id uuid default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b public.cemetery_burial_bookings%rowtype;
begin
  select * into v_b from public.cemetery_burial_bookings where id = p_booking_id for update;
  if not found then
    raise exception 'cemetery_booking_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_b.org_id, 'manager');
  if v_b.status <> 'confirmed' then
    raise exception 'cemetery_booking_not_confirmed: only a confirmed booking can be completed' using errcode = '22023';
  end if;
  if v_b.starts_at > now() then
    raise exception 'cemetery_booking_not_started: a burial can be completed only after it has started' using errcode = '22023';
  end if;
  if p_burial_id is not null and not exists (select 1 from public.cemetery_burials where id = p_burial_id and org_id = v_b.org_id) then
    raise exception 'cemetery_burial_not_found' using errcode = 'P0002';
  end if;
  update public.cemetery_burial_bookings set status = 'completed', burial_id = p_burial_id where id = v_b.id;
  delete from public.cemetery_booking_resources where booking_id = v_b.id;
end;
$$;

-- Tasks: create, assign, complete (manager+; the assignee may complete their own task).
create or replace function public.cemetery_save_task(
  p_cemetery_id uuid, p_title text, p_due_at timestamptz, p_kind text default 'other', p_assigned_to uuid default null,
  p_booking_id uuid default null, p_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_id uuid;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  perform public.cemetery_require_role(v_org, 'manager');
  if p_assigned_to is not null and not exists (
       select 1 from public.organization_members where org_id = v_org and user_id = p_assigned_to and status = 'active') then
    raise exception 'cemetery_assignee_not_member: tasks can only be assigned to staff of this organisation' using errcode = '22023';
  end if;
  insert into public.cemetery_tasks (org_id, cemetery_id, booking_id, title, kind, assigned_to, due_at, notes, created_by)
  values (v_org, p_cemetery_id, p_booking_id, p_title, p_kind, p_assigned_to, p_due_at, p_notes, auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.cemetery_update_task(p_task_id uuid, p_status text default null, p_assigned_to uuid default null,
                                                       p_clear_assignee boolean default false)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.cemetery_tasks%rowtype;
  v_is_manager boolean;
begin
  select * into v_t from public.cemetery_tasks where id = p_task_id for update;
  if not found then
    raise exception 'cemetery_task_not_found' using errcode = 'P0002';
  end if;
  v_is_manager := v_t.org_id in (select public.cemetery_org_ids('manager'));
  -- NULL-safe: an unassigned task (assigned_to null) must not slip through the comparison.
  if not v_is_manager and not (coalesce(v_t.assigned_to = auth.uid(), false) and p_status is not distinct from 'done' and p_assigned_to is null
                               and not p_clear_assignee and v_t.org_id in (select public.cemetery_org_ids('accountant'))) then
    raise exception 'cemetery_forbidden: you do not have permission to do that' using errcode = '42501';
  end if;
  if p_assigned_to is not null and not exists (
       select 1 from public.organization_members where org_id = v_t.org_id and user_id = p_assigned_to and status = 'active') then
    raise exception 'cemetery_assignee_not_member: tasks can only be assigned to staff of this organisation' using errcode = '22023';
  end if;
  if p_status is not null and p_status not in ('open', 'done', 'cancelled') then
    raise exception 'cemetery_invalid_task_status: unknown status' using errcode = '22023';
  end if;
  update public.cemetery_tasks
     set status = coalesce(p_status, status),
         completed_at = case when coalesce(p_status, status) = 'done' then coalesce(completed_at, now()) else null end,
         completed_by = case when coalesce(p_status, status) = 'done' then coalesce(completed_by, auth.uid()) else null end,
         assigned_to = case when p_clear_assignee then null else coalesce(p_assigned_to, assigned_to) end
   where id = v_t.id;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Audit, RLS, privileges
-- ---------------------------------------------------------------------------------------------------------------

create trigger cemetery_schedule_settings_audit_trigger after insert or update on public.cemetery_schedule_settings
  for each row execute function public.cemetery_audit_trigger('id', 'cemetery_id', 'scheduling_mode', 'slot_minutes', 'min_notice_hours', 'max_advance_days');
create trigger cemetery_operating_hours_audit_trigger after insert or update or delete on public.cemetery_operating_hours
  for each row execute function public.cemetery_audit_trigger('id', 'cemetery_id', 'weekday', 'opens', 'closes', 'capacity_per_slot');
create trigger cemetery_schedule_exceptions_audit_trigger after insert or update or delete on public.cemetery_schedule_exceptions
  for each row execute function public.cemetery_audit_trigger('id', 'cemetery_id', 'on_date', 'closed', 'reason');
create trigger cemetery_bookings_audit_trigger after insert or update on public.cemetery_burial_bookings
  for each row execute function public.cemetery_audit_trigger('id', 'reference', 'cemetery_id', 'site_id', 'status', 'source', 'starts_at', 'urgent', 'invoice_id');
create trigger cemetery_tasks_audit_trigger after insert or update on public.cemetery_tasks
  for each row execute function public.cemetery_audit_trigger('id', 'booking_id', 'kind', 'assigned_to', 'status', 'due_at');

do $$
declare
  t text;
begin
  foreach t in array array['cemetery_schedule_settings', 'cemetery_operating_hours', 'cemetery_schedule_exceptions',
                           'cemetery_resources', 'cemetery_burial_bookings', 'cemetery_booking_resources', 'cemetery_tasks'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using (org_id in (select public.cemetery_org_ids(''accountant'')))',
                   t || '_select_accountant_plus', t);
    execute format('revoke all on public.%I from authenticated, anon', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
  -- Configuration tables are edited directly by managers (RLS-scoped); bookings and tasks only through functions.
  foreach t in array array['cemetery_schedule_settings', 'cemetery_operating_hours', 'cemetery_schedule_exceptions',
                           'cemetery_resources'] loop
    execute format('create policy %I on public.%I for insert to authenticated with check (org_id in (select public.cemetery_org_ids(''manager'')))',
                   t || '_insert_manager_plus', t);
    execute format('create policy %I on public.%I for update to authenticated using (org_id in (select public.cemetery_org_ids(''manager''))) with check (org_id in (select public.cemetery_org_ids(''manager'')))',
                   t || '_update_manager_plus', t);
    execute format('grant insert, update on public.%I to authenticated', t);
  end loop;
  foreach t in array array['cemetery_operating_hours', 'cemetery_schedule_exceptions'] loop
    execute format('create policy %I on public.%I for delete to authenticated using (org_id in (select public.cemetery_org_ids(''manager'')))',
                   t || '_delete_manager_plus', t);
    execute format('grant delete on public.%I to authenticated', t);
  end loop;
end $$;

grant usage on sequence public.cemetery_booking_reference_seq to service_role;

revoke all on function public.cemetery_check_slot(uuid, timestamptz, timestamptz, boolean, uuid) from public, anon, authenticated;
revoke all on function public.cemetery_on_booking_confirmed(uuid) from public, anon, authenticated;
revoke all on function public.cemetery_day_hours(uuid, date) from public, anon, authenticated;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_available_slots(uuid, date)',
    'public.cemetery_create_booking(uuid, timestamptz, text, text, text, text, uuid, uuid, uuid, date, text, boolean, text, uuid, jsonb, text, uuid[], text, integer)',
    'public.cemetery_decide_booking(uuid, boolean, text)',
    'public.cemetery_reschedule_booking(uuid, timestamptz, text)',
    'public.cemetery_cancel_booking(uuid, text)',
    'public.cemetery_complete_booking(uuid, uuid)',
    'public.cemetery_save_task(uuid, text, timestamptz, text, uuid, uuid, text)',
    'public.cemetery_update_task(uuid, text, uuid, boolean)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
