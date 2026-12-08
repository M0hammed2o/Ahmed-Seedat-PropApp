-- Plot-level maintenance administration and collections follow-up (the cemetery client brief, 2026-11-18).
--
-- The client bills R150 a month per plot across about 1,200 plots. Migration 193 bills maintenance PLANS that belong
-- to a purchaser, with no link to the plot and nothing stopping two plans on one plot. This migration adds:
--
--   1. Plot-linked plans. A plan may name the grave site it maintains; at most one non-ended plan per site (the
--      database refuses a second -- no double billing). A site-linked plan needs an ACTIVE sale/grant on that site:
--      an unsold plot can never be billed, and no plan can name a payer the cemetery has no record of.
--   2. Responsible-account confirmation. Who pays is a fact staff must confirm, not something the system assumes:
--        * `rights_holder`   -- the CURRENT rights holder of the plot (follows approved transfers);
--        * `nominated_payer` -- another customer on record who has agreed to pay (e.g. a family member).
--      A site-linked plan starts `pending` and is never billed until a manager confirms the responsible account
--      (with a note). The billing run also skips a rights-holder plan whose plot has since been transferred or whose
--      sale was cancelled, so a debt is never raised against the wrong person; those show up in reconciliation.
--   3. Bulk enrolment with a dry run: one call proposes a pending plan for every sold plot of a cemetery that has
--      none, and reports what it skipped and why. Nothing is billed until confirmation.
--   4. Reconciliation per plot (not enrolled / pending / holder changed / suspended / ok).
--   5. Arrears ageing per customer (0-30 / 31-60 / 61-90 / 90+ days) with a priority for telephone follow-up, and an
--      append-only contact log (outcome, promise to pay) that feeds that priority (a broken promise moves up; a
--      promise not yet due moves down).
--
-- Separate from property rent accounting: only cemetery_* tables are touched. Legacy purchaser-only plans (no site)
-- behave exactly as before. No existing row is modified.
-- Rollback: supabase/rollback/20260101000202_down.sql.

-- ---------------------------------------------------------------------------------------------------------------
-- 1-2. Plot-linked plans and responsible-account confirmation
-- ---------------------------------------------------------------------------------------------------------------
alter table public.cemetery_maintenance_plans
  add column site_id uuid,
  add column responsible_basis text check (responsible_basis is null or responsible_basis in ('rights_holder', 'nominated_payer')),
  add column responsible_confirmed_at timestamptz,
  add column responsible_confirmed_by uuid references auth.users(id) on delete set null,
  add column responsible_note text check (responsible_note is null or length(responsible_note) <= 500),
  add constraint cemetery_maintenance_plans_site_fk foreign key (site_id, org_id)
    references public.cemetery_sites(id, org_id) on delete restrict,
  add constraint cemetery_maintenance_plans_site_basis check ((site_id is null) = (responsible_basis is null));

alter table public.cemetery_maintenance_plans drop constraint cemetery_maintenance_plans_status_check;
alter table public.cemetery_maintenance_plans add constraint cemetery_maintenance_plans_status_check
  check (status in ('pending', 'active', 'suspended', 'ended'));

-- One open plan per plot: the double-billing guard.
create unique index cemetery_maintenance_plans_one_per_site
  on public.cemetery_maintenance_plans (site_id) where site_id is not null and status <> 'ended';

comment on column public.cemetery_maintenance_plans.responsible_basis is
  'Why this customer pays for the plot: rights_holder (current holder) or nominated_payer (agreed payer). Migration 202.';

