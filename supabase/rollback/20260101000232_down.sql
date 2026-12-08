-- Rollback for 20260101000232_membership_policy_helper.sql: restores the original membership sub-query policies.
begin;
alter policy organization_subscriptions_select_same_org on public.organization_subscriptions
  using (org_id in (select om.org_id from public.organization_members om where om.user_id = auth.uid() and om.status = 'active'));
alter policy billing_change_quotes_select_same_org on public.billing_change_quotes
  using (org_id in (select om.org_id from public.organization_members om where om.user_id = auth.uid() and om.status = 'active'));
alter policy billing_plan_changes_select_same_org on public.billing_plan_changes
  using (org_id in (select om.org_id from public.organization_members om where om.user_id = auth.uid() and om.status = 'active'));
alter policy subscription_invoices_select_same_org on public.subscription_invoices
  using (org_id in (select om.org_id from public.organization_members om where om.user_id = auth.uid() and om.status = 'active'));
alter policy subscription_payments_select_same_org on public.subscription_payments
  using (org_id in (select om.org_id from public.organization_members om where om.user_id = auth.uid() and om.status = 'active'));
alter policy portfolio_insights_dismiss_org on public.portfolio_insights
  using (exists (select 1 from public.organization_members om
                  where om.org_id = portfolio_insights.org_id and om.user_id = auth.uid() and om.status = 'active'))
  with check (exists (select 1 from public.organization_members om
                       where om.org_id = portfolio_insights.org_id and om.user_id = auth.uid() and om.status = 'active'));
drop function if exists public.caller_active_member_org_ids();
delete from supabase_migrations.schema_migrations where version = '20260101000232';
commit;
