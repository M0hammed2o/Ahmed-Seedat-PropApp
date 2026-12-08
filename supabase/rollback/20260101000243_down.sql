-- Rollback for 20260101000243_agreement_resume_same_month.sql: restores the 242 body (same-month double charge).
begin;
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

  -- 241 (F4): an unsigned agreement continues from the month after its last schedule, or from its
  -- (resume) anchor if that is later -- a paused period is never back-filled.
  if v_lease.agreement_basis = 'unsigned_agreement' then
    -- 242: due dates are anchor + n months (month-end anchors stay at month end); n starts after the last
    -- existing schedule, or at 0 when the anchor (a resume date) is later than every schedule.
    select max(due_date) into v_due_date from public.rent_schedules where lease_id = p_lease_id;
    if v_due_date is null or v_due_date < v_anchor_date then
      v_period_count := 0;
    else
      v_period_count := (extract(year from age(date_trunc('month', v_due_date), date_trunc('month', v_anchor_date))) * 12
                        + extract(month from age(date_trunc('month', v_due_date), date_trunc('month', v_anchor_date))))::int + 1;
    end if;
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
  end if;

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
delete from supabase_migrations.schema_migrations where version = '20260101000243';
commit;
