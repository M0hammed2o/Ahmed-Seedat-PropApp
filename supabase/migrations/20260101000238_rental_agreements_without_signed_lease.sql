-- Migration 238: rental agreements without a signed lease document (TD-99).
--
-- Problem: a tenant recorded by occupancy only (233) cannot be billed. Every invoice, payment,
-- staff RLS policy, money function, Smart Utility charge and the Android invoice model is keyed on
-- a lease, so landlords who have never had signed leases could not bill electricity, water or other
-- recoverables until a lease document existed.
--
-- Decision (DECISIONS.md 2026-12-06): a billing arrangement IS a row in public.leases, flagged
-- agreement_basis = 'unsigned_agreement'. It reuses the whole verified billing pipeline unchanged
-- (manual invoices, utility charges, payments, voids, reversals, statements, mobile) instead of
-- making invoices lease-less, which would mean rewriting staff RLS, six money functions, the
-- utility engine and a non-null Android DTO. The alternative was rejected for that blast radius.
--
-- The concepts stay distinct:
--   occupancy                  public.unit_occupancies (233): who is physically in which units.
--   rental agreement           a leases row; 'unsigned_agreement' = recorded WITHOUT a signed document.
--   signed lease documentation leases.paperwork_status pending -> on_file (+ optional lease_documents row).
--   billing authorisation      leases.billing_authorised_by/_at: a named user with operations AND finance
--                              rights on the property authorised billing, at a recorded time.
--   billing commencement       leases.start_date for an unsigned agreement: the genuine date the
--                              authorising user confirmed billing starts from (never invented; it may
--                              not precede the recorded move-in date).
--   recurring rental invoicing leases.recurring_rent_invoicing + rent_tracking_start_date: OFF unless
--                              explicitly switched on, and never earlier than the current month, so
--                              utility/manual billing can run without automatic rent schedules (and so
--                              without automatic rent reminders).
--
-- Safety properties:
--   * only a VERIFIED occupancy can become an agreement (pending_verification never bills);
--   * nothing is created by imports: only the explicit RPCs below create agreements;
--   * no invoice, payment, journal, deposit or message is created here -- billing still happens through
--     the existing draft -> issue flows by a finance user;
--   * a multi-unit occupancy becomes one agreement row per unit (utility meters are per unit); the full
--     rent sits on the primary unit's row and the others carry rent 0 with recurring rent off, linked
--     by agreement_group_id, so rent is never split or double counted;
--   * agreement and billing-authorisation fields cannot be written through the table API at all, and
--     an unsigned agreement's rent/start can only change through the RPCs (guard trigger).

alter table public.leases
  add column agreement_basis text not null default 'standard'
    constraint leases_agreement_basis_check check (agreement_basis in ('standard', 'unsigned_agreement')),
  add column paperwork_status text
    constraint leases_paperwork_status_check check (paperwork_status in ('pending', 'on_file')),
  add column paperwork_completed_at timestamptz,
  add column paperwork_completed_by uuid references auth.users(id) on delete set null,
  add column paperwork_document_id uuid references public.lease_documents(id) on delete set null,
  add column paperwork_note text constraint leases_paperwork_note_length check (char_length(paperwork_note) <= 500),
  add column rent_amount_excl_vat numeric(10, 2) constraint leases_rent_excl_vat_check check (rent_amount_excl_vat >= 0),
  add column rent_vat_percent numeric(5, 2) constraint leases_rent_vat_percent_check check (rent_vat_percent between 0 and 100),
  add column recurring_rent_invoicing boolean not null default true,
  add column billing_authorised_by uuid references auth.users(id) on delete set null,
  add column billing_authorised_at timestamptz,
  add column source_occupancy_id uuid references public.unit_occupancies(id) on delete set null,
  add column agreement_group_id uuid;

alter table public.leases
  add constraint leases_unsigned_agreement_consistency check (
    agreement_basis = 'standard'
    or (paperwork_status is not null and billing_authorised_at is not null and rent_amount_excl_vat is not null)
  ),
  add constraint leases_paperwork_completion_consistency check (
    paperwork_completed_at is null or paperwork_status = 'on_file'
  ),
  add constraint leases_paperwork_on_file_has_time check (
    paperwork_status is distinct from 'on_file' or paperwork_completed_at is not null
  );

