import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  CreditClearanceForm,
  NewPriceBookForm,
  PricingSettingsForm,
} from '@/components/cemetery/pricing/PricingForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { loadCemeteries } from '@/lib/cemetery/data';
import { formatDate } from '@/lib/cemetery/terms';
import { loadPriceBooks, loadPricingSettings } from '@/lib/cemetery/pricing';

export const dynamic = 'force-dynamic';

const STATUS_STYLE: Record<string, string> = {
  draft: 'bg-muted text-muted-foreground',
  active: 'bg-primary-soft text-primary',
  retired: 'bg-border text-muted-foreground',
};

/** GET /cemetery/pricing — price books per cemetery and the organisation's VAT treatment (migration 191). */
export default async function CemeteryPricingPage() {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const supabase = await getServerSupabaseClient();
  const [cemeteries, books, settings] = await Promise.all([
    loadCemeteries(supabase),
    loadPriceBooks(supabase),
    loadPricingSettings(supabase, ctx.orgId),
  ]);
  const { data: credit } = await supabase
    .from('cemetery_pricing_settings')
    .select('credit_fees_cleared, credit_fees_reference')
    .eq('org_id', ctx.orgId)
    .maybeSingle();
  const cemeteryName = new Map(cemeteries.map((c) => [c.id, c.name]));

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Prices and packages"
        subtitle="Dated price books per cemetery: grave rights, opening and preparation, services, maintenance, discounts, percentage fees and packages."
      />
      <Panel title="Price books">
        {books.length === 0 ? (
          <p className="text-sm text-muted-foreground">No price books yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">Name</th>
                  <th className="py-2 pr-3">Cemetery</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Applies</th>
                </tr>
              </thead>
              <tbody>
                {books.map((b) => (
                  <tr key={b.id} className="border-t border-border">
                    <td className="py-2 pr-3">
                      <Link
                        href={`/cemetery/pricing/${b.id}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {b.name}
                      </Link>
                    </td>
                    <td className="py-2 pr-3">{cemeteryName.get(b.cemetery_id) ?? '—'}</td>
                    <td className="py-2 pr-3">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_STYLE[b.status]}`}
                      >
                        {b.status}
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      {formatDate(b.valid_from)} –{' '}
                      {b.valid_to ? formatDate(b.valid_to) : 'open-ended'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {ctx.canManage && cemeteries.length > 0 ? (
        <Panel
          title="New price book"
          description="Starts as a draft; activate it when the prices are complete."
        >
          <NewPriceBookForm cemeteries={cemeteries.map((c) => ({ id: c.id, name: c.name }))} />
        </Panel>
      ) : null}
      <Panel
        title="VAT"
        description={
          settings.configured
            ? undefined
            : 'Not set up: no VAT is added to quotes until you configure it.'
        }
      >
        <PricingSettingsForm initial={settings} canManage={ctx.canManage} />
      </Panel>
      {ctx.canManage ? (
        <Panel
          title="Instalment fees"
          description="No fee or interest can be added to an instalment plan until your legal adviser's clearance is recorded."
        >
          <CreditClearanceForm
            cleared={credit?.credit_fees_cleared ?? false}
            reference={credit?.credit_fees_reference ?? null}
          />
        </Panel>
      ) : null}
    </div>
  );
}
