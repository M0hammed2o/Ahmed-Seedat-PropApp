import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  ApproveTemplate,
  RightsRulesForm,
  TemplateForm,
} from '@/components/cemetery/documents/DocumentForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { formatDate } from '@/lib/cemetery/terms';

export const dynamic = 'force-dynamic';

/** GET /cemetery/documents — issued burial-rights documents (every cemetery role, each linked to its sale and grave),
 * plus, for managers, the templates (draft → approved with a reference) and the organisation's rules for final
 * documents. */
export default async function CemeteryDocumentSettingsPage() {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const supabase = await getServerSupabaseClient();
  const [{ data: templates }, { data: rules }, { data: issued, error: issuedError }] =
    await Promise.all([
      supabase
        .from('cemetery_document_templates')
        .select('id, kind, title, body, version, status, approval_reference, approved_at')
        .order('kind')
        .order('version', { ascending: false }),
      supabase.from('cemetery_rights_rules').select('*').eq('org_id', ctx.orgId).maybeSingle(),
      supabase
        .from('cemetery_rights_documents')
        .select(
          'id, kind, number, status, issued_at, sale_id, cemetery_sales(sale_number, site_id, cemetery_sites(reference), holder:cemetery_purchasers!cemetery_sales_holder_fk(id, full_name))',
        )
        .order('issued_at', { ascending: false })
        .limit(100),
    ]);
  if (issuedError) throw new Error(`Failed to load rights documents: ${issuedError.message}`);
  type Issued = {
    id: string;
    kind: string;
    number: string;
    status: string;
    issued_at: string;
    sale_id: string;
    cemetery_sales: {
      sale_number: string;
      site_id: string;
      cemetery_sites: { reference: string } | null;
      holder: { id: string; full_name: string } | null;
    } | null;
  };

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Burial-rights documents"
        subtitle="Wording comes from your attorney; final documents follow your confirmed rules. A grant of burial rights is not a registered land title deed."
      />
      <Panel title="Issued documents" bodyClassName="p-0">
        {((issued ?? []) as unknown as Issued[]).length === 0 ? (
          <p className="px-5 py-6 text-sm text-muted-foreground">
            None issued yet. Documents are issued from a sale's page.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {((issued ?? []) as unknown as Issued[]).map((d) => (
              <li
                key={d.id}
                className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-sm"
              >
                <span>
                  <a
                    href={`/api/v1/cemetery/rights-documents/${d.id}`}
                    className="font-medium text-primary hover:underline"
                  >
                    {d.number}
                  </a>{' '}
                  <span className="text-xs text-muted-foreground">
                    {d.kind === 'final' ? 'Final' : 'Provisional'} · {formatDate(d.issued_at)}
                    {d.status !== 'issued' ? ` · ${d.status}` : ''}
                  </span>
                </span>
                <span className="flex flex-wrap gap-3 text-xs">
                  <Link
                    href={`/cemetery/sales/${d.sale_id}`}
                    className="text-primary hover:underline"
                  >
                    Sale {d.cemetery_sales?.sale_number}
                  </Link>
                  {d.cemetery_sales?.cemetery_sites ? (
                    <Link
                      href={`/cemetery/sites/${d.cemetery_sales.site_id}`}
                      className="text-primary hover:underline"
                    >
                      Grave {d.cemetery_sales.cemetery_sites.reference}
                    </Link>
                  ) : null}
                  {d.cemetery_sales?.holder ? (
                    <Link
                      href={`/cemetery/purchasers/${d.cemetery_sales.holder.id}`}
                      className="text-primary hover:underline"
                    >
                      {d.cemetery_sales.holder.full_name}
                    </Link>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      {ctx.canManage ? (
        <>
          <Panel
            title="Rules for final documents"
            description={
              rules?.confirmed_at
                ? `Confirmed ${formatDate(String(rules.confirmed_at).slice(0, 10))}`
                : 'Not confirmed: only provisional documents can be issued.'
            }
          >
            <RightsRulesForm
              initial={{
                fullPayment: rules?.final_requires_full_payment ?? true,
                documents: (rules?.final_required_documents as string[] | undefined) ?? [],
                burial: rules?.final_requires_burial ?? false,
                confirmed: Boolean(rules?.confirmed_at),
                reference: rules?.rules_reference ?? '',
              }}
            />
          </Panel>
          <Panel title="Templates">
            {(templates ?? []).length === 0 ? (
              <p className="text-sm text-muted-foreground">No templates yet.</p>
            ) : (
              <ul className="space-y-3 text-sm">
                {(templates ?? []).map((t) => (
                  <li key={t.id} className="rounded-lg border border-border p-3">
                    <p className="font-medium">
                      {t.kind === 'final_rights' ? 'Final' : 'Provisional'} · v{t.version} ·{' '}
                      {t.title} · <span className="font-semibold">{t.status}</span>
                    </p>
                    {t.approval_reference ? (
                      <p className="text-xs text-muted-foreground">
                        Approved: {t.approval_reference}
                      </p>
                    ) : null}
                    <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap text-xs text-muted-foreground">
                      {t.body}
                    </pre>
                    {t.status === 'draft' ? (
                      <div className="mt-2">
                        <ApproveTemplate templateId={t.id} />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4 border-t border-border pt-4">
              <TemplateForm />
            </div>
          </Panel>
        </>
      ) : null}
    </div>
  );
}
