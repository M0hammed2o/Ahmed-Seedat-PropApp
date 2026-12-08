import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  DeleteButton,
  PackageForm,
  PriceBookActions,
  PriceItemForm,
  QuotePreview,
} from '@/components/cemetery/pricing/PricingForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { UUID } from '@/lib/cemetery/http';
import { formatDate, formatZar } from '@/lib/cemetery/terms';
import { PRICE_CATEGORY_LABEL, loadPriceBook } from '@/lib/cemetery/pricing';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

/** GET /cemetery/pricing/:id — one price book: items, packages, lifecycle actions and a quote preview. */
export default async function PriceBookPage({ params }: Params) {
  const { id } = await params;
  const ctx = await getCemeteryContext();
  if (!ctx || !UUID.test(id)) notFound();
  const supabase = await getServerSupabaseClient();
  const detail = await loadPriceBook(supabase, id);
  if (!detail) notFound();
  const { book, items, packages } = detail;
  const editable = ctx.canManage && book.status === 'draft';
  const vatText =
    book.status === 'draft'
      ? 'Uses the current VAT settings until activated'
      : book.vat_registered
        ? `VAT ${Number(book.vat_rate)}%, prices ${book.prices_include_vat ? 'include' : 'exclude'} VAT (frozen)`
        : 'Not VAT registered (frozen)';

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title={book.name}
        subtitle={`${book.status.toUpperCase()} · ${formatDate(book.valid_from)} – ${
          book.valid_to ? formatDate(book.valid_to) : 'open-ended'
        } · ${vatText}`}
        actions={
          <Link href="/cemetery/pricing" className="text-sm text-primary hover:underline">
            All price books
          </Link>
        }
      />
      {ctx.canManage ? (
        <Panel title="Status">
          <PriceBookActions
            bookId={book.id}
            status={book.status}
            validFrom={book.valid_from}
            validTo={book.valid_to}
          />
        </Panel>
      ) : null}
      <Panel
        title="Items"
        description={
          book.status === 'draft' ? undefined : 'Frozen: this book is no longer a draft.'
        }
      >
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">No items yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">Code</th>
                  <th className="py-2 pr-3">Name</th>
                  <th className="py-2 pr-3">Category</th>
                  <th className="py-2 pr-3 text-right">Price</th>
                  <th className="py-2 pr-3">VAT</th>
                  {editable ? <th className="py-2" /> : null}
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id} className="border-t border-border">
                    <td className="py-2 pr-3 font-mono text-xs">{i.code}</td>
                    <td className="py-2 pr-3">
                      {i.name}
                      {i.is_discount ? (
                        <span className="ml-1 text-xs text-muted-foreground">(discount)</span>
                      ) : null}
                    </td>
                    <td className="py-2 pr-3">{PRICE_CATEGORY_LABEL[i.category]}</td>
                    <td className="py-2 pr-3 text-right">
                      {i.basis === 'fixed'
                        ? `${formatZar(i.amount ?? 0, { cents: true })}${i.unit_label ? ` ${i.unit_label}` : ''}`
                        : `${i.percent}% of ${(i.percent_of ?? []).join(' + ')}`}
                    </td>
                    <td className="py-2 pr-3 text-xs">{i.tax_treatment.replace('_', '-')}</td>
                    {editable ? (
                      <td className="py-2 text-right">
                        <DeleteButton
                          url={`/api/v1/cemetery/pricing/items/${i.id}`}
                          label={i.code}
                        />
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {editable ? (
          <div className="mt-4 border-t border-border pt-4">
            <PriceItemForm bookId={book.id} items={items} />
          </div>
        ) : null}
      </Panel>
      <Panel title="Packages">
        {packages.length === 0 ? (
          <p className="text-sm text-muted-foreground">No packages.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {packages.map((p) => (
              <li key={p.id} className="rounded-lg border border-border p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">
                    {p.code} · {p.name}
                  </span>
                  {editable ? (
                    <DeleteButton
                      url={`/api/v1/cemetery/pricing/packages/${p.id}`}
                      label={p.code}
                    />
                  ) : null}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {p.lines
                    .map(
                      (l) =>
                        `${l.quantity !== 1 ? `${l.quantity} × ` : ''}${l.item_code}${l.is_optional ? ' (optional)' : ''}`,
                    )
                    .join(', ')}
                </p>
              </li>
            ))}
          </ul>
        )}
        {editable && items.length > 0 ? (
          <div className="mt-4 border-t border-border pt-4">
            <PackageForm bookId={book.id} items={items} />
          </div>
        ) : null}
      </Panel>
      {items.length > 0 ? (
        <Panel title="Quote preview" description="Computes only; nothing is recorded or charged.">
          <QuotePreview bookId={book.id} items={items} packages={packages} />
        </Panel>
      ) : null}
    </div>
  );
}
