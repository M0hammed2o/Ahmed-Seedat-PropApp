import { redirect } from 'next/navigation';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { resolvePortalSession } from '@/lib/orgSession';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  RentalScheduleImportClient,
  type ImportHistoryItem,
} from '@/components/imports/RentalScheduleImportClient';

// Rental-schedule import (migrations 233-234). Portfolio-wide: principal, or a manager with access
// to every property. Upload -> reconciled preview (dry run) -> commit with an explicit plan.
export default async function RentalScheduleImportPage() {
  const session = await resolvePortalSession();
  if (!session) redirect('/login');
  const activeOrg = session.organizations.find((m) => m.status === 'active');
  if (!activeOrg) redirect('/onboarding/create-organization');

  const supabase = await getServerSupabaseClient();
  const { data: allowed } = await supabase.rpc('caller_can_import_portfolio', {
    p_org_id: activeOrg.orgId,
  });
  if (allowed !== true) {
    return (
      <div className="space-y-6 animate-rise">
        <PageHeader title="Import rental schedule" />
        <Panel bodyClassName="p-4">
          <p className="text-sm text-light-textSecondary dark:text-dark-textSecondary">
            Only a principal, or a manager with access to every property, can import a rental
            schedule.
          </p>
        </Panel>
      </div>
    );
  }

  const [{ data: history }, { data: properties }] = await Promise.all([
    supabase
      .from('rental_schedule_imports')
      .select(
        'id, file_name, sheet_name, schedule_title, period_month, status, created_at, committed_at, reverted_at, commit_result, summary',
      )
      .eq('org_id', activeOrg.orgId)
      .order('created_at', { ascending: false })
      .limit(50),
    supabase
      .from('properties')
      .select('id, nickname')
      .eq('org_id', activeOrg.orgId)
      .neq('status', 'archived')
      .order('nickname'),
  ]);

  return (
    <div className="space-y-6 animate-rise">
      <PageHeader
        title="Import rental schedule"
        subtitle="Bring an existing Excel rental schedule into Proplyst. Every figure is recalculated and checked first; nothing is invoiced, posted or sent."
      />
      <RentalScheduleImportClient
        orgId={activeOrg.orgId}
        properties={(properties ?? []).map((p) => ({
          id: p.id as string,
          nickname: p.nickname as string,
        }))}
        history={(history ?? []) as ImportHistoryItem[]}
      />
    </div>
  );
}
