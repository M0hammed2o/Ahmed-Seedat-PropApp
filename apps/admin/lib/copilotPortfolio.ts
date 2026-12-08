import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { rand } from '@/lib/tenantAssistant/replies';
import { loadPortfolioStructure } from '@/lib/portfolioStructure';
import { normalizeName } from '@/lib/rentalScheduleImport/parser';

// Manager copilot answers for property groups, occupancy without a lease and imported schedules.
// Every read uses the caller's OWN session client, so RLS decides what is visible: a family member
// with selected-property access is answered about those properties only, and imported schedule
// figures are visible only to a principal or an all-properties manager (migration 234 policies).
// Historical figures are always labelled as historical and unverified, never as current balances.

export const PORTFOLIO_INTENTS = [
  'vacant_units',
  'lease_paperwork_pending',
  'occupancy_to_verify',
  'ownership_structure',
  'my_access',
  'historical_schedule',
] as const;
export type PortfolioIntent = (typeof PORTFOLIO_INTENTS)[number];

/** Rules-based routing; returns null when the question is not about these topics. */
export function routePortfolioIntent(raw: string): PortfolioIntent | null {
  const t = raw.toLowerCase();
  if (
    /(which|what) propert(y|ies) (am i|can i|do i)|authori[sz]ed to (view|see)|my access|(properties|what) (can|may) i see/.test(
      t,
    )
  )
    return 'my_access';
  if (
    /(rental schedule|imported schedule|historical|from the (import|schedule)|(january|february|march|april|may|june|july|august|september|october|november|december) (rental|schedule|charges?|electricity|water|balances?))|(electricity|water) (was |were )?(charged|billed) (in|during)/.test(
      t,
    )
  )
    return 'historical_schedule';
  if (
    /(lease (documentation|paperwork|documents?)|still (need|require)s? (a )?lease|without (a )?lease|no lease)/.test(
      t,
    )
  )
    return 'lease_paperwork_pending';
  if (
    /(awaiting verification|to verify|unverified|unconfirmed|need(s)? (to be )?(verified|confirmed))/.test(
      t,
    )
  )
    return 'occupancy_to_verify';
  if (/(vacant|empty|unlet|vacanc)/.test(t)) return 'vacant_units';
  if (
    /(belong(s)? to|owned by|who owns|ownership|owning entit|entities|(propert(y|ies)) (of|for) (the )?\w+ (trust|pty|company))/.test(
      t,
    )
  )
    return 'ownership_structure';
  return null;
}

export const PORTFOLIO_INTENT_HELP =
  'vacant_units = which units are vacant; lease_paperwork_pending = tenants in occupation whose lease documentation is ' +
  'still outstanding; occupancy_to_verify = occupancies imported or staged but not yet confirmed; ownership_structure = ' +
  'which properties belong to which owner, company or trust and the shares; my_access = which properties the manager ' +
  'is allowed to see; historical_schedule = figures from an imported historical rental schedule (rent, water, ' +
  'electricity, receipts, balances or credits for that month);';

const bullet = <T>(rows: T[], line: (r: T) => string, max = 15) =>
  [
    ...rows.slice(0, max).map((r) => `• ${line(r)}`),
    ...(rows.length > max ? [`• …and ${rows.length - max} more`] : []),
  ].join('\n');

type OccRow = {
  status: string;
  lease_paperwork: string;
  agreed_rent: number | null;
  tenants: { full_name: string } | null;
  properties: { nickname: string } | null;
  unit_occupancy_units: Array<{ released_at: string | null; units: { unit_label: string } | null }>;
};

async function occupancies(userClient: SupabaseClient, orgId: string, status: string) {
  const { data, error } = await userClient
    .from('unit_occupancies')
    .select(
      'status, lease_paperwork, agreed_rent, tenants(full_name), properties(nickname), unit_occupancy_units(released_at, units(unit_label))',
    )
    .eq('org_id', orgId)
    .eq('status', status)
    .limit(500);
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as OccRow[];
}
const unitsOf = (o: OccRow) =>
  o.unit_occupancy_units
    .filter((u) => u.released_at === null)
    .map((u) => u.units?.unit_label ?? '?')
    .join(' + ');

