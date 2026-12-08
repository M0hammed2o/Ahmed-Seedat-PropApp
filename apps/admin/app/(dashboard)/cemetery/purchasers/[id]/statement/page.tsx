import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PrintButton } from '@/components/cemetery/PrintButton';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { UUID } from '@/lib/cemetery/http';
import { formatDate, formatZar } from '@/lib/cemetery/terms';
import { sastDate } from '@/lib/cemetery/data';

export const dynamic = 'force-dynamic';

type Params = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string }>;
};
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** GET /cemetery/purchasers/:id/statement?from=&to= — printable account statement for one holder. */
export default async function StatementPage({ params, searchParams }: Params) {
  const { id } = await params;
  const sp = await searchParams;
  const ctx = await getCemeteryContext();
  if (!ctx || !UUID.test(id)) notFound();
  const today = sastDate();
  const to = sp.to && ISO.test(sp.to) ? sp.to : today;
  const from = sp.from && ISO.test(sp.from) ? sp.from : `${to.slice(0, 4)}-01-01`;
  const supabase = await getServerSupabaseClient();
  const [{ data: holder }, { data: statement, error }] = await Promise.all([
    supabase
      .from('cemetery_purchasers')
      .select('id, org_id, full_name, address')
      .eq('id', id)
      .maybeSingle(),
    supabase.rpc('cemetery_statement', { p_purchaser_id: id, p_from: from, p_to: to }),
  ]);
  if (!holder || error || !statement) notFound();
  const { data: org } = await supabase
    .from('organizations')
    .select('legal_name, trading_name, invoice_address, vat_no, invoice_payment_instructions')
    .eq('id', holder.org_id)
    .maybeSingle();
  type Line = { date: string; ref: string; label: string; amount: number };
  let running = Number(statement.opening_balance);

  return (
    <div className="space-y-4 animate-rise">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link
          href={`/cemetery/purchasers/${id}`}
          className="text-xs text-muted-foreground hover:underline"
        >
          ← {holder.full_name}
        </Link>
        <form className="flex items-end gap-2 text-xs">
          <label>
            From{' '}
            <input
              type="date"
              name="from"
              defaultValue={from}
              className="rounded border border-border bg-transparent px-1"
            />
          </label>
          <label>
            To{' '}
            <input
              type="date"
              name="to"
              defaultValue={to}
              className="rounded border border-border bg-transparent px-1"
            />
          </label>
          <button type="submit" className="rounded border border-border px-2 py-1">
            Show
          </button>
        </form>
        <PrintButton label="Print statement" />
      </div>
      <article className="panel mx-auto max-w-2xl space-y-5 p-6 print:border-0 print:shadow-none sm:p-8">
        <header className="flex items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <p className="font-semibold">{org?.trading_name || org?.legal_name}</p>
            {org?.invoice_address ? (
              <p className="whitespace-pre-line text-xs text-muted-foreground">
                {org.invoice_address}
              </p>
            ) : null}
            {org?.vat_no ? (
              <p className="text-xs text-muted-foreground">VAT no. {org.vat_no}</p>
            ) : null}
          </div>
          <div className="text-right">
            <p className="font-display text-lg font-bold">Statement</p>
            <p className="text-xs text-muted-foreground">
              {formatDate(from)} – {formatDate(to)}
            </p>
          </div>
        </header>
        <p className="text-sm font-medium">{holder.full_name}</p>
        <table className="w-full text-sm">
          <thead className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="py-2 pr-2">Date</th>
              <th className="py-2 pr-2">Reference</th>
              <th className="py-2 pr-2 text-right">Amount</th>
              <th className="py-2 text-right">Balance</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            <tr>
              <td className="py-2 pr-2" colSpan={3}>
                Opening balance
              </td>
              <td className="tabular py-2 text-right">{formatZar(running, { cents: true })}</td>
            </tr>
            {(statement.lines as Line[]).map((l, i) => {
              running += Number(l.amount);
              return (
                <tr key={`${l.ref}-${i}`}>
                  <td className="py-2 pr-2">{formatDate(l.date)}</td>
                  <td className="py-2 pr-2">
                    {l.label} {l.ref}
                  </td>
                  <td className="tabular py-2 pr-2 text-right">
                    {formatZar(Number(l.amount), { cents: true })}
                  </td>
                  <td className="tabular py-2 text-right">{formatZar(running, { cents: true })}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="border-t border-border font-semibold">
              <td className="py-2" colSpan={3}>
                {Number(statement.closing_balance) < 0 ? 'In credit' : 'Amount due'}
              </td>
              <td className="tabular py-2 text-right">
                {formatZar(Math.abs(Number(statement.closing_balance)), { cents: true })}
              </td>
            </tr>
          </tfoot>
        </table>
        {org?.invoice_payment_instructions ? (
          <p className="whitespace-pre-line border-t border-border pt-3 text-xs text-muted-foreground">
            {org.invoice_payment_instructions}
          </p>
        ) : null}
      </article>
    </div>
  );
}
