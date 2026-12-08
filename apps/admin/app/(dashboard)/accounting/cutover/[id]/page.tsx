import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { resolvePortalSession } from '@/lib/orgSession';
import { PageHeader } from '@/components/ui/PageHeader';
import {
  CutoverDetailClient,
  type CutoverLineView,
  type CutoverPreview,
  type TenancyOption,
} from '@/components/accounting/CutoverDetailClient';
import { UUID_RE } from '@/lib/rentalScheduleImport/http';

type Params = { params: Promise<{ id: string }> };

export default async function AccountingCutoverDetailPage({ params }: Params) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const session = await resolvePortalSession();
  if (!session) redirect('/login');
  const supabase = await getServerSupabaseClient();
  const { data: cutover } = await supabase
    .from('accounting_cutovers')
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (!cutover) notFound(); // RLS: invisible unless the caller may manage cutovers for its organisation
  const orgId = cutover.org_id as string;
  const [{ data: lineRows }, preview, { data: links }] = await Promise.all([
    supabase
      .from('accounting_cutover_lines')
      .select('*, tenants(full_name)')
      .eq('cutover_id', id)
      .order('line_no'),
    supabase.rpc('accounting_cutover_preview', { p_cutover_id: id }),
    supabase
      .from('lease_tenants')
      .select(
        'tenant_id, lease_id, tenants!inner(full_name, org_id), leases!inner(status, agreement_basis, rent_amount, units(unit_label, properties(nickname)))',
      )
      .eq('tenants.org_id', orgId)
      .in('leases.status', ['active', 'expired', 'terminated'])
      .limit(2000),
  ]);
  if (preview.error || !preview.data) throw new Error('Could not build the cutover preview.');

  const lines: CutoverLineView[] = (lineRows ?? []).map((l) => ({
    lineNo: l.line_no as number,
    kind: l.kind,
    category: l.category,
    tenantId: l.tenant_id,
    leaseId: l.lease_id,
    propertyId: l.property_id,
    amount: Number(l.amount),
    description: l.description,
    sourceReference: l.source_reference,
    evidenceDate: l.evidence_date,
    status: l.status,
    exclusionReason: l.exclusion_reason,
    tenantName: (l.tenants as { full_name: string } | null)?.full_name ?? null,
    posted: Boolean(l.journal_entry_id),
    creditApplied: Number(l.credit_applied ?? 0),
  }));
  const tenancies: TenancyOption[] = (
    (links ?? []) as unknown as Array<{
      tenant_id: string;
      lease_id: string;
      tenants: { full_name: string } | null;
      leases: {
        status: string;
        agreement_basis: string | null;
        units: { unit_label: string; properties: { nickname: string } | null } | null;
      } | null;
    }>
  )
    .map((r) => ({
      tenantId: r.tenant_id,
      tenantName: r.tenants?.full_name ?? 'Tenant',
      leaseId: r.lease_id,
      label:
        `${r.leases?.units?.properties?.nickname ?? ''} ${r.leases?.units?.unit_label ?? ''}`.trim() +
        (r.leases?.agreement_basis === 'unsigned_agreement' ? ' (rental agreement)' : '') +
        (r.leases?.status !== 'active' ? ` (${r.leases?.status})` : ''),
    }))
    .sort((a, b) => a.tenantName.localeCompare(b.tenantName));

  return (
    <div className="space-y-6 animate-rise">
      <div>
        <Link
          href="/accounting/cutover"
          className="text-xs text-light-textSecondary hover:underline dark:text-dark-textSecondary"
        >
          ← Opening balances
        </Link>
        <div className="mt-2">
          <PageHeader title="Opening balances cutover" />
        </div>
      </div>
      <CutoverDetailClient
        orgId={orgId}
        cutoverId={id}
        label={cutover.label as string}
        hasImport={Boolean(cutover.import_id)}
        lines={lines}
        preview={preview.data as CutoverPreview}
        tenancies={tenancies}
      />
    </div>
  );
}
