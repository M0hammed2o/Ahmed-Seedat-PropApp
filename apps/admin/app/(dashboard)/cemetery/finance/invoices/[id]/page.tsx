import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PrintButton } from '@/components/cemetery/PrintButton';
import { InvoiceActions } from '@/components/cemetery/finance/FinanceForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { UUID } from '@/lib/cemetery/http';
import { formatDate, formatZar } from '@/lib/cemetery/terms';
import { loadInvoice } from '@/lib/cemetery/ledger';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

/** GET /cemetery/finance/invoices/:id — printable, organisation-branded invoice or credit note with its lines,
 * payments, credits, plan and actions. */
export default async function CemeteryInvoicePage({ params }: Params) {
  const { id } = await params;
  const ctx = await getCemeteryContext();
  if (!ctx || !UUID.test(id)) notFound();
  const supabase = await getServerSupabaseClient();
  const detail = await loadInvoice(supabase, id);
  if (!detail) notFound();
  const { invoice, lines, allocations, balance, plan, purchaser } = detail;
  const { data: org } = await supabase
    .from('organizations')
    .select(
      'legal_name, trading_name, invoice_address, vat_no, invoice_payment_instructions, invoice_footer',
    )
    .eq('id', invoice.org_id)
    .maybeSingle();
  // Related records for the staff link bar (not printed).
  const [{ data: sale }, { data: booking }, { data: credited }] = await Promise.all([
    invoice.sale_id
      ? supabase
          .from('cemetery_sales')
          .select('id, sale_number, site_id, cemetery_sites(reference)')
          .eq('id', invoice.sale_id)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    supabase
      .from('cemetery_burial_bookings')
      .select('id, reference')
      .eq('invoice_id', invoice.id)
      .maybeSingle(),
    invoice.credited_invoice_id
      ? supabase
          .from('cemetery_invoices')
          .select('id, number')
          .eq('id', invoice.credited_invoice_id)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const saleSite = (sale as { cemetery_sites?: { reference: string } | null } | null)
    ?.cemetery_sites;
  const orgName = org?.trading_name || org?.legal_name || '';
  const isCredit = invoice.kind === 'credit_note';
  const title = isCredit
    ? 'Credit note'
    : Number(invoice.vat_total) > 0
      ? 'Tax invoice'
      : 'Invoice';
  type Alloc = {
    id: string;
    amount: number;
    cemetery_ledger_payments: { receipt_number: string; received_on: string } | null;
  };
  type Sched = { seq: number; due_date: string; amount: number };

  return (
    <div className="space-y-4 animate-rise">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link href="/cemetery/finance" className="text-xs text-muted-foreground hover:underline">
          ← Cemetery finance
        </Link>
        <PrintButton label={`Print ${title.toLowerCase()}`} />
      </div>
      <nav
        aria-label="Related records"
        className="mx-auto flex max-w-2xl flex-wrap gap-x-4 gap-y-1 text-xs print:hidden"
      >
        {purchaser ? (
          <Link
            href={`/cemetery/purchasers/${invoice.purchaser_id}`}
            className="text-primary hover:underline"
          >
            Holder: {purchaser.full_name}
          </Link>
        ) : null}
        <Link
          href={`/cemetery/purchasers/${invoice.purchaser_id}/statement`}
          className="text-primary hover:underline"
        >
          Statement
        </Link>
        {sale ? (
          <Link href={`/cemetery/sales/${sale.id}`} className="text-primary hover:underline">
            Sale {sale.sale_number}
          </Link>
        ) : null}
        {sale && saleSite ? (
          <Link href={`/cemetery/sites/${sale.site_id}`} className="text-primary hover:underline">
            Grave {saleSite.reference}
          </Link>
        ) : null}
        {booking ? (
          <Link href="/cemetery/calendar" className="text-primary hover:underline">
            Burial booking {booking.reference}
          </Link>
        ) : null}
        {credited ? (
          <Link
            href={`/cemetery/finance/invoices/${credited.id}`}
            className="text-primary hover:underline"
          >
            Credits invoice {credited.number}
          </Link>
        ) : null}
      </nav>
      <article className="panel mx-auto max-w-2xl space-y-5 p-6 print:border-0 print:shadow-none sm:p-8">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <p className="font-semibold text-foreground">{orgName}</p>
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
            <h1 className="font-display text-lg font-bold">{title}</h1>
            <p className="text-sm font-semibold">{invoice.number}</p>
            <p className="text-xs text-muted-foreground">Issued {formatDate(invoice.issue_date)}</p>
            {!isCredit ? (
              <p className="text-xs text-muted-foreground">Due {formatDate(invoice.due_date)}</p>
            ) : null}
            {invoice.status === 'void' ? (
              <p className="text-xs font-bold text-destructive">VOID</p>
            ) : null}
          </div>
        </header>
        <section className="text-sm">
          <p className="text-xs text-muted-foreground">Bill to</p>
          <p className="font-medium">{purchaser?.full_name}</p>
          {purchaser?.address ? (
            <p className="whitespace-pre-line text-xs text-muted-foreground">{purchaser.address}</p>
          ) : null}
        </section>
        {/* Scrolls inside the card on a phone instead of widening the page. */}
        <div className="-mx-2 overflow-x-auto px-2">
          <table className="w-full min-w-[480px] text-sm">
            <thead className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="py-2 pr-2">Description</th>
                <th className="py-2 pr-2 text-right">Qty</th>
                <th className="py-2 pr-2 text-right">Excl. VAT</th>
                <th className="py-2 pr-2 text-right">VAT</th>
                <th className="py-2 text-right">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {lines.map((l) => (
                <tr key={l.id}>
                  <td className="py-2 pr-2">{l.description}</td>
                  <td className="tabular py-2 pr-2 text-right">{Number(l.quantity)}</td>
                  <td className="tabular py-2 pr-2 text-right">
                    {formatZar(Number(l.net_amount), { cents: true })}
                  </td>
                  <td className="tabular py-2 pr-2 text-right">
                    {formatZar(Number(l.vat_amount), { cents: true })}
                  </td>
                  <td className="tabular py-2 text-right">
                    {formatZar(Number(l.gross_amount), { cents: true })}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="text-sm">
              <tr className="border-t border-border">
                <td className="py-2" colSpan={2}>
                  Total
                </td>
                <td className="tabular py-2 pr-2 text-right">
                  {formatZar(Number(invoice.net_total), { cents: true })}
                </td>
                <td className="tabular py-2 pr-2 text-right">
                  {formatZar(Number(invoice.vat_total), { cents: true })}
                </td>
                <td className="tabular py-2 text-right font-semibold">
                  {formatZar(Number(invoice.gross_total), { cents: true })}
                </td>
              </tr>
              {!isCredit && invoice.status === 'issued' ? (
                <tr>
                  <td className="py-1 text-muted-foreground" colSpan={4}>
                    Paid {formatZar(balance.paid, { cents: true })}
                    {balance.credited
                      ? ` · credited ${formatZar(balance.credited, { cents: true })}`
                      : ''}
                  </td>
                  <td className="tabular py-1 text-right font-semibold">
                    Due {formatZar(balance.outstanding, { cents: true })}
                  </td>
                </tr>
              ) : null}
            </tfoot>
          </table>
        </div>
        {invoice.reason ? (
          <p className="text-xs text-muted-foreground">Reason: {invoice.reason}</p>
        ) : null}
        {invoice.notes ? <p className="text-xs text-muted-foreground">{invoice.notes}</p> : null}
        {(allocations as unknown as Alloc[]).length ? (
          <section className="text-xs text-muted-foreground">
            <p className="font-medium text-foreground">Payments</p>
            {(allocations as unknown as Alloc[]).map((a) => (
              <p key={a.id}>
                {a.cemetery_ledger_payments?.receipt_number} ·{' '}
                {formatDate(a.cemetery_ledger_payments?.received_on)} ·{' '}
                {formatZar(Number(a.amount), { cents: true })}
              </p>
            ))}
          </section>
        ) : null}
        {plan ? (
          <section className="text-xs">
            <p className="font-medium">
              Instalment plan: deposit {formatZar(Number(plan.deposit), { cents: true })},{' '}
              {plan.instalments} {plan.frequency} instalments
            </p>
            <ul className="mt-1 text-muted-foreground">
              {((plan.cemetery_plan_schedule ?? []) as Sched[])
                .sort((a, b) => a.seq - b.seq)
                .map((s) => (
                  <li key={s.seq}>
                    {s.seq}. {formatDate(s.due_date)} —{' '}
                    {formatZar(Number(s.amount), { cents: true })}
                  </li>
                ))}
            </ul>
          </section>
        ) : null}
        {org?.invoice_payment_instructions && !isCredit ? (
          <p className="whitespace-pre-line border-t border-border pt-3 text-xs text-muted-foreground">
            {org.invoice_payment_instructions}
          </p>
        ) : null}
        {org?.invoice_footer ? (
          <p className="text-center text-[11px] text-muted-foreground">{org.invoice_footer}</p>
        ) : null}
      </article>
      {ctx.canManage && invoice.status === 'issued' && !isCredit ? (
        <div className="mx-auto max-w-2xl print:hidden">
          <InvoiceActions
            invoiceId={invoice.id}
            outstanding={balance.outstanding}
            canVoid={balance.paid === 0 && balance.credited === 0}
          />
        </div>
      ) : null}
    </div>
  );
}
