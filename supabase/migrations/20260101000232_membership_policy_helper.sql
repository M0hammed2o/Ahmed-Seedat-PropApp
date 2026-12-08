-- 232: membership-based RLS policies read the caller's own memberships by index (TD-96).
--
-- Found 2026-11-24 by profiling a UI sweep (pg_stat_statements): the dashboard layout's subscription lookup
-- averaged 260 ms on EVERY page load. Six policies test "org_id in (select om.org_id from organization_members om
-- where om.user_id = auth.uid() and om.status = 'active')". Inside that sub-query organization_members' own RLS
-- (has_org_role(org_id, 'viewer')) applies, and because auth.uid() is not leakproof Postgres must evaluate that
-- policy BEFORE the user_id filter: has_org_role ran once for EVERY membership row on the platform (381 locally,
-- 206 ms), so the cost grew with the whole platform, not with the caller.
--
-- caller_active_member_org_ids() returns exactly the rows that sub-query returned under RLS -- the caller's own
-- active memberships whose organisation passes has_org_role(org_id, 'viewer') -- but reads them through the
-- user_id index and calls has_org_role only for the caller's own rows. Equivalence was checked on the local test
-- database for all 381 users with a membership: identical visible (and, for portfolio_insights, updatable)
-- row sets in all six tables before and after (scratch harness; see docs/WORKLOG.md 2026-11-24).
-- Policies are otherwise unchanged (same names, commands and roles).

create or replace function public.caller_active_member_org_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select om.org_id
    from public.organization_members om
   where om.user_id = auth.uid()
     and om.status = 'active'
     and public.has_org_role(om.org_id, 'viewer');
$$;
revoke all on function public.caller_active_member_org_ids() from public, anon;
grant execute on function public.caller_active_member_org_ids() to authenticated, service_role;

alter policy organization_subscriptions_select_same_org on public.organization_subscriptions
  using (org_id in (select public.caller_active_member_org_ids()));
alter policy billing_change_quotes_select_same_org on public.billing_change_quotes
  using (org_id in (select public.caller_active_member_org_ids()));
alter policy billing_plan_changes_select_same_org on public.billing_plan_changes
  using (org_id in (select public.caller_active_member_org_ids()));
alter policy subscription_invoices_select_same_org on public.subscription_invoices
  using (org_id in (select public.caller_active_member_org_ids()));
alter policy subscription_payments_select_same_org on public.subscription_payments
  using (org_id in (select public.caller_active_member_org_ids()));
alter policy portfolio_insights_dismiss_org on public.portfolio_insights
  using (org_id in (select public.caller_active_member_org_ids()))
  with check (org_id in (select public.caller_active_member_org_ids()));
