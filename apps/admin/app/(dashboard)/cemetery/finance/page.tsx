import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { StatTile } from '@/components/cemetery/StatTile';
import {
  BillingRunButton,
  InvoiceFromQuoteForm,
  LedgerPaymentForm,
  ManualInvoiceForm,
  PlanStatusButtons,
} from '@/components/cemetery/finance/FinanceForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { formatDate, formatZar } from '@/lib/cemetery/terms';
import { loadInvoiceBalances } from '@/lib/cemetery/ledger';
import { loadPriceBook, loadPriceBooks } from '@/lib/cemetery/pricing';
import { sastDate } from '@/lib/cemetery/data';

export const dynamic = 'force-dynamic';

/** GET /cemetery/finance — invoices and balances, payments received, maintenance plans (migration 193). */
export default async function CemeteryFinancePage() {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const supabase = await getServerSupabaseClient();
  const today = sastDate();
  const [invoices, { data: holders }, { data: payments }, { data: plans }, books] =
    await Promise.all([
      loadInvoiceBalances(supabase, { limit: 300 }),
      supabase
        .from('cemetery_purchasers')
        .select('id, full_name')
        .is('archived_at', null)
        .order('full_name'),
      supabase
        .from('cemetery_payment_balances')
        .select('payment_id, purchaser_id, receipt_number, amount, received_on, unallocated')
        .order('received_on', { ascending: false })
        .limit(50),
      supabase
        .from('cemetery_maintenance_plans')
        .select('id, purchaser_id, description, amount, frequency, start_date, status')
        .order('created_at', { ascending: false }),
      loadPriceBooks(supabase),
    ]);
  const { data: proofDocs } = await supabase
    .from('cemetery_documents')
    .select('id, purchaser_id, title, created_at, cemetery_sales(holder_purchaser_id)')
    .eq('doc_type', 'proof_of_payment')
    .eq('superseded', false)
    .order('created_at', { ascending: false })
    .limit(200);
  const proofs = (
    (proofDocs ?? []) as unknown as {
      id: string;
      purchaser_id: string | null;
      title: string;
      created_at: string;
      cemetery_sales: { holder_purchaser_id: string } | null;
    }[]
  ).map((d) => ({
    id: d.id,
    purchaserId: d.purchaser_id ?? d.cemetery_sales?.holder_purchaser_id ?? null,
    label: `${d.title} (${d.created_at.slice(0, 10)})`,
  }));
  const holderList = (holders ?? []) as { id: string; full_name: string }[];
  const name = new Map(holderList.map((h) => [h.id, h.full_name]));
  const inForce = books.filter(
    (b) => b.status === 'active' && b.valid_from <= today && (!b.valid_to || b.valid_to >= today),
  );
  const bookOptions = await Promise.all(
    inForce.map(async (b) => {
      const d = await loadPriceBook(supabase, b.id);
      return {
        id: b.id,
        name: b.name,
        items: (d?.items ?? []).map((i) => ({ code: i.code, name: i.name, basis: i.basis })),
        packages: (d?.packages ?? []).map((p) => ({ code: p.code, name: p.name })),
      };
    }),
  );
  const open = invoices.filter((i) => i.kind === 'invoice' && i.outstanding > 0);
  const overdue = open.filter((i) => i.due_date < today);
  const sum = (rows: { outstanding: number }[]) => rows.reduce((s, r) => s + r.outstanding, 0);

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Cemetery finance"
        subtitle="Invoices, payments with evidence, credits, instalment plans and maintenance billing."
        actions={
          <Link href="/cemetery/finance/bank" className="text-sm text-primary hover:underline">
            Bank reconciliation
          </Link>
        }
      />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatTile label="Outstanding" value={formatZar(sum(open))} />
        <StatTile label="Overdue" value={formatZar(sum(overdue))} />
        <StatTile label="Open invoices" value={String(open.length)} />
      </div>
      <Panel title="Invoices and credit notes" bodyClassName="p-0">
        {invoices.length === 0 ? (
          <p className="px-5 py-5 text-sm text-muted-foreground">No invoices yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-5 py-2">Number</th>
                  <th className="px-3 py-2">Holder</th>
                  <th className="px-3 py-2">Issued</th>
                  <th className="px-3 py-2">Due</th>
                  <th className="px-3 py-2 text-right">Total</th>
                  <th className="px-5 py-2 text-right">Outstanding</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {invoices.map((i) => (
                  <tr key={i.invoice_id} className={i.status === 'void' ? 'opacity-50' : ''}>
                    <td className="px-5 py-2">
                      <Link
                        href={`/cemetery/finance/invoices/${i.invoice_id}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {i.number}
                      </Link>
                      {i.kind === 'credit_note' ? (
                        <span className="ml-1 text-xs text-muted-foreground">credit</span>
                      ) : null}
                      {i.status === 'void' ? (
                        <span className="ml-1 text-xs text-muted-foreground">void</span>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      <Link
                        href={`/cemetery/purchasers/${i.purchaser_id}`}
                        className="hover:underline"
                      >
                        {name.get(i.purchaser_id) ?? '—'}
                      </Link>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{formatDate(i.issue_date)}</td>
                    <td
                      className={`px-3 py-2 ${i.outstanding > 0 && i.due_date < today ? 'text-destructive' : 'text-muted-foreground'}`}
                    >
                      {formatDate(i.due_date)}
                    </td>
                    <td className="tabular px-3 py-2 text-right">
                      {formatZar(i.gross_total, { cents: true })}
                    </td>
                    <td className="tabular px-5 py-2 text-right font-medium">
                      {i.kind === 'invoice' && i.status === 'issued'
                        ? formatZar(i.outstanding, { cents: true })
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {ctx.canRecordPayments ? (
        <Panel
          title="Record a payment received"
          description="Only money already received, with its evidence. Nothing is collected from anyone."
        >
          <LedgerPaymentForm holders={holderList} proofs={proofs} />
        </Panel>
      ) : null}
      <Panel title="Recent payments" bodyClassName="p-0">
        {(payments ?? []).length === 0 ? (
          <p className="px-5 py-5 text-sm text-muted-foreground">
            No payments recorded in the ledger.
          </p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {(payments ?? []).map((p) => (
              <li key={p.payment_id} className="flex flex-wrap justify-between gap-2 px-5 py-2">
                <span>
                  <span className="font-medium">{p.receipt_number}</span> ·{' '}
                  {name.get(p.purchaser_id) ?? '—'} · {formatDate(p.received_on)}
                </span>
                <span className="tabular">
                  {formatZar(Number(p.amount), { cents: true })}
                  {Number(p.unallocated) > 0 ? (
                    <span className="ml-2 text-xs text-muted-foreground">
                      {formatZar(Number(p.unallocated), { cents: true })} credit
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      {ctx.canManage ? (
        <>
          <Panel title="Invoice from the price book">
            <InvoiceFromQuoteForm holders={holderList} books={bookOptions} />
          </Panel>
          <Panel
            title="Manual charge"
            description="For exceptions only. The reason is kept in the audit trail."
          >
            <ManualInvoiceForm holders={holderList} />
          </Panel>
        </>
      ) : null}
      <Panel title="Maintenance plans" actions={ctx.canManage ? <BillingRunButton /> : undefined}>
        {(plans ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">No maintenance plans.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {(plans ?? []).map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  {name.get(p.purchaser_id) ?? '—'} · {p.description} ·{' '}
                  {formatZar(Number(p.amount), { cents: true })} {p.frequency} from{' '}
                  {formatDate(p.start_date)} · <span className="font-semibold">{p.status}</span>
                </span>
                {ctx.canManage ? <PlanStatusButtons planId={p.id} status={p.status} /> : null}
              </li>
            ))}
          </ul>
        )}
        {ctx.canManage ? (
          <p className="mt-4 border-t border-border pt-4 text-sm text-muted-foreground">
            Charges are added per plot and billed only once the payer is confirmed:{' '}
            <Link href="/cemetery/maintenance" className="text-primary hover:underline">
              Plot maintenance
            </Link>
            .
          </p>
        ) : null}
      </Panel>
    </div>
  );
}