export async function answerPortfolioQuestion(
  userClient: SupabaseClient,
  orgId: string,
  intent: PortfolioIntent,
  text: string,
): Promise<string> {
  switch (intent) {
    case 'vacant_units': {
      const [{ data, error }, pending] = await Promise.all([
        userClient
          .from('units')
          .select('id, unit_label, market_rent, properties(nickname)')
          .eq('org_id', orgId)
          .eq('status', 'vacant')
          .order('unit_label')
          .limit(500),
        occupancies(userClient, orgId, 'pending_verification'),
      ]);
      if (error) throw new Error(error.message);
      const pendingLabels = new Set(
        pending.flatMap((o) =>
          o.unit_occupancy_units
            .filter((u) => u.released_at === null)
            .map((u) => `${o.properties?.nickname}|${u.units?.unit_label}`),
        ),
      );
      const rows = (
        (data ?? []) as unknown as Array<{
          unit_label: string;
          market_rent: number | null;
          properties: { nickname: string } | null;
        }>
      ).filter((u) => !pendingLabels.has(`${u.properties?.nickname}|${u.unit_label}`));
      const tail = pending.length
        ? `\n${pending.length} other unit record(s) have an imported occupancy awaiting verification and are not counted as vacant or occupied.`
        : '';
      if (rows.length === 0) return `No units are vacant on the properties you can see.${tail}`;
      return `${rows.length} vacant unit${rows.length === 1 ? '' : 's'} on the properties you can see:\n${bullet(rows, (u) => `${u.properties?.nickname ?? 'Property'} — ${u.unit_label}${u.market_rent ? ` (asking ${rand(Number(u.market_rent))})` : ''}`)}${tail}`;
    }
    case 'lease_paperwork_pending': {
      const rows = (await occupancies(userClient, orgId, 'occupied')).filter(
        (o) => o.lease_paperwork === 'pending',
      );
      if (rows.length === 0)
        return 'No tenant in occupation is waiting for lease documentation on the properties you can see.';
      return `${rows.length} tenant${rows.length === 1 ? ' is' : 's are'} in occupation with lease documentation still pending:\n${bullet(rows, (o) => `${o.tenants?.full_name ?? 'Tenant'} — ${o.properties?.nickname ?? 'Property'} ${unitsOf(o)}`)}`;
    }
    case 'occupancy_to_verify': {
      const rows = await occupancies(userClient, orgId, 'pending_verification');
      if (rows.length === 0)
        return 'No occupancies are awaiting verification on the properties you can see.';
      return `${rows.length} occupanc${rows.length === 1 ? 'y is' : 'ies are'} awaiting verification (imported or staged, not yet confirmed as current):\n${bullet(rows, (o) => `${o.tenants?.full_name ?? 'Tenant'} — ${o.properties?.nickname ?? 'Property'} ${unitsOf(o)}`)}`;
    }
    case 'ownership_structure': {
      const s = await loadPortfolioStructure(userClient, orgId);
      if (s.entities.length === 0)
        return 'No ownership entities are linked to the properties you can see yet.';
      const q = ` ${normalizeName(text)} `;
      const named = s.entities.filter((e) =>
        normalizeName(e.name)
          .split(' ')
          .filter(
            (tok) =>
              tok.length > 3 &&
              !['trust', 'family', 'property', 'properties', 'company'].includes(tok),
          )
          .some((tok) => q.includes(` ${tok} `)),
      );
      const shown = named.length ? named : s.entities;
      const lines = shown.map(
        (e) => `${e.name}: ${e.properties.map((p) => `${p.nickname} (${p.pct}%)`).join(', ')}`,
      );
      const extra = s.group.propertiesWithoutOwner
        ? `\n${s.group.propertiesWithoutOwner} visible propert${s.group.propertiesWithoutOwner === 1 ? 'y has' : 'ies have'} no owner recorded.`
        : '';
      return `Ownership on the properties you can see (recorded shares; shares do not grant access):\n${bullet(lines, (l) => l)}${extra}`;
    }
    case 'my_access': {
      const { data, error } = await userClient
        .from('properties')
        .select('nickname')
        .eq('org_id', orgId)
        .neq('status', 'archived')
        .order('nickname')
        .limit(500);
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as Array<{ nickname: string }>;
      if (rows.length === 0)
        return 'You do not have access to any property in this organisation yet.';
      return `You can see ${rows.length} propert${rows.length === 1 ? 'y' : 'ies'}:\n${bullet(rows, (r) => r.nickname, 50)}`;
    }
    case 'historical_schedule': {
      const { data: imp } = await userClient
        .from('rental_schedule_imports')
        .select('id, schedule_title, period_month, status, summary')
        .eq('org_id', orgId)
        .neq('status', 'reverted')
        .order('period_month', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!imp) return 'There is no imported rental schedule you are allowed to see.';
      const t = ((imp.summary as { recalculatedTotals?: Record<string, string | null> })
        ?.recalculatedTotals ?? {}) as Record<string, string | null>;
      const n = (k: string) => rand(Number(t[k] ?? 0));
      const { data: rows } = await userClient
        .from('rental_schedule_import_rows')
        .select('raw_name, amounts, record_class')
        .eq('import_id', imp.id)
        .eq('record_class', 'tenant')
        .limit(2000);
      const balances = (
        (rows ?? []) as Array<{
          raw_name: string | null;
          amounts: Record<string, { calculated?: string }>;
        }>
      )
        .map((r) => ({
          name: r.raw_name ?? 'Tenant',
          bal: Number(r.amounts.outstandingBalance?.calculated ?? 0),
        }))
        .filter((r) => Math.abs(r.bal) >= 0.05);
      const owing = balances.filter((r) => r.bal > 0).sort((a, b) => b.bal - a.bal);
      const credit = balances.filter((r) => r.bal < 0).sort((a, b) => a.bal - b.bal);
      const month = String(imp.period_month).slice(0, 7);
      return [
        `From the imported schedule "${imp.schedule_title ?? 'rental schedule'}" (figures for ${month}; historical and unverified — not current balances):`,
        `Basic rent ${n('basicRent')}, rental incl. VAT ${n('totalRental')} (recalculated), water ${n('water')}, electricity ${n('electricity')}, other expenses ${n('otherExpenses')}, receipts ${n('receipt')}.`,
        `Recalculated outstanding at the end of ${month}: ${n('outstandingBalance')}.`,
        owing.length
          ? `Balances owing per that schedule:\n${bullet(owing, (r) => `${r.name} ${rand(r.bal)}`, 10)}`
          : '',
        credit.length
          ? `Credits per that schedule (kept as credits):\n${bullet(credit, (r) => `${r.name} ${rand(r.bal)}`, 10)}`
          : '',
        imp.status === 'staged' ? 'This schedule has been checked but not yet imported.' : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
  }
}
