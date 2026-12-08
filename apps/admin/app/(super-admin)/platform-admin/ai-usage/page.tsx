import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { AiBudgetEditor } from '@/components/platform-admin/AiBudgetEditor';
import { getAdminSessionWithoutMfaCheck } from '@/lib/auth';
import { ADMIN_DEMO_MODE } from '@/lib/demoMode';
import { getServiceRoleClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

interface OverviewRow {
  org_id: string;
  org_name: string;
  enabled: boolean | null;
  monthly_allowance_zar: number | null;
  hard_limit_zar: number | null;
  spent_zar: number;
  percent: number | null;
  calls: number;
  blocked: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  top_feature: string | null;
}

const zar = (n: number | null | undefined) =>
  n == null
    ? '—'
    : `R${Number(n).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** GET /platform-admin/ai-usage — AI usage and estimated cost per organisation this month, allowances and limits
 * (migration 204). Behind the platform-admin AAL2 gate; read through the service role. */
export default async function AiUsagePage() {
  const session = await getAdminSessionWithoutMfaCheck();
  if (!session) notFound();
  const svc = ADMIN_DEMO_MODE ? null : getServiceRoleClient();
  const [overview, prices, settings, orgs] = svc
    ? await Promise.all([
        svc.rpc('ai_usage_overview'),
        svc.from('ai_model_prices').select('*').order('model'),
        svc.from('ai_cost_settings').select('usd_to_zar, rate_source').maybeSingle(),
        svc.from('organizations').select('id, legal_name, trading_name').order('legal_name'),
      ])
    : [{ data: [] }, { data: [] }, { data: null }, { data: [] }];
  const rows = (overview.data ?? []) as OverviewRow[];
  const totalSpent = rows.reduce((a, r) => a + Number(r.spent_zar), 0);
  const { data: budgets } = svc
    ? await svc.from('ai_org_budgets').select('*')
    : { data: [] as Record<string, unknown>[] };

  return (
    <div>
      <PageHeader
        title="AI usage"
        subtitle={`This month (South African time): ${zar(totalSpent)} estimated model cost across ${rows.length} organisation${rows.length === 1 ? '' : 's'}. Exchange rate ${settings.data ? `R${settings.data.usd_to_zar}/US$ (${settings.data.rate_source})` : 'not set'}.`}
      />
      <div className="mt-6 overflow-x-auto rounded-lg border border-light-border bg-light-surfaceRaised dark:border-dark-border dark:bg-dark-surfaceRaised">
        <table className="w-full text-left text-xs" data-testid="ai-usage-table">
          <thead className="text-light-textMuted dark:text-dark-textMuted">
            <tr>
              <th className="px-4 py-2 font-medium">Organisation</th>
              <th className="py-2 pr-3 text-right font-medium">Spent</th>
              <th className="py-2 pr-3 text-right font-medium">Allowance</th>
              <th className="py-2 pr-3 text-right font-medium">Hard limit</th>
              <th className="py-2 pr-3 text-right font-medium">Used</th>
              <th className="py-2 pr-3 text-right font-medium">Calls</th>
              <th className="py-2 pr-3 text-right font-medium">Refused</th>
              <th className="py-2 pr-4 text-right font-medium">Tokens in / out / cached</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-4 text-light-textMuted dark:text-dark-textMuted">
                  No AI budgets or usage yet. Organisations without a budget cannot use AI.
                </td>
              </tr>
            ) : (
              rows.map((r) => (
                <tr key={r.org_id} className="border-t border-light-border dark:border-dark-border">
                  <td className="px-4 py-2">
                    {r.org_name}
                    {r.enabled === false ? ' (switched off)' : ''}
                  </td>
                  <td className="py-2 pr-3 text-right">{zar(r.spent_zar)}</td>
                  <td className="py-2 pr-3 text-right">{zar(r.monthly_allowance_zar)}</td>
                  <td className="py-2 pr-3 text-right">{zar(r.hard_limit_zar)}</td>
                  <td className="py-2 pr-3 text-right">
                    {r.percent == null ? '—' : `${r.percent}%`}
                  </td>
                  <td className="py-2 pr-3 text-right">{r.calls}</td>
                  <td className="py-2 pr-3 text-right">{r.blocked}</td>
                  <td className="py-2 pr-4 text-right">
                    {Number(r.input_tokens).toLocaleString('en-ZA')} /{' '}
                    {Number(r.output_tokens).toLocaleString('en-ZA')} /{' '}
                    {Number(r.cache_read_tokens).toLocaleString('en-ZA')}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <h2 className="mt-8 text-sm font-medium">Allowances and limits</h2>
      <p className="mt-1 text-xs text-light-textMuted dark:text-dark-textMuted">
        The allowance is NextGen&apos;s fair-use budget for model cost, set separately from the
        subscription price. Alerts at 80% and 100%; calls stop at the hard limit (or at the
        allowance when no hard limit is set).
      </p>
      <AiBudgetEditor
        orgs={(orgs.data ?? []).map((o) => ({
          id: o.id as string,
          name: (o.trading_name as string) || (o.legal_name as string),
        }))}
        budgets={(budgets ?? []) as Record<string, unknown>[]}
      />

      <h2 className="mt-8 text-sm font-medium">Model prices (US$ per million tokens)</h2>
      <div className="mt-2 overflow-x-auto rounded-lg border border-light-border dark:border-dark-border">
        <table className="w-full text-left text-xs">
          <thead className="text-light-textMuted dark:text-dark-textMuted">
            <tr>
              <th className="px-4 py-2 font-medium">Model</th>
              <th className="py-2 pr-3 text-right font-medium">Input</th>
              <th className="py-2 pr-3 text-right font-medium">Output</th>
              <th className="py-2 pr-3 text-right font-medium">Cache read</th>
              <th className="py-2 pr-3 text-right font-medium">Cache write</th>
              <th className="py-2 pr-4 font-medium">Source</th>
            </tr>
          </thead>
          <tbody>
            {(prices.data ?? []).map((p: Record<string, unknown>) => (
              <tr
                key={p.model as string}
                className="border-t border-light-border dark:border-dark-border"
              >
                <td className="px-4 py-2">{p.model as string}</td>
                <td className="py-2 pr-3 text-right">{String(p.input_usd_per_mtok)}</td>
                <td className="py-2 pr-3 text-right">{String(p.output_usd_per_mtok)}</td>
                <td className="py-2 pr-3 text-right">{String(p.cache_read_usd_per_mtok)}</td>
                <td className="py-2 pr-3 text-right">{String(p.cache_write_usd_per_mtok)}</td>
                <td className="py-2 pr-4">{p.source as string}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
