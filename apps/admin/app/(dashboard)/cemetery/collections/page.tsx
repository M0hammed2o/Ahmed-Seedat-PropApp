import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { StatTile } from '@/components/cemetery/StatTile';
import { CallList } from '@/components/cemetery/CallList';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { formatZar } from '@/lib/cemetery/terms';
import type { ArrearsRow } from '@/lib/cemetery/collections';

export const dynamic = 'force-dynamic';

/** GET /cemetery/collections — arrears ageing and the prioritised telephone follow-up list (migration 202). */
export default async function CemeteryCollectionsPage() {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const supabase = await getServerSupabaseClient();
  const { data } = await supabase.rpc('cemetery_arrears_for_org', { p_org_id: ctx.orgId });
  const rows = ((data ?? []) as ArrearsRow[]).map((r) => ({
    ...r,
    overdue_total: Number(r.overdue_total),
    maintenance_overdue: Number(r.maintenance_overdue),
    bucket_0_30: Number(r.bucket_0_30),
    bucket_31_60: Number(r.bucket_31_60),
    bucket_61_90: Number(r.bucket_61_90),
    bucket_90_plus: Number(r.bucket_90_plus),
    priority: Number(r.priority),
  }));
  const sum = (k: keyof ArrearsRow) => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);
  const toCall = rows.filter((r) => r.priority > 0).length;

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Collections"
        subtitle="Customers with overdue balances, highest priority first"
        actions={
          <Link
            href="/cemetery/maintenance"
            className="flex h-9 items-center rounded-xl border border-border bg-card px-3.5 text-[13px] font-medium text-foreground"
          >
            Maintenance
          </Link>
        }
      />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatTile label="Customers in arrears" value={rows.length} foot={`${toCall} to call`} />
        <StatTile label="Overdue" value={formatZar(sum('overdue_total'))} />
        <StatTile label="1–30 days" value={formatZar(sum('bucket_0_30'))} />
        <StatTile label="31–60 days" value={formatZar(sum('bucket_31_60'))} />
        <StatTile label="61–90 days" value={formatZar(sum('bucket_61_90'))} />
        <StatTile label="Over 90 days" value={formatZar(sum('bucket_90_plus'))} />
      </div>
      <Panel
        title="Call list"
        description="Priority = overdue amount weighted by age; a broken promise moves up; a promise not yet due, an instalment arrangement or 'do not call' moves to the bottom."
        bodyClassName="p-0"
      >
        <CallList rows={rows} canLog={ctx.canRecordPayments || ctx.canManage} />
      </Panel>
    </div>
  );
}
