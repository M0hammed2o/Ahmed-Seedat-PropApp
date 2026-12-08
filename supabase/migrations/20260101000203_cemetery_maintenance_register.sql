-- Park-wide maintenance register (the cemetery client, owner review 2026-11-18).
--
-- Every plot of a cemetery appears in the maintenance register -- sold, reserved, occupied and unsold -- in exactly one
-- category, so the park can see what it maintains, who pays, and what nobody pays for yet:
--   customer_billable      an active, confirmed maintenance plan bills a confirmed payer (migration 202 rules);
--   awaiting_confirmation  a plan exists but the payer is not confirmed, or the rights holder changed;
--   suspended              a plan exists but is suspended;
--   exempt                 an approved exemption (reason required) -- never billed;
--   internal               the park maintains the plot at its own cost: every unsold plot (available, reserved,
--                          withdrawn) by default, plus any plot designated internal (e.g. a park-owned grave);
--   unassigned             sold, with no plan and no designation -- needs enrolment or a decision.
-- The safety rule from 202 is unchanged: a customer invoice still needs a confirmed responsible payer on a sold plot.
-- An unsold or reserved plot is never billed to a customer; an exempt or internal designation also blocks billing
-- (trigger + billing run), so a designation and a live charge can never coexist.
--
-- Reporting values every category at the cemetery's configured standard monthly amount (no amount is hard-coded).
-- No existing row is modified. Rollback: supabase/rollback/20260101000203_down.sql.

create table public.cemetery_maintenance_settings (
  cemetery_id uuid primary key,
  id uuid not null default gen_random_uuid() unique,
  org_id uuid not null references public.organizations(id) on delete restrict,
  standard_monthly_amount numeric(12, 2) check (standard_monthly_amount is null or standard_monthly_amount > 0),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict
);

create table public.cemetery_plot_designations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  site_id uuid not null,
  kind text not null check (kind in ('internal', 'exempt')),
  reason text not null check (length(btrim(reason)) between 1 and 500),
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz not null default now(),
  ended_at timestamptz,
  ended_by uuid references auth.users(id) on delete set null,
  end_reason text check (end_reason is null or length(end_reason) <= 500),
  unique (id, org_id),
  foreign key (site_id, org_id) references public.cemetery_sites(id, org_id) on delete restrict,
  check (ended_at is not null or (ended_by is null and end_reason is null))
);

create unique index cemetery_plot_designations_one_open on public.cemetery_plot_designations (site_id) where ended_at is null;

create trigger cemetery_maintenance_settings_audit_trigger after insert or update on public.cemetery_maintenance_settings
  for each row execute function public.cemetery_audit_trigger('id', 'cemetery_id', 'standard_monthly_amount');
create trigger cemetery_plot_designations_audit_trigger after insert or update on public.cemetery_plot_designations
  for each row execute function public.cemetery_audit_trigger('id', 'site_id', 'kind', 'approved_at', 'ended_at');

alter table public.cemetery_maintenance_settings enable row level security;
alter table public.cemetery_plot_designations enable row level security;
create policy cemetery_maintenance_settings_select on public.cemetery_maintenance_settings
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
create policy cemetery_plot_designations_select on public.cemetery_plot_designations
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
-- Writes only through the functions below (manager+).
revoke all on public.cemetery_maintenance_settings, public.cemetery_plot_designations from authenticated, anon;
grant select on public.cemetery_maintenance_settings, public.cemetery_plot_designations to authenticated;
grant all on public.cemetery_maintenance_settings, public.cemetery_plot_designations to service_role;

-- A live charge and a designation cannot coexist (both directions).
create or replace function public.cemetery_plan_blocked_by_designation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.site_id is not null and new.status in ('pending', 'active')
     and exists (select 1 from public.cemetery_plot_designations d where d.site_id = new.site_id and d.ended_at is null) then
    raise exception 'cemetery_plot_designated: this plot is designated internal or exempt; end the designation first'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger cemetery_plan_blocked_by_designation before insert or update on public.cemetery_maintenance_plans
  for each row execute function public.cemetery_plan_blocked_by_designation();

create or replace function public.cemetery_set_maintenance_standard(p_cemetery_id uuid, p_amount numeric)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  if v_org is null then
    raise exception 'cemetery_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if p_amount is not null and (p_amount <= 0 or p_amount > 100000) then
    raise exception 'cemetery_invalid_amount' using errcode = '22023';
  end if;
  insert into public.cemetery_maintenance_settings (cemetery_id, org_id, standard_monthly_amount, updated_by)
  values (p_cemetery_id, v_org, p_amount, auth.uid())
  on conflict (cemetery_id) do update
    set standard_monthly_amount = excluded.standard_monthly_amount, updated_by = auth.uid(), updated_at = now();
end;
$$;