create index leases_source_occupancy_idx on public.leases (source_occupancy_id) where source_occupancy_id is not null;
create index leases_agreement_group_idx on public.leases (agreement_group_id) where agreement_group_id is not null;

comment on column public.leases.agreement_basis is
  '''standard'' = an ordinary lease record (unchanged behaviour). ''unsigned_agreement'' = a rental agreement
   recorded for billing WITHOUT a signed lease document (migration 238, TD-99); start_date is then the
   confirmed billing commencement date.';
comment on column public.leases.recurring_rent_invoicing is
  'false = generate_rent_schedules_for_lease() creates no rent schedules (so no rent invoices or rent
   reminders); utility and manual invoices still work. Default true keeps every existing lease unchanged.';

-- ---------------------------------------------------------------------------------------------
-- Guard: agreement fields are written only by the definer RPCs (current_user is the function
-- owner there); direct table writes run as anon/authenticated and are refused.
create or replace function public.guard_lease_agreement_fields()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.agreement_basis <> 'standard' or new.paperwork_status is not null or new.billing_authorised_by is not null
       or new.billing_authorised_at is not null or new.source_occupancy_id is not null or new.agreement_group_id is not null
       or new.rent_amount_excl_vat is not null or new.rent_vat_percent is not null or new.paperwork_completed_at is not null
       or new.paperwork_document_id is not null or new.paperwork_note is not null or new.recurring_rent_invoicing is distinct from true then
      raise exception 'insufficient_permission: rental agreements are recorded through the billing set-up, not directly'
        using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.agreement_basis, new.paperwork_status, new.paperwork_completed_at, new.paperwork_completed_by,
      new.paperwork_document_id, new.paperwork_note, new.rent_amount_excl_vat, new.rent_vat_percent,
      new.recurring_rent_invoicing, new.billing_authorised_by, new.billing_authorised_at,
      new.source_occupancy_id, new.agreement_group_id)
     is distinct from
     (old.agreement_basis, old.paperwork_status, old.paperwork_completed_at, old.paperwork_completed_by,
      old.paperwork_document_id, old.paperwork_note, old.rent_amount_excl_vat, old.rent_vat_percent,
      old.recurring_rent_invoicing, old.billing_authorised_by, old.billing_authorised_at,
      old.source_occupancy_id, old.agreement_group_id) then
    raise exception 'insufficient_permission: rental agreement fields change only through the billing set-up'
      using errcode = '42501';
  end if;
  if old.agreement_basis = 'unsigned_agreement'
     and (new.rent_amount is distinct from old.rent_amount or new.start_date is distinct from old.start_date
          or new.rent_tracking_start_date is distinct from old.rent_tracking_start_date) then
    raise exception 'insufficient_permission: change the rent or billing start of a rental agreement through its billing settings'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger guard_lease_agreement_fields_trigger
  before insert or update on public.leases
  for each row execute function public.guard_lease_agreement_fields();

-- ---------------------------------------------------------------------------------------------
-- Rent schedule generation honours recurring_rent_invoicing (body otherwise identical to 143).
create or replace function public.generate_rent_schedules_for_lease(
  p_lease_id uuid,
  p_through date default (current_date + interval '1 month')::date
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.leases%rowtype;
  v_anchor_date date;
  v_period_count integer;
  v_due_date date;
  v_created integer := 0;
begin
  select * into v_lease from public.leases where id = p_lease_id for update;
  if not found then
    raise exception 'Lease % not found', p_lease_id;
  end if;

  if v_lease.status <> 'active' then
    return 0;
  end if;
  -- 238: an agreement with recurring rent invoicing off gets no schedules, and an unsigned agreement's
  -- secondary unit rows (rent 0) never do.
  if not v_lease.recurring_rent_invoicing
     or (v_lease.agreement_basis = 'unsigned_agreement' and v_lease.rent_amount <= 0) then
    return 0;
  end if;

  v_anchor_date := coalesce(v_lease.rent_tracking_start_date, v_lease.start_date);

  select count(*) into v_period_count from public.rent_schedules where lease_id = p_lease_id;

  loop
    v_due_date := (v_anchor_date + (v_period_count || ' months')::interval)::date;
    exit when v_due_date > p_through;
    exit when v_lease.end_date is not null and v_due_date >= v_lease.end_date;

    insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
    values (v_lease.org_id, v_lease.id, v_due_date, v_lease.rent_amount, 'pending')
    on conflict (lease_id, due_date) do nothing;

    if found then
      v_created := v_created + 1;
    end if;

    v_period_count := v_period_count + 1;
  end loop;

  return v_created;
end;
$$;

revoke execute on function public.generate_rent_schedules_for_lease(uuid, date) from public;
revoke execute on function public.generate_rent_schedules_for_lease(uuid, date) from anon, authenticated;
grant execute on function public.generate_rent_schedules_for_lease(uuid, date) to service_role;

-- ---------------------------------------------------------------------------------------------
create or replace function public.create_rental_agreement_from_occupancy(
  p_occupancy_id uuid,
  p_billing_starts_on date,
  p_rent_invoicing_from date default null,
  p_rent_vat_percent numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_occ public.unit_occupancies%rowtype;
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_vat numeric;
  v_excl numeric(10, 2);
  v_gross numeric(10, 2);
  v_primary_unit uuid;
  v_primary_lease uuid;
  v_lease_id uuid;
  v_ids uuid[] := '{}';
  v_unit record;
  v_paperwork text;
  v_created integer := 0;
begin
  if auth.uid() is null then
    raise exception 'insufficient_permission: sign in required' using errcode = '42501';
  end if;
  select * into v_occ from public.unit_occupancies where id = p_occupancy_id for update;
  if v_occ.id is null then
    raise exception 'not_found: occupancy not found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_occ.org_id, 'agent')
     or not public.has_property_operations_write(v_occ.property_id)
     or not public.has_property_finance_write(v_occ.property_id) then
    raise exception 'insufficient_permission: setting up billing needs operations and finance rights on this property'
      using errcode = '42501';
  end if;
  if not public.has_tenant_property_access(v_occ.tenant_id, 'read_only') then
    raise exception 'insufficient_permission: this tenant is recorded at another property' using errcode = '42501';
  end if;
  if v_occ.status = 'pending_verification' then
    raise exception 'occupancy_not_verified: confirm that this tenant is in occupation before setting up billing'
      using errcode = '22023';
  end if;
  if v_occ.status <> 'occupied' then
    raise exception 'occupancy_closed: this occupancy has ended or already has an agreement' using errcode = '22023';
  end if;

  if p_billing_starts_on is null then
    raise exception 'invalid_field: the billing start date is required' using errcode = '22023';
  end if;
  if p_billing_starts_on > v_today + 366 then
    raise exception 'invalid_field: the billing start date is more than a year away' using errcode = '22023';
  end if;
  if v_occ.occupied_since is not null and p_billing_starts_on < v_occ.occupied_since then
    raise exception 'invalid_field: billing cannot start before the recorded move-in date' using errcode = '22023';
  end if;
  if p_rent_vat_percent is not null and (p_rent_vat_percent < 0 or p_rent_vat_percent > 100) then
    raise exception 'invalid_field: VAT must be between 0%% and 100%%' using errcode = '22023';
  end if;
  v_vat := coalesce(p_rent_vat_percent, v_occ.rent_vat_percent);
  if p_rent_invoicing_from is not null then
    if p_rent_invoicing_from < p_billing_starts_on then
      raise exception 'invalid_field: recurring rent cannot start before billing starts' using errcode = '22023';
    end if;
    if p_rent_invoicing_from < date_trunc('month', v_today)::date then
      raise exception 'rent_tracking_backdated: recurring rent can start this month at the earliest; record earlier amounts through an accounting cutover'
        using errcode = '22023';
    end if;
    if coalesce(v_occ.agreed_rent, 0) <= 0 then
      raise exception 'invalid_field: record the agreed rent before switching on recurring rent invoicing' using errcode = '22023';
    end if;
    if v_vat is null then
      raise exception 'rent_vat_required: say whether VAT applies to the rent (for example 0%% or 15%%) before switching on recurring rent invoicing'
        using errcode = '22023';
    end if;
  end if;

  v_excl := coalesce(v_occ.agreed_rent, 0);
  v_gross := case when v_vat is null then v_excl else round(v_excl * (100 + v_vat) / 100, 2) end;
  v_paperwork := case when v_occ.lease_paperwork = 'on_file' then 'on_file' else 'pending' end;

  select ou.unit_id into v_primary_unit
  from public.unit_occupancy_units ou
  where ou.occupancy_id = v_occ.id and ou.released_at is null
  order by ou.is_primary desc, ou.unit_id
  limit 1;
  if v_primary_unit is null then
    raise exception 'occupancy_closed: this occupancy has no current units' using errcode = '22023';
  end if;

  for v_unit in
    select ou.unit_id, u.status as unit_status, u.unit_label
    from public.unit_occupancy_units ou
    join public.units u on u.id = ou.unit_id
    where ou.occupancy_id = v_occ.id and ou.released_at is null
    order by (ou.unit_id = v_primary_unit), ou.unit_id
  loop
    perform 1 from public.units where id = v_unit.unit_id for update;
    if v_unit.unit_status = 'archived' then
      raise exception 'unit_archived: unit % is archived', v_unit.unit_label using errcode = '22023';
    end if;
    if exists (select 1 from public.leases l where l.unit_id = v_unit.unit_id and l.status = 'active') then
      raise exception 'unit_already_leased: unit % already has an active lease', v_unit.unit_label using errcode = '22023';
    end if;
    insert into public.leases (
      org_id, unit_id, start_date, rent_amount, deposit_amount, status, source,
      agreement_basis, paperwork_status, paperwork_completed_at, paperwork_completed_by,
      rent_amount_excl_vat, rent_vat_percent, recurring_rent_invoicing, rent_tracking_start_date,
      billing_authorised_by, billing_authorised_at, source_occupancy_id, agreement_group_id
    ) values (
      v_occ.org_id, v_unit.unit_id, p_billing_starts_on,
      case when v_unit.unit_id = v_primary_unit then v_gross else 0 end, 0, 'active', 'manual',
      'unsigned_agreement', v_paperwork,
      case when v_paperwork = 'on_file' then now() end,
      case when v_paperwork = 'on_file' then auth.uid() end,
      case when v_unit.unit_id = v_primary_unit then v_excl else 0 end,
      case when v_unit.unit_id = v_primary_unit then v_vat end,
      v_unit.unit_id = v_primary_unit and p_rent_invoicing_from is not null,
      case when v_unit.unit_id = v_primary_unit then p_rent_invoicing_from end,
      auth.uid(), now(), v_occ.id, v_occ.id
    ) returning id into v_lease_id;
    insert into public.lease_tenants (lease_id, tenant_id, is_primary) values (v_lease_id, v_occ.tenant_id, true);
    v_ids := v_ids || v_lease_id;
    if v_unit.unit_id = v_primary_unit then
      v_primary_lease := v_lease_id;
    end if;
  end loop;

  -- The activation trigger superseded the occupancy as each unit got its row; point it at the primary row.
  update public.unit_occupancies set superseded_by_lease_id = v_primary_lease where id = v_occ.id;
  update public.tenants set status = 'active' where id = v_occ.tenant_id and status = 'pending';

  if p_rent_invoicing_from is not null then
    v_created := public.generate_rent_schedules_for_lease(v_primary_lease);
  end if;

  perform public.write_lifecycle_audit_event(
    v_occ.org_id, 'user'::public.audit_actor_type, auth.uid(), 'lease.rental_agreement_recorded', 'leases', v_primary_lease,
    jsonb_build_object('occupancyId', v_occ.id, 'leaseIds', to_jsonb(v_ids), 'billingStartsOn', p_billing_starts_on,
                       'recurringRentFrom', p_rent_invoicing_from, 'paperwork', v_paperwork));

  return jsonb_build_object('primaryLeaseId', v_primary_lease, 'leaseIds', to_jsonb(v_ids), 'rentSchedulesCreated', v_created);
end;
$$;

comment on function public.create_rental_agreement_from_occupancy(uuid, date, date, numeric) is
  'TD-99 (238): turns a VERIFIED occupancy into a billable rental agreement without a signed lease: one
   leases row per current unit (full rent on the primary unit), agreement_basis unsigned_agreement,
   billing authorised by the caller (operations + finance rights required), start_date = the confirmed
   billing start. Recurring rent is off unless p_rent_invoicing_from is given (not before this month).
   Creates no invoice, payment, journal, deposit or message.';

-- ---------------------------------------------------------------------------------------------
create or replace function public.set_rental_agreement_rent_invoicing(
  p_lease_id uuid,
  p_from date,
  p_rent_vat_percent numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.leases%rowtype;
  v_property uuid;
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_vat numeric;
  v_created integer := 0;
  v_has_schedules boolean;
begin
  if auth.uid() is null then
    raise exception 'insufficient_permission: sign in required' using errcode = '42501';
  end if;
  select * into v_lease from public.leases where id = p_lease_id for update;
  if v_lease.id is null then
    raise exception 'not_found: agreement not found' using errcode = 'P0002';
  end if;
  v_property := public.lease_property_id(p_lease_id);
  if not public.has_org_role(v_lease.org_id, 'agent')
     or not public.has_property_operations_write(v_property)
     or not public.has_property_finance_write(v_property) then
    raise exception 'insufficient_permission: changing rent invoicing needs operations and finance rights on this property'
      using errcode = '42501';
  end if;
  if v_lease.agreement_basis <> 'unsigned_agreement' then
    raise exception 'invalid_field: only a rental agreement recorded without a signed lease uses these settings' using errcode = '22023';
  end if;
  if v_lease.status <> 'active' then
    raise exception 'occupancy_closed: this agreement is not active' using errcode = '22023';
  end if;
  if v_lease.rent_amount_excl_vat <= 0 then
    raise exception 'invalid_field: this agreement row carries no rent (the rent is on the primary unit)' using errcode = '22023';
  end if;

  if p_from is null then
    update public.leases set recurring_rent_invoicing = false where id = p_lease_id;
  else
    if p_rent_vat_percent is not null and (p_rent_vat_percent < 0 or p_rent_vat_percent > 100) then
      raise exception 'invalid_field: VAT must be between 0%% and 100%%' using errcode = '22023';
    end if;
    v_vat := coalesce(p_rent_vat_percent, v_lease.rent_vat_percent);
    if v_vat is null then
      raise exception 'rent_vat_required: say whether VAT applies to the rent before switching on recurring rent invoicing'
        using errcode = '22023';
    end if;
    if p_from < v_lease.start_date then
      raise exception 'invalid_field: recurring rent cannot start before billing starts' using errcode = '22023';
    end if;
    select exists (select 1 from public.rent_schedules where lease_id = p_lease_id) into v_has_schedules;
    if v_has_schedules and p_from is distinct from coalesce(v_lease.rent_tracking_start_date, v_lease.start_date) then
      raise exception 'rent_tracking_already_started: rent schedules already run from %; switch invoicing back on from that date',
        coalesce(v_lease.rent_tracking_start_date, v_lease.start_date) using errcode = '22023';
    end if;
    if not v_has_schedules and p_from < date_trunc('month', v_today)::date then
      raise exception 'rent_tracking_backdated: recurring rent can start this month at the earliest; record earlier amounts through an accounting cutover'
        using errcode = '22023';
    end if;
    update public.leases
      set recurring_rent_invoicing = true,
          rent_tracking_start_date = p_from,
          rent_vat_percent = v_vat,
          rent_amount = round(rent_amount_excl_vat * (100 + v_vat) / 100, 2)
      where id = p_lease_id;
    v_created := public.generate_rent_schedules_for_lease(p_lease_id);
  end if;

  perform public.write_lifecycle_audit_event(
    v_lease.org_id, 'user'::public.audit_actor_type, auth.uid(), 'lease.rent_invoicing_changed', 'leases', p_lease_id,
    jsonb_build_object('recurringRentFrom', p_from, 'rentVatPercent', v_vat));
  return jsonb_build_object('leaseId', p_lease_id, 'recurringRentInvoicing', p_from is not null, 'rentSchedulesCreated', v_created);
end;
$$;

comment on function public.set_rental_agreement_rent_invoicing(uuid, date, numeric) is
  'TD-99 (238): switches recurring rent invoicing on (from a date not before this month, VAT required) or
   off for an unsigned rental agreement. Existing schedules are never deleted or re-anchored.';

-- ---------------------------------------------------------------------------------------------
create or replace function public.record_rental_agreement_paperwork(
  p_lease_id uuid,
  p_lease_document_id uuid default null,
  p_note text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.leases%rowtype;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if auth.uid() is null then
    raise exception 'insufficient_permission: sign in required' using errcode = '42501';
  end if;
  select * into v_lease from public.leases where id = p_lease_id for update;
  if v_lease.id is null then
    raise exception 'not_found: agreement not found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_lease.org_id, 'agent')
     or not public.has_property_operations_write(public.lease_property_id(p_lease_id)) then
    raise exception 'insufficient_permission: you cannot update this agreement' using errcode = '42501';
  end if;
  if v_lease.agreement_basis <> 'unsigned_agreement' then
    raise exception 'invalid_field: only a rental agreement recorded without a signed lease tracks paperwork here' using errcode = '22023';
  end if;
  if p_lease_document_id is null and v_note is null then
    raise exception 'invalid_field: attach the signed document or say where the signed copy is kept' using errcode = '22023';
  end if;
  if char_length(coalesce(v_note, '')) > 500 then
    raise exception 'invalid_field: keep the note under 500 characters' using errcode = '22023';
  end if;
  if p_lease_document_id is not null and not exists (
    select 1 from public.lease_documents d
    where d.id = p_lease_document_id
      and d.lease_id = any (
        array(select l.id from public.leases l where l.agreement_group_id = v_lease.agreement_group_id or l.id = p_lease_id))
  ) then
    raise exception 'invalid_field: that document does not belong to this agreement' using errcode = '22023';
  end if;
  -- Paperwork covers the whole agreement (every unit row of the same occupancy).
  update public.leases
    set paperwork_status = 'on_file', paperwork_completed_at = now(), paperwork_completed_by = auth.uid(),
        paperwork_document_id = p_lease_document_id, paperwork_note = v_note
    where agreement_basis = 'unsigned_agreement'
      and (id = p_lease_id or (v_lease.agreement_group_id is not null and agreement_group_id = v_lease.agreement_group_id));
  perform public.write_lifecycle_audit_event(
    v_lease.org_id, 'user'::public.audit_actor_type, auth.uid(), 'lease.paperwork_recorded', 'leases', p_lease_id,
    jsonb_build_object('documentId', p_lease_document_id, 'hasNote', v_note is not null));
end;
$$;

comment on function public.record_rental_agreement_paperwork(uuid, uuid, text) is
  'TD-99 (238): records that the signed lease for an unsigned rental agreement is now on file (a
   lease_documents row of the agreement, or a note saying where the signed copy is kept). Billing is
   unaffected; the agreement keeps agreement_basis = unsigned_agreement as history.';

revoke all on function public.create_rental_agreement_from_occupancy(uuid, date, date, numeric) from public, anon;
revoke all on function public.set_rental_agreement_rent_invoicing(uuid, date, numeric) from public, anon;
revoke all on function public.record_rental_agreement_paperwork(uuid, uuid, text) from public, anon;
revoke all on function public.guard_lease_agreement_fields() from public, anon, authenticated;
grant execute on function public.create_rental_agreement_from_occupancy(uuid, date, date, numeric) to authenticated;
grant execute on function public.set_rental_agreement_rent_invoicing(uuid, date, numeric) to authenticated;
grant execute on function public.record_rental_agreement_paperwork(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- Fix (found while building 238): record_unit_occupancy() marked the smallest unit id as primary
-- because array(select distinct unnest(...)) does not preserve order. The primary unit now carries
-- the rent of a rental agreement, so the first unit the user chose must stay primary. Body otherwise
-- identical to 236.
create or replace function public.record_unit_occupancy(
  p_unit_ids uuid[],
  p_tenant_id uuid,
  p_agreed_rent numeric default null,
  p_rent_vat_percent numeric default null,
  p_occupied_since date default null,
  p_lease_paperwork public.occupancy_paperwork_status default 'pending',
  p_declared_deposit_held numeric default null,
  p_declared_balance numeric default null,
  p_declared_balance_as_of date default null,
  p_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org_id uuid;
  v_property_id uuid;
  v_units integer;
  v_tenant_org uuid;
  v_id uuid;
  v_unit uuid;
  v_first boolean := true;
begin
  if p_unit_ids is null or cardinality(p_unit_ids) = 0 then
    raise exception 'invalid_units: choose at least one unit' using errcode = '22023';
  end if;
  select count(distinct id), min(org_id::text)::uuid, min(property_id::text)::uuid
    into v_units, v_org_id, v_property_id
  from public.units where id = any(p_unit_ids);
  if v_units <> cardinality(array(select distinct unnest(p_unit_ids))) then
    raise exception 'not_found: one or more units were not found' using errcode = 'P0002';
  end if;
  if (select count(distinct property_id) from public.units where id = any(p_unit_ids)) <> 1 then
    raise exception 'occupancy_unit_mismatch: every unit of an occupancy must belong to the same property'
      using errcode = '22023';
  end if;

  if not public.has_org_role(v_org_id, 'agent') or not public.has_property_operations_write(v_property_id) then
    raise exception 'insufficient_permission: you cannot record occupancy for this property' using errcode = '42501';
  end if;
  if not public.org_commercially_active(v_org_id) then
    raise exception 'commercial_setup_required: finish billing setup first' using errcode = '42501';
  end if;

  select org_id into v_tenant_org from public.tenants where id = p_tenant_id;
  if v_tenant_org is null or v_tenant_org <> v_org_id
     or not public.has_tenant_property_access(p_tenant_id, 'read_only') then
    raise exception 'not_found: tenant not found in this organisation' using errcode = 'P0002';
  end if;
  if (p_declared_balance is null) <> (p_declared_balance_as_of is null) then
    raise exception 'invalid_balance: a declared balance needs an as-of date (and vice versa)' using errcode = '22023';
  end if;

  insert into public.unit_occupancies (
    org_id, property_id, tenant_id, status, lease_paperwork, agreed_rent, rent_vat_percent,
    occupied_since, declared_deposit_held, declared_balance, declared_balance_as_of, notes,
    source, verified_at, verified_by
  ) values (
    v_org_id, v_property_id, p_tenant_id, 'occupied', coalesce(p_lease_paperwork, 'pending'), p_agreed_rent,
    p_rent_vat_percent, p_occupied_since, p_declared_deposit_held, p_declared_balance,
    p_declared_balance_as_of, nullif(trim(p_notes), ''), 'manual', now(), auth.uid()
  ) returning id into v_id;

  -- 238: keep the order the user chose (DISTINCT alone reordered the units, so "primary" was arbitrary).
  foreach v_unit in array array(select t.u from unnest(p_unit_ids) with ordinality t(u, o) group by t.u order by min(t.o)) loop
    begin
      insert into public.unit_occupancy_units (occupancy_id, unit_id, org_id, is_primary)
      values (v_id, v_unit, v_org_id, v_first);
    exception when unique_violation then
      raise exception 'unit_already_occupied: a unit you chose already has a current occupancy' using errcode = '23505';
    end;
    v_first := false;
  end loop;

  update public.tenants set status = 'active' where id = p_tenant_id and status = 'pending';
  return v_id;
end;
$$;

