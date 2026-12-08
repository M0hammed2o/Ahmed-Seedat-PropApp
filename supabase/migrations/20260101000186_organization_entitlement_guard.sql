-- Organisation entitlement guard (TD-77, Cemetery V2 audit finding 1; Phase 0 approved 2026-11-01).
--
-- The defect: `organizations_update_manager_plus` (has_org_role(id, 'manager')) plus the schema's table-wide UPDATE
-- grant let any manager or principal change EVERY column of their own organisation straight through the public REST
-- API: the paid-module switches (cemetery_enabled, utilities_enabled), the subscription state (status, overdue_since)
-- and the trial clock (trial_ends_at, trial_reminder_sent_at). Verified against the production catalog and reproduced
-- on a production-data copy (a manager set cemetery_enabled = true and trial_ends_at = 2036-11-01; rolled back).
--
-- The fix is enforced in the database, so no client can get around it:
--   1. A BEFORE UPDATE trigger with an ALLOW-LIST. When the statement runs as a signed-in user (`authenticated`) or
--      `anon`, only the self-service profile fields may change. Every other column is refused with SQLSTATE 42501,
--      including any column added later (a future module switch is protected by default, not by remembering to add
--      it here). The service role, SECURITY DEFINER functions (activate_trial_after_payment, the lifecycle sweep)
--      and migrations run as other roles and are unaffected -- they are the legitimate billing paths.
--   2. Three SECURITY DEFINER system functions were executable by anon and authenticated (PostgreSQL's default
--      PUBLIC grant). They are only ever called by the service role (lib/systemJobs.ts, lib/billing.ts), so that is
--      now the only role that can.
--
-- Allow-list = the 19 fields PATCH /api/v1/organizations/[orgId] sends (organizationUpdateSchema), the organisation's
-- own owner-statement percentages (management_fee_pct, maintenance_reserve_pct -- the org's business settings, not
-- Proplyst billing) and updated_at (set by set_organizations_updated_at).
--
-- Rollback: supabase/rollback/20260101000186_down.sql (drops the trigger and restores the default grants).

create or replace function public.organizations_guard_controlled_columns()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_self_service constant text[] := array[
    'legal_name', 'trading_name', 'cipc_reg_no', 'vat_no', 'sars_tax_no', 'popia_information_officer',
    'invoice_prefix', 'deposit_interest_pct', 'ffc_number', 'ffc_issued', 'ffc_expires',
    'support_contact_name', 'support_phone', 'support_email', 'communication_footer',
    'invoice_address', 'invoice_payment_instructions', 'invoice_notes_default', 'invoice_footer',
    'management_fee_pct', 'maintenance_reserve_pct', 'updated_at'
  ];
  v_changed text[];
begin
  -- Not SECURITY DEFINER on purpose: current_user is the role running the statement. PostgREST requests run as
  -- `authenticated`/`anon`; the service role, SECURITY DEFINER functions and migrations do not.
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  select array_agg(n.key order by n.key)
    into v_changed
    from jsonb_each(to_jsonb(new)) n
    join jsonb_each(to_jsonb(old)) o using (key)
   where n.value is distinct from o.value
     and n.key <> all (v_self_service);

  if v_changed is not null then
    raise exception 'organization_field_restricted: % can only be changed by Proplyst', array_to_string(v_changed, ', ')
      using errcode = '42501',
            hint = 'Module switches, subscription status and trial dates are managed by Proplyst, not by organisation users.';
  end if;
  return new;
end;
$$;

comment on function public.organizations_guard_controlled_columns() is
  'TD-77: signed-in users may change only the self-service profile columns of their organisation; billing state, '
  'module switches and every other column are refused (42501). Service role, SECURITY DEFINER functions and '
  'migrations are unaffected.';

create trigger organizations_guard_controlled_columns
  before update on public.organizations
  for each row execute function public.organizations_guard_controlled_columns();

revoke all on function public.expire_trials_and_suspend_overdue() from public, anon, authenticated;
revoke all on function public.apply_due_scheduled_plan_changes() from public, anon, authenticated;
revoke all on function public.create_subscription_invoice_for_payment(uuid) from public, anon, authenticated;
grant execute on function public.expire_trials_and_suspend_overdue() to service_role;
grant execute on function public.apply_due_scheduled_plan_changes() to service_role;
grant execute on function public.create_subscription_invoice_for_payment(uuid) to service_role;
