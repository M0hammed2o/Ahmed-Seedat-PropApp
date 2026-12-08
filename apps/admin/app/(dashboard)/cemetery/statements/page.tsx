import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { StatTile } from '@/components/cemetery/StatTile';
import { StatementsAdmin } from '@/components/cemetery/StatementsAdmin';
import { StatementSchedule, type ProposalRow } from '@/components/cemetery/StatementSchedule';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { formatZar } from '@/lib/cemetery/terms';
import { CHANNEL_LABEL, previousMonth, type StatementDeliveryRow } from '@/lib/cemetery/statements';

export const dynamic = 'force-dynamic';

const DELIVERY_LABEL: Record<string, string> = {
  queued: 'Queued',
  sending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  failed: 'Failed',
  blocked: 'Blocked (STOP)',
};

/** GET /cemetery/statements?month=YYYY-MM — monthly customer statements: produce, delivery state, print list
 * (migration 207). */
export default async function CemeteryStatementsPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string }>;
}) {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const { month: raw } = await searchParams;
  const month = raw && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : previousMonth();
  const supabase = await getServerSupabaseClient();
  const { data } = await supabase.rpc('cemetery_statement_delivery', {
    p_org_id: ctx.orgId,
    p_period: `${month}-01`,
  });
  const [{ data: schedule }, { data: pendingRows }] = await Promise.all([
    supabase
      .from('cemetery_statement_schedules')
      .select('enabled, day_of_month, require_approval')
      .eq('org_id', ctx.orgId)
      .maybeSingle(),
    supabase
      .from('cemetery_statement_proposals')
      .select('id, period, preview, status')
      .eq('org_id', ctx.orgId)
      .eq('status', 'pending')
      .order('period', { ascending: false })
      .limit(1),
  ]);
  const pendingProposal = ((pendingRows ?? [])[0] ?? null) as ProposalRow | null;
  const rows = ((data ?? []) as StatementDeliveryRow[]).map((r) => ({
    ...r,
    closing_balance: Number(r.closing_balance),
  }));
  const finalState = (r: StatementDeliveryRow) => r.fallback_delivery ?? r.delivery;
  const delivered = rows.filter((r) => ['sent', 'delivered'].includes(finalState(r) ?? '')).length;
  const pending = rows.filter((r) => ['queued', 'sending'].includes(finalState(r) ?? '')).length;
  const toPrint = rows.filter((r) => r.needs_print).length;

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Statements"
        subtitle="Monthly statements of each customer's charges, payments and balance"
        actions={
          <Link
            href="/cemetery/collections"
            className="flex h-9 items-center rounded-xl border border-border bg-card px-3.5 text-[13px] font-medium text-foreground"
          >
            Collections
          </Link>
        }
      />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatTile label="Statements" value={rows.length} foot={month} />
        <StatTile label="Sent" value={delivered} />
        <StatTile label="Waiting to send" value={pending} />
        <StatTile label="To print or post" value={toPrint} />
      </div>
      {ctx.canManage ? (
        <Panel
          title="Produce statements"
          description="One statement per customer with a balance or activity in the month. SMS is used when a phone number is on record and no other channel is preferred (it works on any phone); customers without contact details go on the print list. A statement that cannot be delivered gets one other channel automatically each day."
        >
          <StatementsAdmin month={month} />
        </Panel>
      ) : null}
      {ctx.canManage ? (
        <Panel
          title="Automatic monthly statements"
          description="On the chosen day the system prepares last month's statements. With approval on, nothing is sent until a manager approves; every decision is recorded."
        >
          <StatementSchedule
            initial={{
              enabled: schedule?.enabled ?? false,
              dayOfMonth: schedule?.day_of_month ?? 3,
              requireApproval: schedule?.require_approval ?? true,
            }}
            pending={pendingProposal}
          />
        </Panel>
      ) : null}
      <Panel title={`Delivery for ${month}`} bodyClassName="p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm" data-testid="statement-delivery">
            <thead className="text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">Customer</th>
                <th className="py-2 pr-3 text-right font-medium">Balance</th>
                <th className="py-2 pr-3 font-medium">Channel</th>
                <th className="py-2 pr-3 font-medium">Delivery</th>
                <th className="py-2 pr-4 font-medium" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-4 text-muted-foreground">
                    No statements for this month yet.
                  </td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr key={r.statement_id} className="border-t border-border">
                    <td className="px-4 py-2">{r.full_name}</td>
                    <td className="py-2 pr-3 text-right">{formatZar(r.closing_balance)}</td>
                    <td className="py-2 pr-3">
                      {CHANNEL_LABEL[r.channel]}
                      {r.fallback_channel ? ` → ${CHANNEL_LABEL[r.fallback_channel]}` : ''}
                    </td>
                    <td className="py-2 pr-3">
                      {r.needs_print
                        ? 'Print or post'
                        : (DELIVERY_LABEL[finalState(r) ?? ''] ?? '—')}
                    </td>
                    <td className="py-2 pr-4 text-right">
                      <Link
                        className="text-primary underline"
                        href={`/cemetery/statements/${r.statement_id}`}
                      >
                        View / print
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}
