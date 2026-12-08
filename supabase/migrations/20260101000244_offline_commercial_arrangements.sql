-- Migration 244: approved offline commercial arrangements (TD-112).
--
-- The gap: a new organisation is commercially gated (commercial_setup_required) until
-- organizations.commercial_setup_completed_at is set, and the only path that sets it is a verified card
-- checkout (activate_trial_after_payment(), migration 114). A customer whose subscription is agreed offline
-- (invoice and EFT, an approved trial, a negotiated arrangement) therefore had no way in without registering
-- a card, and the provisioning CLI's work-around (an ungated organisation with no subscription row) had no
-- plan limits and no expiry.
--
-- The fix, enforced in the database:
--   1. organization_commercial_arrangements: one row per platform-administrator approval, with the
--      commercial approval reference, the plan whose limits apply, and a mandatory end date. At most one
--      current (not superseded) arrangement per organisation; a renewal supersedes the previous row, so the
--      history is kept. No client role can read or write the table.
--   2. approve_offline_commercial_arrangement(): the only writer. Service role only, and it re-checks that
--      the named actor is an ACTIVE super_admin. It refuses an organisation that is archived, that is billed
--      by card (a current subscription with a gateway token) or that has a card checkout in flight. It then
--      records the arrangement, points the current subscription row at the approved plan for the approved
--      period (no next payment date, so nothing is ever charged), completes commercial setup, sets the
--      organisation's status, applies the plan's limits through reconcile_plan_limits() and writes the audit
--      row, all in one transaction. It creates no payment, invoice or card record.
--   3. Expiry uses the existing lifecycle sweep (expire_trials_and_suspend_overdue): an approved trial is a
--      normal trial (status 'trial', trial_ends_at = the end of the approved last day, South African time),
--      so the existing step suspends it; an offline-billing arrangement whose end date has passed moves the
--      organisation to 'overdue', and the existing 7-day grace step then suspends it. Renewal is a new
--      approval.
--   4. Self-service plan changes (create_plan_change_quote) are refused while an arrangement is current and the
--      organisation is not billed by card; the plan is the approval's. An approval also expires open quotes.
--   5. No card checkout can start while an arrangement governs billing (a trigger on subscription_payments), so
--      no gateway subscription can charge a card on top of the offline billing.
--   6. stage_rental_schedule_import() payloads are capped at 16 MB in total.
--
-- Rollback: supabase/rollback/20260101000244_down.sql.

create table public.organization_commercial_arrangements (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  kind text not null check (kind in ('approved_trial', 'offline_billing')),
  plan_id uuid not null references public.plans(id),
  approval_reference text not null check (char_length(btrim(approval_reference)) between 3 and 200),
  notes text check (notes is null or char_length(notes) <= 2000),
  starts_on date not null,
  ends_on date not null,
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz not null default now(),
  superseded_at timestamptz,
  superseded_by uuid references public.organization_commercial_arrangements(id),
  check (ends_on >= starts_on)
);

comment on table public.organization_commercial_arrangements is
  'TD-112 (migration 244): platform-administrator approvals of an offline commercial arrangement (approved
   trial or offline billing). Written only by approve_offline_commercial_arrangement(); not readable or
   writable by any client role. The current arrangement is the row with superseded_at null.';

create unique index organization_commercial_arrangements_one_current_per_org
  on public.organization_commercial_arrangements (org_id)
  where superseded_at is null;

create index organization_commercial_arrangements_org_idx
  on public.organization_commercial_arrangements (org_id, approved_at desc);

alter table public.organization_commercial_arrangements enable row level security;
revoke all on table public.organization_commercial_arrangements from public, anon, authenticated;
grant select, insert, update on table public.organization_commercial_arrangements to service_role;

