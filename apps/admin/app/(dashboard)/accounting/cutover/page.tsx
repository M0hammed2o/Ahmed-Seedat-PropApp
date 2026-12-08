import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { resolvePortalSession } from '@/lib/orgSession';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { CutoverCreateForm } from '@/components/accounting/CutoverCreateForm';
import { CUTOVER_STATUS_LABELS } from '@/lib/accountingCutover';

// Opening balances / accounting cutover (TD-100, migration 239). Portfolio-wide finance: principal,
// or a manager/accountant with access to every property.
export default async function AccountingCutoverPage() {
  const session = await resolvePortalSession();
  if (!session) redirect('/login');
  const activeOrg = session.organizations.find((m) => m.status === 'active');
  if (!activeOrg) redirect('/onboarding/create-organization');
  const supabase = await getServerSupabaseClient();
  const { data: allowed } = await supabase.rpc('caller_can_manage_accounting_cutover', {
    p_org_id: activeOrg.orgId,
  });
  if (allowed !== true) {
    return (
      <div className="space-y-6 animate-rise">
        <PageHeader title="Opening balances" />
        <Panel bodyClassName="p-4">
          <p className="text-sm text-light-textSecondary dark:text-dark-textSecondary">
            Only a principal, or a manager or accountant with access to every property, can manage
            opening balances.
          </p>
        </Panel>
      </div>
    );
  }
  const [{ data: cutovers }, { data: imports }] = await Promise.all([
    supabase
      .from('accounting_cutovers')
      .select('id, cutover_date, label, status, created_at')
      .eq('org_id', activeOrg.orgId)
      .order('created_at', { ascending: false })
      .limit(50),
    supabase
      .from('rental_schedule_imports')
      .select('id, file_name, period_month')
      .eq('org_id', activeOrg.orgId)
      .eq('status', 'committed')
      .order('created_at', { ascending: false })
      .limit(20),
  ]);
  return (
    <div className="space-y-6 animate-rise">
      <PageHeader
        title="Opening balances"
        subtitle="Bring in what tenants owe, credits, deposits held and unallocated money at an agreed cutover date. Nothing is posted until the batch is approved, and nothing is sent to tenants."
      />
      <Panel title="Cutovers" bodyClassName="p-0">
        <ul className="divide-y divide-light-border dark:divide-dark-border">
          {(cutovers ?? []).map((c) => (
            <li
              key={c.id as string}
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm"
            >
              <Link
                href={`/accounting/cutover/${c.id}`}
                className="font-medium text-light-accent hover:underline dark:text-dark-accent"
              >
                {c.label as string}
              </Link>
              <span className="text-light-textSecondary dark:text-dark-textSecondary">
                at {c.cutover_date as string} ·{' '}
                {CUTOVER_STATUS_LABELS[c.status as string] ?? (c.status as string)}
              </span>
            </li>
          ))}
          {(cutovers ?? []).length === 0 ? (
            <li className="px-4 py-3 text-sm text-light-textMuted dark:text-dark-textMuted">
              No cutovers yet.
            </li>
          ) : null}
        </ul>
      </Panel>
      <Panel title="Start a cutover" bodyClassName="p-4">
        <CutoverCreateForm
          orgId={activeOrg.orgId}
          imports={(imports ?? []).map((i) => ({
            id: i.id as string,
            label: `${i.file_name as string} (${String(i.period_month).slice(0, 7)})`,
          }))}
        />
      </Panel>
    </div>
  );
}
