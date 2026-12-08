-- ROLLBACK of migration 203 (park-wide maintenance register). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with the pre-203 app code. Refuses while designations exist (approved
-- exemptions would be lost); end or export them first. Plans and invoices are untouched.
do $$
begin
  if exists (select 1 from public.cemetery_plot_designations) then
    raise exception 'Rollback refused: plot designations exist.';
  end if;
end $$;
drop function if exists public.cemetery_maintenance_summary(uuid);
drop function if exists public.cemetery_maintenance_register(uuid);
drop function if exists public.cemetery_set_plot_designation(uuid, text, text);
drop function if exists public.cemetery_set_maintenance_standard(uuid, numeric);
drop trigger if exists cemetery_plan_blocked_by_designation on public.cemetery_maintenance_plans;
drop function if exists public.cemetery_plan_blocked_by_designation();
drop table if exists public.cemetery_plot_designations;
drop table if exists public.cemetery_maintenance_settings;

-- Restore 202's enrolment (203's version reads the dropped designations table). Verbatim from 20260101000202_cemetery_plot_maintenance_and_collections.sql:
create or replace function public.cemetery_enrol_maintenance(
  p_cemetery_id uuid,
  p_amount numeric,
  p_start_date date,
  p_description text default 'Grave maintenance',
  p_dry_run boolean default true,
  p_tax_treatment public.cemetery_tax_treatment default 'standard'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_sites integer;
  v_not_sold integer;
  v_open integer;
  v_archived integer;
  v_enrolled integer := 0;
  r record;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  if v_org is null then
    raise exception 'cemetery_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if p_amount is null or p_amount <= 0 or p_amount > 100000 then
    raise exception 'cemetery_invalid_amount' using errcode = '22023';
  end if;
  if p_start_date is null or length(btrim(coalesce(p_description, ''))) = 0 then
    raise exception 'cemetery_invalid_enrolment: a start date and description are required' using errcode = '22023';
  end if;

  select count(*) into v_sites from public.cemetery_sites where cemetery_id = p_cemetery_id;
  select count(*) into v_not_sold from public.cemetery_sites st
   where st.cemetery_id = p_cemetery_id
     and not exists (select 1 from public.cemetery_sales s where s.site_id = st.id and s.status = 'active');
  select count(*) into v_open from public.cemetery_sites st
   where st.cemetery_id = p_cemetery_id
     and exists (select 1 from public.cemetery_maintenance_plans m where m.site_id = st.id and m.status <> 'ended');

  v_archived := 0;
  for r in
    select st.id as site_id, s.holder_purchaser_id, p.archived_at
      from public.cemetery_sites st
      join public.cemetery_sales s on s.site_id = st.id and s.status = 'active'
      join public.cemetery_purchasers p on p.id = s.holder_purchaser_id
     where st.cemetery_id = p_cemetery_id
       and not exists (select 1 from public.cemetery_maintenance_plans m where m.site_id = st.id and m.status <> 'ended')
     order by st.reference
  loop
    if r.archived_at is not null then
      v_archived := v_archived + 1;
      continue;
    end if;
    if not p_dry_run then
      insert into public.cemetery_maintenance_plans (org_id, purchaser_id, site_id, description, amount, tax_treatment,
                                                     frequency, start_date, status, responsible_basis, created_by)
      values (v_org, r.holder_purchaser_id, r.site_id, btrim(p_description), p_amount, p_tax_treatment, 'monthly',
              date_trunc('month', p_start_date)::date, 'pending', 'rights_holder', auth.uid());
    end if;
    v_enrolled := v_enrolled + 1;
  end loop;

  return jsonb_build_object(
    'dry_run', p_dry_run,
    'sites', v_sites,
    'to_enrol', v_enrolled,
    'skipped_not_sold', v_not_sold,
    'skipped_already_enrolled', v_open,
    'skipped_holder_archived', v_archived,
    'monthly_value_when_confirmed', round(v_enrolled * p_amount, 2)
  );
end;
$$;