create or replace function public.approve_offline_commercial_arrangement(
  p_org_id uuid,
  p_kind text,
  p_plan_id uuid,
  p_ends_on date,
  p_approval_reference text,
  p_notes text,
  p_actor_user_id uuid
)
returns public.organization_commercial_arrangements
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_reference text := btrim(coalesce(p_approval_reference, ''));
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
  v_org public.organizations%rowtype;
  v_plan public.plans%rowtype;
  v_current_sub public.organization_subscriptions%rowtype;
  v_previous public.organization_commercial_arrangements%rowtype;
  v_arrangement public.organization_commercial_arrangements%rowtype;
  v_status public.organization_status;
  v_max_days integer;
  v_subscription_id uuid;
begin
  if p_actor_user_id is null or not exists (
    select 1 from public.platform_admin_users au
    where au.auth_user_id = p_actor_user_id and au.is_active and au.role = 'super_admin'
  ) then
    raise exception 'forbidden: only an active super_admin can approve an offline commercial arrangement'
      using errcode = '42501';
  end if;

  if p_kind is null or p_kind not in ('approved_trial', 'offline_billing') then
    raise exception 'invalid_kind: kind must be approved_trial or offline_billing';
  end if;
  if char_length(v_reference) < 3 or char_length(v_reference) > 200 then
    raise exception 'invalid_approval_reference: the commercial approval reference must be 3 to 200 characters';
  end if;
  if v_notes is not null and char_length(v_notes) > 2000 then
    raise exception 'invalid_notes: notes must be at most 2000 characters';
  end if;
  v_max_days := case p_kind when 'approved_trial' then 92 else 366 end;
  if p_ends_on is null or p_ends_on < v_today or p_ends_on > v_today + v_max_days then
    raise exception 'invalid_end_date: the end date must be between today (%) and % days from today', v_today, v_max_days;
  end if;

  select * into v_org from public.organizations where id = p_org_id for update;
  if not found then
    raise exception 'organization_not_found: organisation % does not exist', p_org_id;
  end if;
  if v_org.status = 'archived' then
    raise exception 'organization_archived: an archived organisation cannot receive an arrangement';
  end if;

  select * into v_plan from public.plans where id = p_plan_id and is_active;
  if not found then
    raise exception 'plan_not_available: plan % does not exist or is not active', p_plan_id;
  end if;

  select * into v_current_sub
  from public.organization_subscriptions
  where org_id = p_org_id and status in ('trial', 'active')
  order by current_period_start desc, created_at desc
  limit 1
  for update;
  if found and v_current_sub.provider_subscription_token is not null then
    raise exception 'card_billing_active: this organisation is billed by card; cancel the card subscription before recording an offline arrangement';
  end if;
  if exists (
    select 1 from public.subscription_payments sp where sp.org_id = p_org_id and sp.status = 'pending'
  ) then
    raise exception 'checkout_pending: a card checkout for this organisation is still pending; wait for it to complete or expire';
  end if;

  update public.organization_commercial_arrangements
  set superseded_at = now()
  where org_id = p_org_id and superseded_at is null
  returning * into v_previous;

  insert into public.organization_commercial_arrangements (
    org_id, kind, plan_id, approval_reference, notes, starts_on, ends_on, approved_by
  )
  values (p_org_id, p_kind, p_plan_id, v_reference, v_notes, v_today, p_ends_on, p_actor_user_id)
  returning * into v_arrangement;

  if v_previous.id is not null then
    update public.organization_commercial_arrangements
    set superseded_by = v_arrangement.id
    where id = v_previous.id;
  end if;

  v_status := case p_kind when 'approved_trial' then 'trial'::public.organization_status
                          else 'active'::public.organization_status end;

  -- The subscription row carries the plan limits (org_property_limit, org_staff_seat_limit,
  -- org_owner_limit). Same in-place pattern as a checkout's reuse of the current row; no next payment
  -- date, so no renewal is ever attempted.
  if v_current_sub.id is not null then
    update public.organization_subscriptions
    set plan_id = p_plan_id,
        billing_cycle = v_plan.billing_cycle,
        current_period_start = v_today,
        current_period_end = p_ends_on,
        next_payment_date = null,
        status = v_status
    where id = v_current_sub.id;
    v_subscription_id := v_current_sub.id;
  else
    insert into public.organization_subscriptions (
      org_id, plan_id, billing_cycle, current_period_start, current_period_end, next_payment_date, status
    )
    values (p_org_id, p_plan_id, v_plan.billing_cycle, v_today, p_ends_on, null, v_status)
    returning id into v_subscription_id;
  end if;

  update public.organizations
  set status = v_status,
      commercial_setup_completed_at = coalesce(commercial_setup_completed_at, now()),
      overdue_since = null,
      trial_ends_at = case
        when p_kind = 'approved_trial'
          then ((p_ends_on + 1)::timestamp at time zone 'Africa/Johannesburg')
        else trial_ends_at
      end,
      trial_reminder_sent_at = case when p_kind = 'approved_trial' then null else trial_reminder_sent_at end
  where id = p_org_id;

  perform public.reconcile_plan_limits(p_org_id, null, null, null, p_actor_user_id, 'offline_commercial_arrangement');

  -- A plan-change quote created before this approval must not be confirmed against the arrangement's plan.
  update public.billing_change_quotes
  set expires_at = now()
  where org_id = p_org_id and consumed_at is null and expires_at > now();

  insert into public.audit_events (org_id, actor_user_id, actor_type, action, entity_type, entity_id, before, after)
  values (
    p_org_id, p_actor_user_id, 'user', 'organization.commercial_arrangement_approved',
    'organization_commercial_arrangements', v_arrangement.id,
    jsonb_build_object(
      'status', v_org.status,
      'commercialSetupCompletedAt', v_org.commercial_setup_completed_at,
      'previousArrangementId', v_previous.id,
      'previousPlanId', v_current_sub.plan_id
    ),
    jsonb_build_object(
      'status', v_status,
      'kind', p_kind,
      'planId', p_plan_id,
      'planCode', v_plan.code,
      'startsOn', v_today,
      'endsOn', p_ends_on,
      'approvalReference', v_reference,
      'subscriptionId', v_subscription_id
    )
  );

  return v_arrangement;