-- Designate a plot internal or exempt (manager+, reason required), or end its designation (p_kind null).
create or replace function public.cemetery_set_plot_designation(p_site_id uuid, p_kind text, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_site public.cemetery_sites%rowtype;
begin
  if p_reason is null or length(btrim(p_reason)) = 0 then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  select * into v_site from public.cemetery_sites where id = p_site_id for update;
  if not found then
    raise exception 'cemetery_site_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_site.org_id, 'manager');
  if p_kind is null then
    update public.cemetery_plot_designations
       set ended_at = now(), ended_by = auth.uid(), end_reason = left(btrim(p_reason), 500)
     where site_id = p_site_id and ended_at is null;
    if not found then
      raise exception 'cemetery_no_designation: this plot has no designation to end' using errcode = 'P0001';
    end if;
    return;
  end if;
  if p_kind not in ('internal', 'exempt') then
    raise exception 'cemetery_invalid_designation' using errcode = '22023';
  end if;
  if exists (select 1 from public.cemetery_maintenance_plans m
              where m.site_id = p_site_id and m.status in ('pending', 'active')) then
    raise exception 'cemetery_plot_has_charge: suspend or end this plot''s maintenance charge first' using errcode = 'P0001';
  end if;
  update public.cemetery_plot_designations
     set ended_at = now(), ended_by = auth.uid(), end_reason = 'Replaced by a new designation'
   where site_id = p_site_id and ended_at is null;
  insert into public.cemetery_plot_designations (org_id, site_id, kind, reason, approved_by)
  values (v_site.org_id, p_site_id, p_kind, left(btrim(p_reason), 500), auth.uid());
end;
$$;

-- 202's enrolment, now skipping plots designated internal or exempt (reported as skipped_designated).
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
  v_designated integer;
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

  select count(*) into v_designated from public.cemetery_sites st
   where st.cemetery_id = p_cemetery_id
     and exists (select 1 from public.cemetery_sales s where s.site_id = st.id and s.status = 'active')
     and not exists (select 1 from public.cemetery_maintenance_plans m where m.site_id = st.id and m.status <> 'ended')
     and exists (select 1 from public.cemetery_plot_designations d where d.site_id = st.id and d.ended_at is null);

  v_archived := 0;
  for r in
    select st.id as site_id, s.holder_purchaser_id, p.archived_at
      from public.cemetery_sites st
      join public.cemetery_sales s on s.site_id = st.id and s.status = 'active'
      join public.cemetery_purchasers p on p.id = s.holder_purchaser_id
     where st.cemetery_id = p_cemetery_id
       and not exists (select 1 from public.cemetery_maintenance_plans m where m.site_id = st.id and m.status <> 'ended')
       and not exists (select 1 from public.cemetery_plot_designations d where d.site_id = st.id and d.ended_at is null)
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
    'skipped_designated', v_designated,
    'monthly_value_when_confirmed', round(v_enrolled * p_amount, 2)
  );
end;
$$;

-- The register: every plot in exactly one category (RLS applies: accountant+).
create or replace function public.cemetery_maintenance_register(p_cemetery_id uuid)
returns table (site_id uuid, reference text, section_code text, sale_status text, burial_status text,
               holder_id uuid, holder_name text, plan_id uuid, plan_status text, plan_amount numeric,
               payer_id uuid, payer_name text, responsible_basis text, designation text, designation_reason text,
               category text)
language sql
stable
security invoker
set search_path = public
as $$
  select st.id, st.reference, sec.code, st.sale_status::text, st.burial_status::text,
         s.holder_purchaser_id, h.full_name, m.id, m.status, m.amount, m.purchaser_id, pp.full_name,
         m.responsible_basis, d.kind, d.reason,
         case
           when d.kind = 'exempt' then 'exempt'
           when d.kind = 'internal' then 'internal'
           when s.id is null then 'internal'
           when m.id is null then 'unassigned'
           when m.status = 'suspended' then 'suspended'
           when m.status = 'pending' then 'awaiting_confirmation'
           when m.responsible_basis = 'rights_holder' and m.purchaser_id <> s.holder_purchaser_id then 'awaiting_confirmation'
           else 'customer_billable'
         end
    from public.cemetery_sites st
    join public.cemetery_sections sec on sec.id = st.section_id
    left join public.cemetery_sales s on s.site_id = st.id and s.status = 'active'
    left join public.cemetery_purchasers h on h.id = s.holder_purchaser_id
    left join public.cemetery_maintenance_plans m on m.site_id = st.id and m.status <> 'ended'
    left join public.cemetery_purchasers pp on pp.id = m.purchaser_id
    left join public.cemetery_plot_designations d on d.site_id = st.id and d.ended_at is null
   where st.cemetery_id = p_cemetery_id
   order by sec.code, st.site_number;
$$;

-- Summary per category: plot count, billed monthly value (plan amounts) and value at the standard amount.
create or replace function public.cemetery_maintenance_summary(p_cemetery_id uuid)
returns table (category text, plots integer, reserved integer, occupied integer, billed_monthly numeric,
               value_at_standard numeric)
language sql
stable
security invoker
set search_path = public
as $$
  select r.category, count(*)::int,
         count(*) filter (where r.sale_status = 'reserved')::int,
         count(*) filter (where r.burial_status = 'occupied')::int,
         coalesce(sum(r.plan_amount) filter (where r.category = 'customer_billable'), 0),
         count(*) * (select ms.standard_monthly_amount from public.cemetery_maintenance_settings ms
                      where ms.cemetery_id = p_cemetery_id)
    from public.cemetery_maintenance_register(p_cemetery_id) r
   group by r.category
   order by r.category;
$$;

revoke all on function public.cemetery_plan_blocked_by_designation() from public, anon, authenticated;
revoke all on function public.cemetery_set_maintenance_standard(uuid, numeric) from public, anon;
revoke all on function public.cemetery_set_plot_designation(uuid, text, text) from public, anon;
revoke all on function public.cemetery_maintenance_register(uuid) from public, anon;
revoke all on function public.cemetery_maintenance_summary(uuid) from public, anon;
grant execute on function public.cemetery_set_maintenance_standard(uuid, numeric) to authenticated, service_role;
grant execute on function public.cemetery_set_plot_designation(uuid, text, text) to authenticated, service_role;
grant execute on function public.cemetery_maintenance_register(uuid) to authenticated, service_role;
grant execute on function public.cemetery_maintenance_summary(uuid) to authenticated, service_role;
