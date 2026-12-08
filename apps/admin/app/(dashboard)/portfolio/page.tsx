import type { ReactNode } from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { formatSouthAfricanNumber } from '@propvault/utils';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { resolvePortalSession } from '@/lib/orgSession';
import { loadPortfolioStructure, type Totals } from '@/lib/portfolioStructure';
import { southAfricanToday, formatSouthAfricanDate } from '@/lib/southAfricanTime';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';

// Group overview: organisation (property group) -> ownership entity -> property -> unit.
// Current operational figures only (active leases + confirmed occupancies). Historical figures from
// imported rental schedules are listed separately and labelled as such. Everything is read with the
// caller's own session, so members limited to selected properties see only those properties.

type SearchParams = { searchParams: Promise<{ owner?: string }> };

const rand = (c: number) =>
  `R ${formatSouthAfricanNumber(c / 100, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const OWNER_TYPE: Record<string, string> = {
  individual: 'Individual',
  company: 'Company',
  trust: 'Trust',
};

export default async function PortfolioOverviewPage({ searchParams }: SearchParams) {
  const session = await resolvePortalSession();
  if (!session) redirect('/login');
  const activeOrg = session.organizations.find((m) => m.status === 'active');
  if (!activeOrg) redirect('/onboarding/create-organization');
  const { owner } = await searchParams;

  const supabase = await getServerSupabaseClient();
  const [structure, { data: org }, { data: imports }] = await Promise.all([
    loadPortfolioStructure(supabase, activeOrg.orgId),
    supabase
      .from('organizations')
      .select('legal_name, trading_name')
      .eq('id', activeOrg.orgId)
      .maybeSingle(),
    supabase
      .from('rental_schedule_imports')
      .select('id, file_name, schedule_title, period_month, committed_at, summary')
      .eq('org_id', activeOrg.orgId)
      .eq('status', 'committed')
      .order('period_month', { ascending: false })
      .limit(5),
  ]);

  const entity = owner ? structure.entities.find((e) => e.ownerId === owner) : undefined;
  const shownProperties = entity
    ? structure.properties.filter((p) =>
        entity.properties.some((x) => x.propertyId === p.propertyId),
      )
    : structure.properties;
  const totals: Totals = entity ? entity.full : structure.group;
  const today = southAfricanToday();

  return (
    <div className="space-y-6 animate-rise">
      <PageHeader
        title={`Group overview${org ? ` — ${org.trading_name || org.legal_name}` : ''}`}
        subtitle={`Current position on ${formatSouthAfricanDate(today)}: active leases and confirmed occupancies. Historical imported figures are shown separately below.`}
      />

      <nav className="flex flex-wrap gap-2 text-xs" aria-label="Filter by ownership entity">
        <FilterChip href="/portfolio" active={!entity}>
          Whole group
        </FilterChip>
        {structure.entities.map((e) => (
          <FilterChip
            key={e.ownerId}
            href={`/portfolio?owner=${e.ownerId}`}
            active={entity?.ownerId === e.ownerId}
          >
            {e.name} <span className="opacity-60">· {OWNER_TYPE[e.ownerType] ?? e.ownerType}</span>
          </FilterChip>
        ))}
      </nav>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        <Kpi label="Properties" value={String(totals.properties)} />
        <Kpi label="Units" value={String(totals.units)} />
        <Kpi
          label="Occupied"
          value={`${totals.occupied}${totals.occupancyRatePct === null ? '' : ` (${totals.occupancyRatePct}%)`}`}
        />
        <Kpi label="Vacant" value={String(totals.vacant)} />
        <Kpi
          label="Awaiting verification"
          value={String(totals.awaitingVerification)}
          hint="Imported or staged occupancy not yet confirmed"
        />
        <Kpi label="Lease paperwork pending" value={String(totals.pendingLeasePaperwork)} />
        <Kpi label="Under maintenance" value={String(totals.maintenance)} />
        <Kpi
          label="Expected monthly rent"
          value={rand(totals.expectedMonthlyRentCents)}
          hint="Full value of the properties shown, as recorded (VAT per record)"
        />
        <Kpi
          label="Deposits recorded"
          value={rand(totals.depositsRecordedCents)}
          hint="Lease deposits plus declared deposits on occupancies"
        />
        {entity ? (
          <Kpi
            label="Attributed rent (ownership share)"
            value={rand(entity.attributed.expectedMonthlyRentCents)}
            hint="Each property's expected rent x this entity's recorded percentage"
          />
        ) : (
          <Kpi
            label="Shared properties"
            value={String(structure.group.sharedProperties)}
            hint="Counted once in group totals"
          />
        )}
      </div>

      {!entity &&
      (structure.group.propertiesWithoutOwner > 0 ||
        structure.group.propertiesNotFullyAllocated > 0) ? (
        <Panel title="Needs attention" bodyClassName="p-4 text-sm space-y-1">
          {structure.group.propertiesWithoutOwner > 0 ? (
            <p>
              {structure.group.propertiesWithoutOwner} propert
              {structure.group.propertiesWithoutOwner === 1 ? 'y has' : 'ies have'} no ownership
              entity recorded.
            </p>
          ) : null}
          {structure.group.propertiesNotFullyAllocated > 0 ? (
            <p>
              {structure.group.propertiesNotFullyAllocated} propert
              {structure.group.propertiesNotFullyAllocated === 1 ? 'y has' : 'ies have'} recorded
              shares below 100% (for example an unconfirmed co-owner). Shares are never assumed.
            </p>
          ) : null}
        </Panel>
      ) : null}

      <Panel
        title={entity ? `Properties held by ${entity.name}` : 'Properties'}
        bodyClassName="p-0"
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs">
            <thead className="text-light-textMuted dark:text-dark-textMuted">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Property</th>
                <th className="px-3 py-2 text-left font-medium">Ownership</th>
                <th className="px-3 py-2 text-right font-medium">Units</th>
                <th className="px-3 py-2 text-right font-medium">Occupied</th>
                <th className="px-3 py-2 text-right font-medium">Vacant</th>
                <th className="px-3 py-2 text-right font-medium">To verify</th>
                <th className="px-3 py-2 text-right font-medium">Paperwork pending</th>
                <th className="px-3 py-2 text-right font-medium">Expected rent</th>
              </tr>
            </thead>
            <tbody>
              {shownProperties.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="px-3 py-6 text-center text-light-textMuted dark:text-dark-textMuted"
                  >
                    No properties to show.
                  </td>
                </tr>
              ) : (
                shownProperties.map((p) => (
                  <tr
                    key={p.propertyId}
                    className="border-t border-light-border dark:border-dark-border"
                  >
                    <td className="px-3 py-2">
                      <Link
                        href={`/properties/${p.propertyId}`}
                        className="font-medium text-light-accent hover:underline dark:text-dark-accent"
                      >
                        {p.nickname}
                      </Link>
                    </td>
                    <td className="px-3 py-2">
                      {p.owners.length === 0 ? (
                        <span className="text-light-statusNeedsReview dark:text-dark-statusNeedsReview">
                          Not recorded
                        </span>
                      ) : (
                        p.owners.map((o) => `${o.name} ${o.pct}%`).join(' · ')
                      )}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.units}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.occupied}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.vacant}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.awaitingVerification}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.pendingLeasePaperwork}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {rand(p.expectedMonthlyRentCents)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Panel>

      {imports && imports.length > 0 ? (
        <Panel
          title="Historical imported figures"
          description="Taken from imported rental schedules for the month shown. Unverified historical evidence, not current balances."
          bodyClassName="p-4"
        >
          <ul className="space-y-2 text-xs">
            {imports.map((i) => {
              const t =
                (i.summary as { recalculatedTotals?: Record<string, string | null> } | null)
                  ?.recalculatedTotals ?? {};
              const n = (k: string) =>
                t[k] == null
                  ? '—'
                  : `R ${formatSouthAfricanNumber(Number(t[k]), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
              return (
                <li key={i.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <span className="font-medium">{i.schedule_title ?? i.file_name}</span> · figures
                    for {String(i.period_month).slice(0, 7)}
                  </span>
                  <span className="text-light-textMuted dark:text-dark-textMuted">
                    basic rent {n('basicRent')} · receipts {n('receipt')} · recalculated outstanding{' '}
                    {n('outstandingBalance')}
                  </span>
                </li>
              );
            })}
          </ul>
          <Link
            href="/imports/rental-schedule"
            className="mt-3 inline-block text-xs text-light-accent hover:underline dark:text-dark-accent"
          >
            Open imports and reconciliation →
          </Link>
        </Panel>
      ) : null}
    </div>
  );
}

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-light-border p-3 dark:border-dark-border" title={hint}>
      <p className="text-[11px] uppercase tracking-wide text-light-textMuted dark:text-dark-textMuted">
        {label}
      </p>
      <p className="mt-1 text-lg font-semibold tabular-nums text-light-textPrimary dark:text-dark-textPrimary">
        {value}
      </p>
    </div>
  );
}

function FilterChip({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={`rounded-full border px-3 py-1 ${active ? 'border-light-accent bg-light-accent/10 text-light-accent dark:border-dark-accent dark:text-dark-accent' : 'border-light-border dark:border-dark-border'}`}
    >
      {children}
    </Link>
  );
}