-- Invariants for site-linked plans, enforced for every writer (functions, API, service role, seeders).
create or replace function public.cemetery_maintenance_plan_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_sale public.cemetery_sales%rowtype;
begin
  if new.site_id is null then
    return new;
  end if;
  select * into v_sale from public.cemetery_sales
   where site_id = new.site_id and org_id = new.org_id and status = 'active';
  if new.status in ('pending', 'active') then
    if v_sale.id is null then
      raise exception 'cemetery_plot_not_sold: an unsold plot cannot carry a maintenance charge' using errcode = 'P0001';
    end if;
    new.sale_id := v_sale.id;
    if new.responsible_basis = 'rights_holder' and new.purchaser_id <> v_sale.holder_purchaser_id then
      raise exception 'cemetery_not_rights_holder: the payer is not the current rights holder of this plot' using errcode = 'P0001';
    end if;
    if exists (select 1 from public.cemetery_purchasers where id = new.purchaser_id and archived_at is not null) then
      raise exception 'cemetery_payer_archived: the payer record is archived' using errcode = 'P0001';
    end if;
  end if;
  if new.status = 'active' and new.responsible_confirmed_at is null then
    raise exception 'cemetery_responsible_unconfirmed: confirm who pays for this plot before billing it' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger cemetery_maintenance_plan_guard before insert or update on public.cemetery_maintenance_plans
  for each row execute function public.cemetery_maintenance_plan_guard();

-- Re-audit with the new columns (no personal information).
drop trigger if exists cemetery_maintenance_plans_audit_trigger on public.cemetery_maintenance_plans;
create trigger cemetery_maintenance_plans_audit_trigger after insert or update on public.cemetery_maintenance_plans
  for each row execute function public.cemetery_audit_trigger('id', 'purchaser_id', 'site_id', 'sale_id', 'amount',
                                                                'frequency', 'status', 'responsible_basis',
                                                                'responsible_confirmed_at');