end;
$$;

comment on function public.approve_offline_commercial_arrangement(uuid, text, uuid, date, text, text, uuid) is
  'TD-112 (migration 244): records a platform-administrator-approved offline commercial arrangement. Service
   role only; re-checks that p_actor_user_id is an active super_admin. Creates no payment, invoice or card
   record; the arrangement ends on p_ends_on and is enforced by expire_trials_and_suspend_overdue().';

revoke all on function public.approve_offline_commercial_arrangement(uuid, text, uuid, date, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.approve_offline_commercial_arrangement(uuid, text, uuid, date, text, text, uuid)
  to service_role;

-- Self-service plan changes: an organisation on an offline arrangement has its plan set by the approval (and
-- a quote's proration is zero once the period has ended, which would make any upgrade free). It is refused while
-- the arrangement is current and the organisation is not billed by card. Otherwise identical to migration 104.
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
  if exists (
    select 1 from public.organization_commercial_arrangements a
    where a.org_id = p_org_id and a.superseded_at is null
  ) and not exists (
    select 1 from public.organization_subscriptions os
    where os.org_id = p_org_id and os.status in ('trial', 'active') and os.provider_subscription_token is not null
  ) then
    raise exception 'offline_arrangement_plan_change: this organisation''s plan is set by its approved offline arrangement; contact Proplyst to change it';
  end if;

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
    now() + interval '15 minutes'
  )
  returning * into v_quote;

  return v_quote;
end;
$$;

-- The lifecycle sweep: the two existing steps unchanged (migration 076), plus the expiry of an offline-billing
-- arrangement. It runs LAST so an organisation it moves to 'overdue' always gets the full 7-day grace period
-- before the overdue step suspends it on a later run. An organisation that has since moved to card billing
-- (a current subscription with a gateway token) is left to the card lifecycle.
--
-- Step 3 takes the organisation row lock FIRST (the same order as approve_offline_commercial_arrangement()) and
-- only then re-checks the arrangement in a new statement, so a renewal committed while the sweep waited is seen.
-- A single UPDATE ... FROM would re-check only the organisation row and keep the stale arrangement row
-- (reproduced with two sessions, 2026-12-08).
create or replace function public.expire_trials_and_suspend_overdue()
returns table(org_id uuid, previous_status public.organization_status, new_status public.organization_status, reason text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_candidate uuid;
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

  for v_candidate in
    select a.org_id from public.organization_commercial_arrangements a
    where a.superseded_at is null and a.kind = 'offline_billing' and a.ends_on < v_today
  loop
    perform 1 from public.organizations o where o.id = v_candidate for update;
    update public.organizations o
    set status = 'overdue', overdue_since = now()
    where o.id = v_candidate
      and o.status = 'active'
      and exists (
        select 1 from public.organization_commercial_arrangements a
        where a.org_id = o.id and a.superseded_at is null and a.kind = 'offline_billing' and a.ends_on < v_today
      )
      and not exists (
        select 1 from public.organization_subscriptions os
        where os.org_id = o.id and os.status in ('trial', 'active') and os.provider_subscription_token is not null
      );
    if found then
      org_id := v_candidate;
      previous_status := 'active';
      new_status := 'overdue';
      reason := 'offline_arrangement_expired';
      return next;
    end if;
  end loop;
end;
$$;

revoke all on function public.expire_trials_and_suspend_overdue() from public, anon, authenticated;
grant execute on function public.expire_trials_and_suspend_overdue() to service_role;

-- 5. No card checkout can start while an offline arrangement is current (independent re-review, 2026-12-08).
--    Every card checkout (trial activation, subscription, plan change, payment-method update) first inserts a
--    'pending' subscription_payments row. For an organisation on an offline arrangement that is not billed by card,
--    that insert is refused, so no gateway subscription can be set up behind the arrangement (which would charge the
--    card on top of the offline billing). The organisation row is locked first, in the same order as
--    approve_offline_commercial_arrangement(), so a checkout and an approval racing each other are serialised: the
--    later one sees the earlier one and is refused. Rows recording money the gateway reports (status paid/failed)
--    are never refused; app code flags them for reconciliation instead.
create or replace function public.subscription_payments_offline_arrangement_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.status <> 'pending' then
    return new;
  end if;
  perform 1 from public.organizations o where o.id = new.org_id for no key update;
  if exists (
    select 1 from public.organization_commercial_arrangements a
    where a.org_id = new.org_id and a.superseded_at is null
  ) and not exists (
    select 1 from public.organization_subscriptions os
    where os.org_id = new.org_id and os.status in ('trial', 'active') and os.provider_subscription_token is not null
  ) then
    raise exception 'offline_arrangement_active: this organisation is billed through an approved offline arrangement, so card payment cannot be started; contact Proplyst to change how it is billed';
  end if;
  return new;
end;
$$;

revoke all on function public.subscription_payments_offline_arrangement_guard() from public, anon, authenticated;

create trigger subscription_payments_offline_arrangement_guard
  before insert on public.subscription_payments
  for each row execute function public.subscription_payments_offline_arrangement_guard();

-- 6. Import staging payload limit (independent re-review, 2026-12-08). stage_rental_schedule_import() is callable
--    by a principal or all-properties manager directly (not only through the upload route, whose workbook rollout
--    switch it therefore bypasses). Row count (5,000) and text lengths (table constraints) were bounded; the JSON
--    payloads were not. They are now capped at 16 MB in total. Otherwise identical to migration 234.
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
  if pg_column_size(p_rows) + pg_column_size(coalesce(p_summary, '{}'::jsonb))
     + pg_column_size(coalesce(p_issues, '[]'::jsonb)) > 16 * 1024 * 1024 then
    raise exception 'payload_too_large: the staged rows, summary and issues may total at most 16 MB' using errcode = '22023';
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
