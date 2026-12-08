import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { StatTile } from '@/components/cemetery/StatTile';
import { MaintenanceAdmin } from '@/components/cemetery/MaintenanceAdmin';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { loadCemeteries, sastDate } from '@/lib/cemetery/data';
import { formatZar } from '@/lib/cemetery/terms';
import {
  CATEGORY_LABEL,
  type RegisterCategory,
  type RegisterRow,
  type SummaryRow,
} from '@/lib/cemetery/collections';

export const dynamic = 'force-dynamic';

const ORDER: RegisterCategory[] = [
  'customer_billable',
  'awaiting_confirmation',
  'unassigned',
  'suspended',
  'exempt',
  'internal',
];

/** GET /cemetery/maintenance — the park-wide maintenance register (migrations 202-203): every plot in one category,
 * reporting per category, enrolment, payer confirmation and internal/exempt designations. */
export default async function CemeteryMaintenancePage({
  searchParams,
}: {
  searchParams: Promise<{ cemeteryId?: string }>;
}) {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const supabase = await getServerSupabaseClient();
  const { cemeteryId } = await searchParams;
  const cemeteries = await loadCemeteries(supabase);
  if (cemeteries.length === 0) {
    return (
      <div className="space-y-5">
        <PageHeader title="Maintenance" subtitle="Set up a cemetery first." />
      </div>
    );
  }
  const cemetery = cemeteries.find((c) => c.id === cemeteryId) ?? cemeteries[0]!;
  const [{ data: rows }, { data: summary }, { data: settings }, { data: holders }] =
    await Promise.all([
      supabase.rpc('cemetery_maintenance_register', { p_cemetery_id: cemetery.id }),
      supabase.rpc('cemetery_maintenance_summary', { p_cemetery_id: cemetery.id }),
      supabase
        .from('cemetery_maintenance_settings')
        .select('standard_monthly_amount')
        .eq('cemetery_id', cemetery.id)
        .maybeSingle(),
      supabase
        .from('cemetery_purchasers')
        .select('id, full_name')
        .is('archived_at', null)
        .order('full_name'),
    ]);
  const register = (rows ?? []) as RegisterRow[];
  const byCategory = new Map(
    ((summary ?? []) as SummaryRow[]).map((s) => [
      s.category,
      {
        ...s,
        billed_monthly: Number(s.billed_monthly),
        value_at_standard: s.value_at_standard == null ? null : Number(s.value_at_standard),
      },
    ]),
  );
  const standard =
    settings?.standard_monthly_amount != null ? Number(settings.standard_monthly_amount) : null;
  const today = sastDate();
  const nextMonth = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Maintenance"
        subtitle={`${cemetery.name} · every plot in the register; customers are billed only for sold plots with a confirmed payer`}
        actions={
          <Link
            href="/cemetery/collections"
            className="flex h-9 items-center rounded-xl border border-border bg-card px-3.5 text-[13px] font-medium text-foreground"
          >
            Collections
          </Link>
        }
      />
      {cemeteries.length > 1 ? (
        <nav className="flex flex-wrap gap-2" aria-label="Cemeteries">
          {cemeteries.map((c) => (
            <Link
              key={c.id}
              href={`/cemetery/maintenance?cemeteryId=${c.id}`}
              className={`rounded-pill border px-3 py-1 text-xs font-medium ${c.id === cemetery.id ? 'border-foreground bg-foreground text-card' : 'border-border bg-card text-foreground'}`}
            >
              {c.name}
            </Link>
          ))}
        </nav>
      ) : null}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {ORDER.map((c) => (
          <StatTile
            key={c}
            label={CATEGORY_LABEL[c]}
            value={byCategory.get(c)?.plots ?? 0}
            foot={
              c === 'customer_billable'
                ? `${formatZar(byCategory.get(c)?.billed_monthly ?? 0)} a month billed`
                : c === 'internal'
                  ? `${byCategory.get(c)?.reserved ?? 0} reserved`
                  : undefined
            }
          />
        ))}
      </div>
      <Panel
        title="Maintenance report"
        description={
          standard
            ? `Values at the standard amount of ${formatZar(standard, { cents: true })} a month per plot. Only customer-billable plots are invoiced.`
            : 'Set the standard monthly amount below to value each category. Only customer-billable plots are invoiced.'
        }
        bodyClassName="p-0"
      >
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs" data-testid="maintenance-report">
            <thead className="text-muted-foreground">
              <tr>
                <th className="px-5 py-2 font-medium">Category</th>
                <th className="py-2 pr-3 text-right font-medium">Plots</th>
                <th className="py-2 pr-3 text-right font-medium">Reserved</th>
                <th className="py-2 pr-3 text-right font-medium">Occupied</th>
                <th className="py-2 pr-3 text-right font-medium">Invoiced a month</th>
                <th className="py-2 pr-5 text-right font-medium">Value at standard</th>
              </tr>
            </thead>
            <tbody>
              {ORDER.map((c) => {
                const s = byCategory.get(c);
                return (
                  <tr key={c} className="border-t border-border">
                    <td className="px-5 py-2">{CATEGORY_LABEL[c]}</td>
                    <td className="py-2 pr-3 text-right">{s?.plots ?? 0}</td>
                    <td className="py-2 pr-3 text-right">{s?.reserved ?? 0}</td>
                    <td className="py-2 pr-3 text-right">{s?.occupied ?? 0}</td>
                    <td className="py-2 pr-3 text-right">
                      {c === 'customer_billable' ? formatZar(s?.billed_monthly ?? 0) : '—'}
                    </td>
                    <td className="py-2 pr-5 text-right">
                      {s?.value_at_standard != null ? formatZar(s.value_at_standard) : '—'}
                    </td>
                  </tr>
                );
              })}
              <tr className="border-t border-border font-semibold">
                <td className="px-5 py-2">All plots</td>
                <td className="py-2 pr-3 text-right">{register.length}</td>
                <td colSpan={4} />
              </tr>
            </tbody>
          </table>
        </div>
      </Panel>
      <Panel
        title="Plots and responsible accounts"
        description="Enrol sold plots, confirm who pays, designate park-maintained or exempt plots. Nothing is billed until the payer is confirmed."
      >
        <MaintenanceAdmin
          cemeteryId={cemetery.id}
          rows={register}
          holders={(holders ?? []).map((h) => ({ id: h.id, name: h.full_name }))}
          canManage={ctx.canManage}
          defaultStart={nextMonth.toISOString().slice(0, 10)}
          standard={standard}
        />
      </Panel>
    </div>
  );
}