-- 193's billing run, plus one rule: a rights-holder plan is skipped (never billed) when its plot no longer has an
-- active sale held by the plan's payer. Everything else is unchanged.
create or replace function public.cemetery_run_maintenance_billing(p_org_id uuid, p_period date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period date := date_trunc('month', p_period)::date;
  v_plan public.cemetery_maintenance_plans%rowtype;
  v_created integer := 0;
  v_months integer;
  v_line jsonb;
  v_terms integer;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if v_period > date_trunc('month', public.cemetery_today())::date then
    raise exception 'cemetery_future_period: a future month cannot be billed yet' using errcode = '22023';
  end if;
  select coalesce(default_payment_terms_days, 30) into v_terms from public.cemetery_pricing_settings where org_id = p_org_id;
  for v_plan in
    select * from public.cemetery_maintenance_plans
     where org_id = p_org_id and status = 'active' and start_date <= v_period
       and (end_date is null or end_date >= v_period)
  loop
    v_months := (extract(year from v_period) - extract(year from v_plan.start_date))::int * 12
                + (extract(month from v_period) - extract(month from v_plan.start_date))::int;
    continue when (v_plan.frequency = 'quarterly' and v_months % 3 <> 0)
               or (v_plan.frequency = 'annually' and v_months % 12 <> 0);
    continue when v_plan.site_id is not null and v_plan.responsible_basis = 'rights_holder' and not exists (
      select 1 from public.cemetery_sales s
       where s.site_id = v_plan.site_id and s.status = 'active' and s.holder_purchaser_id = v_plan.purchaser_id);
    continue when v_plan.site_id is not null and not exists (
      select 1 from public.cemetery_sales s where s.site_id = v_plan.site_id and s.status = 'active');
    continue when exists (select 1 from public.cemetery_invoices where maintenance_plan_id = v_plan.id and billing_period = v_period);
    v_line := jsonb_build_object('description', v_plan.description || ' — ' || to_char(v_period, 'FMMonth YYYY'),
                                 'quantity', 1, 'unit_amount', v_plan.amount, 'tax_treatment', v_plan.tax_treatment,
                                 'category', 'maintenance')
              || public.cemetery_price_manual_line(p_org_id, v_plan.amount, v_plan.tax_treatment::text);
    perform public.cemetery_insert_invoice(p_org_id, 'invoice', v_plan.purchaser_id, null, v_plan.sale_id, null, v_plan.id,
                                           v_period, 'maintenance', null, greatest(v_period, v_plan.start_date),
                                           greatest(v_period, v_plan.start_date) + coalesce(v_terms, 30), null, null, null,
                                           jsonb_build_array(v_line));
    v_created := v_created + 1;
  end loop;
  insert into public.cemetery_billing_runs (org_id, kind, period, invoices_created, started_by)
  values (p_org_id, 'maintenance', v_period, v_created, auth.uid());
  return v_created;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Bulk enrolment (dry run by default) and confirmation
-- ---------------------------------------------------------------------------------------------------------------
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

-- Confirm who pays for pending plans (manager+, note required). A plan whose plot was transferred or cancelled since
-- enrolment is skipped, not confirmed. Returns {confirmed, skipped}.
create or replace function public.cemetery_confirm_maintenance_plans(p_plan_ids uuid[], p_note text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.cemetery_maintenance_plans%rowtype;
  v_confirmed integer := 0;
  v_skipped integer := 0;
begin
  if p_note is null or length(btrim(p_note)) = 0 then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  if p_plan_ids is null or cardinality(p_plan_ids) = 0 or cardinality(p_plan_ids) > 2000 then
    raise exception 'cemetery_invalid_selection' using errcode = '22023';
  end if;
  for v_plan in select * from public.cemetery_maintenance_plans where id = any (p_plan_ids) order by id for update
  loop
    perform public.cemetery_require_role(v_plan.org_id, 'manager');
    if v_plan.status <> 'pending' or v_plan.site_id is null or not exists (
         select 1 from public.cemetery_sales s
          where s.site_id = v_plan.site_id and s.status = 'active'
            and (v_plan.responsible_basis <> 'rights_holder' or s.holder_purchaser_id = v_plan.purchaser_id)) then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    update public.cemetery_maintenance_plans
       set status = 'active', responsible_confirmed_at = now(), responsible_confirmed_by = auth.uid(),
           responsible_note = left(btrim(p_note), 500)
     where id = v_plan.id;
    v_confirmed := v_confirmed + 1;
  end loop;
  return jsonb_build_object('confirmed', v_confirmed, 'skipped', v_skipped);
end;
$$;

-- Name a different payer for a plot (manager+, note required): another customer on record who has agreed to pay.
-- Takes effect for future periods; past invoices keep their payer.
create or replace function public.cemetery_set_maintenance_payer(p_plan_id uuid, p_purchaser_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.cemetery_maintenance_plans%rowtype;
begin
  if p_note is null or length(btrim(p_note)) = 0 then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  select * into v_plan from public.cemetery_maintenance_plans where id = p_plan_id for update;
  if not found or v_plan.site_id is null then
    raise exception 'cemetery_plan_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_plan.org_id, 'manager');
  if v_plan.status = 'ended' then
    raise exception 'cemetery_invalid_plan_status: an ended plan cannot change' using errcode = '22023';
  end if;
  if not exists (select 1 from public.cemetery_purchasers where id = p_purchaser_id and org_id = v_plan.org_id) then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  update public.cemetery_maintenance_plans
     set purchaser_id = p_purchaser_id,
         responsible_basis = case when exists (select 1 from public.cemetery_sales s where s.site_id = v_plan.site_id
                                                  and s.status = 'active' and s.holder_purchaser_id = p_purchaser_id)
                                  then 'rights_holder' else 'nominated_payer' end,
         status = case when status = 'suspended' then status else 'active' end,
         responsible_confirmed_at = now(), responsible_confirmed_by = auth.uid(), responsible_note = left(btrim(p_note), 500)
   where id = v_plan.id;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Reconciliation per plot (RLS applies: accountant+)
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.cemetery_maintenance_reconciliation(p_cemetery_id uuid)
returns table (site_id uuid, reference text, sold boolean, occupied boolean, holder_id uuid, holder_name text,
               plan_id uuid, plan_status text, payer_id uuid, payer_name text, responsible_basis text, issue text)
language sql
stable
security invoker
set search_path = public
as $$
  select st.id, st.reference, (s.id is not null), (st.burial_status = 'occupied'), s.holder_purchaser_id, h.full_name,
         m.id, m.status, m.purchaser_id, pp.full_name, m.responsible_basis,
         case
           when s.id is null and m.id is not null then 'plan_on_unsold_plot'
           when s.id is null then 'unsold'
           when m.id is null then 'not_enrolled'
           when m.responsible_basis = 'rights_holder' and m.purchaser_id <> s.holder_purchaser_id then 'holder_changed'
           when m.status = 'pending' then 'pending_confirmation'
           when m.status = 'suspended' then 'suspended'
           else 'ok'
         end
    from public.cemetery_sites st
    left join public.cemetery_sales s on s.site_id = st.id and s.status = 'active'
    left join public.cemetery_purchasers h on h.id = s.holder_purchaser_id
    left join public.cemetery_maintenance_plans m on m.site_id = st.id and m.status <> 'ended'
    left join public.cemetery_purchasers pp on pp.id = m.purchaser_id
   where st.cemetery_id = p_cemetery_id
   order by st.reference;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Collections: contact log and arrears ageing
-- ---------------------------------------------------------------------------------------------------------------
create table public.cemetery_collection_contacts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  purchaser_id uuid not null,
  contacted_at timestamptz not null default now(),
  channel text not null check (channel in ('phone', 'sms', 'whatsapp', 'email', 'in_person', 'letter')),
  outcome text not null check (outcome in ('reached', 'no_answer', 'wrong_number', 'promise_to_pay', 'dispute',
                                           'arrangement_requested', 'paid_already', 'do_not_call')),
  promise_date date,
  promise_amount numeric(12, 2) check (promise_amount is null or promise_amount > 0),
  notes text check (notes is null or length(notes) <= 1000),
  recorded_by uuid references auth.users(id) on delete set null,
  unique (id, org_id),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  check ((outcome = 'promise_to_pay') = (promise_date is not null)),
  check (promise_amount is null or outcome = 'promise_to_pay')
);

create index cemetery_collection_contacts_purchaser_idx on public.cemetery_collection_contacts (purchaser_id, contacted_at desc);

-- Who recorded it is the signed-in user, never a client-supplied value; the log is append-only.
create or replace function public.cemetery_collection_contacts_stamp()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP <> 'INSERT' then
    raise exception 'cemetery_history_immutable: the contact log cannot be edited or deleted' using errcode = 'P0001';
  end if;
  new.recorded_by := auth.uid();
  new.contacted_at := least(coalesce(new.contacted_at, now()), now());
  return new;
end;
$$;

create trigger cemetery_collection_contacts_stamp before insert or update or delete on public.cemetery_collection_contacts
  for each row execute function public.cemetery_collection_contacts_stamp();
create trigger cemetery_collection_contacts_audit_trigger after insert on public.cemetery_collection_contacts
  for each row execute function public.cemetery_audit_trigger('id', 'purchaser_id', 'channel', 'outcome', 'promise_date');

alter table public.cemetery_collection_contacts enable row level security;
create policy cemetery_collection_contacts_select_accountant_plus on public.cemetery_collection_contacts
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
create policy cemetery_collection_contacts_insert_accountant_plus on public.cemetery_collection_contacts
  for insert to authenticated with check (org_id in (select public.cemetery_org_ids('accountant')));
revoke all on public.cemetery_collection_contacts from authenticated, anon;
grant select, insert on public.cemetery_collection_contacts to authenticated;
grant all on public.cemetery_collection_contacts to service_role;

-- Arrears per customer as of a date (RLS applies: accountant+). Priority for telephone follow-up:
--   overdue amount weighted by age; x1.5 for a broken promise (promise date passed with no payment since the call);
--   0 while a promise is not yet due, while an instalment arrangement covers the debt, or after 'do_not_call'.
create or replace function public.cemetery_arrears(p_as_of date default null)
returns table (purchaser_id uuid, full_name text, phone_e164 text, overdue_total numeric, outstanding_total numeric,
               maintenance_overdue numeric, overdue_invoices integer, oldest_due date, days_overdue integer,
               bucket_0_30 numeric, bucket_31_60 numeric, bucket_61_90 numeric, bucket_90_plus numeric,
               has_arrangement boolean, last_contact_at timestamptz, last_outcome text, promise_date date,
               promise_status text, priority numeric)
language sql
stable
security invoker
set search_path = public
as $$
  with today as (select coalesce(p_as_of, public.cemetery_today()) as d),
  inv as (
    select b.purchaser_id, b.invoice_id, b.outstanding, b.due_date, i.source,
           (select d from today) - b.due_date as age,
           exists (select 1 from public.cemetery_payment_plans pl where pl.invoice_id = b.invoice_id and pl.status = 'active') as arranged
      from public.cemetery_invoice_balances b
      join public.cemetery_invoices i on i.id = b.invoice_id
     where b.outstanding > 0
  ),
  agg as (
    select purchaser_id,
           sum(outstanding) filter (where age > 0) as overdue_total,
           sum(outstanding) as outstanding_total,
           coalesce(sum(outstanding) filter (where age > 0 and source = 'maintenance'), 0) as maintenance_overdue,
           count(*) filter (where age > 0)::int as overdue_invoices,
           min(due_date) filter (where age > 0) as oldest_due,
           coalesce(sum(outstanding) filter (where age between 1 and 30), 0) as b1,
           coalesce(sum(outstanding) filter (where age between 31 and 60), 0) as b2,
           coalesce(sum(outstanding) filter (where age between 61 and 90), 0) as b3,
           coalesce(sum(outstanding) filter (where age > 90), 0) as b4,
           bool_and(arranged) filter (where age > 0) as all_arranged
      from inv group by purchaser_id
  ),
  last_contact as (
    select distinct on (c.purchaser_id) c.purchaser_id, c.contacted_at, c.outcome, c.promise_date
      from public.cemetery_collection_contacts c
     order by c.purchaser_id, c.contacted_at desc
  ),
  dnc as (select distinct c.purchaser_id from public.cemetery_collection_contacts c where c.outcome = 'do_not_call')
  select a.purchaser_id, p.full_name, p.phone_e164, a.overdue_total, a.outstanding_total, a.maintenance_overdue,
         a.overdue_invoices, a.oldest_due, ((select d from today) - a.oldest_due)::int, a.b1, a.b2, a.b3, a.b4,
         coalesce(a.all_arranged, false), lc.contacted_at, lc.outcome, lc.promise_date,
         case
           when lc.promise_date is null then null
           when lc.promise_date >= (select d from today) then 'pending'
           when exists (select 1 from public.cemetery_ledger_payments lp
                         where lp.purchaser_id = a.purchaser_id and lp.received_on >= (lc.contacted_at at time zone 'Africa/Johannesburg')::date) then 'kept'
           else 'broken'
         end,
         round(case
           when a.purchaser_id in (select purchaser_id from dnc) then 0
           when coalesce(a.all_arranged, false) then 0
           when lc.promise_date >= (select d from today) then 0
           else a.overdue_total * (1 + ((select d from today) - a.oldest_due) / 30.0)
                * case when lc.promise_date < (select d from today) and not exists (
                         select 1 from public.cemetery_ledger_payments lp
                          where lp.purchaser_id = a.purchaser_id
                            and lp.received_on >= (lc.contacted_at at time zone 'Africa/Johannesburg')::date)
                       then 1.5 else 1 end
         end, 2)
    from agg a
    join public.cemetery_purchasers p on p.id = a.purchaser_id
    left join last_contact lc on lc.purchaser_id = a.purchaser_id
   where a.overdue_total > 0
   order by 19 desc, a.overdue_total desc;
$$;

revoke all on function public.cemetery_maintenance_plan_guard() from public, anon, authenticated;
revoke all on function public.cemetery_collection_contacts_stamp() from public, anon, authenticated;
revoke all on function public.cemetery_enrol_maintenance(uuid, numeric, date, text, boolean, public.cemetery_tax_treatment) from public, anon;
revoke all on function public.cemetery_confirm_maintenance_plans(uuid[], text) from public, anon;
revoke all on function public.cemetery_set_maintenance_payer(uuid, uuid, text) from public, anon;
revoke all on function public.cemetery_maintenance_reconciliation(uuid) from public, anon;
revoke all on function public.cemetery_arrears(date) from public, anon;
grant execute on function public.cemetery_enrol_maintenance(uuid, numeric, date, text, boolean, public.cemetery_tax_treatment) to authenticated, service_role;
grant execute on function public.cemetery_confirm_maintenance_plans(uuid[], text) to authenticated, service_role;
grant execute on function public.cemetery_set_maintenance_payer(uuid, uuid, text) to authenticated, service_role;
grant execute on function public.cemetery_maintenance_reconciliation(uuid) to authenticated, service_role;
grant execute on function public.cemetery_arrears(date) to authenticated, service_role;
