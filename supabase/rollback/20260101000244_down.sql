-- Rollback for 20260101000244_offline_commercial_arrangements.sql: restores the 076 lifecycle sweep, the 104
-- plan-change quote function and the 234 import staging function, and removes the checkout guard, the arrangement
-- table and its approval function.
--
-- WARNING: organisations already approved keep their completed commercial setup, status and subscription row (the
-- rollback does not guess at a previous state), and after the rollback NOTHING EXPIRES THEM: an offline-billing
-- organisation stays 'active' with no gateway token and no next payment date, and its principal can request plan
-- changes again. Before rolling back, list them and decide each one (suspend through Platform Admin, or move them to
-- card billing):
--   select org_id, kind, plan_id, ends_on from public.organization_commercial_arrangements where superseded_at is null;
begin;

create or replace function public.expire_trials_and_suspend_overdue()
returns table(org_id uuid, previous_status public.organization_status, new_status public.organization_status, reason text)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  update public.organizations o
  set status = 'suspended'
  where o.status = 'trial' and o.trial_ends_at is not null and o.trial_ends_at < now()
  returning o.id, 'trial'::public.organization_status, o.status, 'trial_expired'::text;

  return query
  update public.organizations o
  set status = 'suspended'
  where o.status = 'overdue' and o.overdue_since is not null and o.overdue_since < now() - interval '7 days'
  returning o.id, 'overdue'::public.organization_status, o.status, 'overdue_grace_period_expired'::text;
end;
$$;

revoke all on function public.expire_trials_and_suspend_overdue() from public, anon, authenticated;
grant execute on function public.expire_trials_and_suspend_overdue() to service_role;

create or replace function public.create_plan_change_quote(p_org_id uuid, p_target_plan_id uuid)
returns public.billing_change_quotes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_computed public.plan_change_quote_result;
  v_quote public.billing_change_quotes%rowtype;
begin
  v_computed := public.compute_plan_change_quote(p_org_id, p_target_plan_id);

  insert into public.billing_change_quotes (
    org_id, requested_by, target_plan_id, change_type, current_plan_id,
    current_effective_price, target_effective_price, current_period_start, current_period_end,
    proration_fraction, amount_due_now, next_renewal_amount, currency, effective_at, expires_at
  )
  values (
    p_org_id, auth.uid(), p_target_plan_id, v_computed.change_type, v_computed.current_plan_id,
    v_computed.current_effective_price, v_computed.target_effective_price,
    v_computed.current_period_start, v_computed.current_period_end,
    v_computed.proration_fraction, v_computed.amount_due_now, v_computed.next_renewal_amount,
    v_computed.currency, v_computed.effective_at,
    -- 15-minute quote lifetime -- long enough for a customer to review and confirm, short enough
    -- that a stale quote is never confirmed against materially different underlying state
    -- (confirm_plan_change() recomputes fresh regardless, but a short expiry keeps the UI honest
    -- about "this price may no longer be current" rather than showing an indefinitely-stale number).
    now() + interval '15 minutes'
  )
  returning * into v_quote;

  return v_quote;
end;
$$;

revoke all on function public.create_plan_change_quote(uuid, uuid) from public;
grant execute on function public.create_plan_change_quote(uuid, uuid) to authenticated;

drop trigger if exists subscription_payments_offline_arrangement_guard on public.subscription_payments;
drop function if exists public.subscription_payments_offline_arrangement_guard();

create or replace function public.stage_rental_schedule_import(
  p_org_id uuid,
  p_file_name text,
  p_file_sha256 text,
  p_sheet_name text,
  p_schedule_title text,
  p_period_month date,
  p_parser_version text,
  p_summary jsonb,
  p_issues jsonb,
  p_rows jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.rental_schedule_imports%rowtype;
  v_id uuid;
  v_row jsonb;
begin
  if not public.caller_can_import_portfolio(p_org_id) then
    raise exception 'insufficient_permission: only a principal or an all-properties manager can import a rental schedule'
      using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 5000 then
    raise exception 'invalid_rows: rows must be an array of at most 5000 records' using errcode = '22023';
  end if;

  select * into v_existing from public.rental_schedule_imports
  where org_id = p_org_id and file_sha256 = lower(p_file_sha256) and sheet_name = p_sheet_name;
  if v_existing.id is not null then
    return jsonb_build_object('id', v_existing.id, 'duplicate', true, 'status', v_existing.status);
  end if;

  insert into public.rental_schedule_imports (
    org_id, file_name, file_sha256, sheet_name, schedule_title, period_month, parser_version, summary, issues
  ) values (
    p_org_id, p_file_name, lower(p_file_sha256), p_sheet_name, p_schedule_title,
    date_trunc('month', p_period_month)::date, p_parser_version, coalesce(p_summary, '{}'::jsonb), coalesce(p_issues, '[]'::jsonb)
  ) returning id into v_id;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    insert into public.rental_schedule_import_rows (
      import_id, org_id, source_row, source_key, source_ref, section_key, entity_label, property_label,
      property_address, summary_group, record_class, raw_name, tenant_name, unit_codes, area_m2,
      vat_percent, amounts, annotations, issue_codes
    ) values (
      v_id, p_org_id, (v_row->>'source_row')::integer, v_row->>'source_key', (v_row->>'source_ref')::integer,
      v_row->>'section_key', v_row->>'entity_label', v_row->>'property_label', v_row->>'property_address',
      v_row->>'summary_group', v_row->>'record_class', v_row->>'raw_name', v_row->>'tenant_name',
      coalesce(array(select jsonb_array_elements_text(v_row->'unit_codes')), '{}'),
      (v_row->>'area_m2')::numeric, (v_row->>'vat_percent')::numeric, coalesce(v_row->'amounts', '{}'::jsonb),
      coalesce(v_row->'annotations', '{}'::jsonb),
      coalesce(array(select jsonb_array_elements_text(v_row->'issue_codes')), '{}')
    );
  end loop;

  return jsonb_build_object('id', v_id, 'duplicate', false, 'status', 'staged');
end;
$$;

drop function if exists public.approve_offline_commercial_arrangement(uuid, text, uuid, date, text, text, uuid);
drop table if exists public.organization_commercial_arrangements;

delete from supabase_migrations.schema_migrations where version = '20260101000244';
commit;
