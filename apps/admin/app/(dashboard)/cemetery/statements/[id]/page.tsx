import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { PrintButton } from '@/components/cemetery/PrintButton';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { formatDate, formatZar } from '@/lib/cemetery/terms';

export const dynamic = 'force-dynamic';

interface Line {
  date: string;
  ref: string;
  label: string;
  amount: number;
  /** Dated in an earlier month but recorded after that month's statement (migration 209). */
  adjustment?: boolean;
}

/** GET /cemetery/statements/:id — one customer's statement as produced (frozen), printable for posting or collection. */
export default async function CemeteryStatementPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const supabase = await getServerSupabaseClient();
  const { data: s } = await supabase
    .from('cemetery_statements')
    .select(
      'id, period, opening_balance, charges, credits, payments, closing_balance, lines, channel, created_at, cemetery_purchasers(full_name, address)',
    )
    .eq('id', id)
    .eq('org_id', ctx.orgId)
    .maybeSingle();
  if (!s) notFound();
  const { data: org } = await supabase
    .from('organizations')
    .select('legal_name, trading_name')
    .eq('id', ctx.orgId)
    .maybeSingle();
  const orgName = (org?.trading_name as string | null) || (org?.legal_name as string) || '';
  const holder = s.cemetery_purchasers as unknown as { full_name: string; address: string | null };
  const lines = (s.lines ?? []) as Line[];
  const month = new Date(`${s.period}T00:00:00Z`).toLocaleDateString('en-ZA', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const closing = Number(s.closing_balance);

  return (
    <div className="space-y-5">
      <div className="print:hidden">
        <PageHeader
          title={`Statement — ${holder.full_name}`}
          subtitle={month}
          actions={<PrintButton />}
        />
      </div>
      <article className="rounded-lg border border-border bg-card p-6 text-sm print:border-0 print:p-0">
        <header className="flex flex-wrap justify-between gap-4">
          <div>
            <p className="text-lg font-semibold">{orgName}</p>
            <p className="text-muted-foreground">Statement for {month}</p>
          </div>
          <div className="text-right">
            <p className="font-medium">{holder.full_name}</p>
            {holder.address ? (
              <p className="whitespace-pre-line text-muted-foreground">{holder.address}</p>
            ) : null}
          </div>
        </header>
        <table className="mt-6 w-full text-left">
          <thead className="text-muted-foreground">
            <tr>
              <th className="py-1 pr-3 font-medium">Date</th>
              <th className="py-1 pr-3 font-medium">Reference</th>
              <th className="py-1 pr-3 font-medium">Description</th>
              <th className="py-1 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-t border-border">
              <td className="py-1 pr-3" colSpan={3}>
                Opening balance
              </td>
              <td className="py-1 text-right">
                {formatZar(Number(s.opening_balance), { cents: true })}
              </td>
            </tr>
            {lines.map((l, i) => (
              <tr key={`${l.ref}-${i}`} className="border-t border-border">
                <td className="py-1 pr-3">{formatDate(l.date)}</td>
                <td className="py-1 pr-3">{l.ref}</td>
                <td className="py-1 pr-3">
                  {l.label}
                  {l.adjustment ? (
                    <span className="text-muted-foreground"> (earlier month)</span>
                  ) : null}
                </td>
                <td className="py-1 text-right">{formatZar(Number(l.amount), { cents: true })}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-border font-semibold">
              <td className="py-2 pr-3" colSpan={3}>
                {closing > 0 ? 'Amount due' : closing < 0 ? 'In credit' : 'Nothing owing'}
              </td>
              <td className="py-2 text-right">{formatZar(Math.abs(closing), { cents: true })}</td>
            </tr>
          </tbody>
        </table>
        <p className="mt-6 text-xs text-muted-foreground">
          Charges {formatZar(Number(s.charges), { cents: true })} · credits{' '}
          {formatZar(Number(s.credits), { cents: true })} · payments{' '}
          {formatZar(Number(s.payments), { cents: true })}. Produced{' '}
          {formatDate(String(s.created_at).slice(0, 10))}; payments recorded after that appear on
          the next statement.
        </p>
      </article>
    </div>
  );
}
