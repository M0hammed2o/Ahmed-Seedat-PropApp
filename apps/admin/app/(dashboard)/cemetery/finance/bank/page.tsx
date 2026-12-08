import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  BankAccountForm,
  BankLineActions,
  StatementUploadForm,
} from '@/components/cemetery/finance/BankForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { formatDate, formatZar } from '@/lib/cemetery/terms';

export const dynamic = 'force-dynamic';

/** GET /cemetery/finance/bank — bank statement import and reconciliation (migration 196): import an export from
 * online banking, review suggested matches, confirm payments (statement line as evidence) or ignore lines. */
export default async function CemeteryBankPage() {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const supabase = await getServerSupabaseClient();
  const [{ data: accounts }, { data: lines }, { data: imports }, { data: holders }] =
    await Promise.all([
      supabase
        .from('cemetery_bank_accounts')
        .select('id, label, bank, account_last4, active')
        .order('label'),
      supabase
        .from('cemetery_bank_transactions')
        .select(
          'id, tx_date, amount, description, reference, status, suggested_purchaser_id, suggestion_rule',
        )
        .eq('status', 'unmatched')
        .order('tx_date')
        .limit(300),
      supabase
        .from('cemetery_bank_imports')
        .select('id, file_name, rows_total, rows_new, period_from, period_to, created_at')
        .order('created_at', { ascending: false })
        .limit(10),
      supabase
        .from('cemetery_purchasers')
        .select('id, full_name')
        .is('archived_at', null)
        .order('full_name'),
    ]);
  const holderList = (holders ?? []) as { id: string; full_name: string }[];
  const name = new Map(holderList.map((h) => [h.id, h.full_name]));

  return (
    <div className="space-y-5 animate-rise">
      <div>
        <Link href="/cemetery/finance" className="text-xs text-muted-foreground hover:underline">
          ← Cemetery finance
        </Link>
        <PageHeader
          title="Bank reconciliation"
          subtitle="Import the statement exported from online banking (FNB CSV or OFX). Suggested matches use the payer's reference; nothing is recorded as paid until you confirm it."
        />
      </div>
      {ctx.canRecordPayments ? (
        <Panel title="Import a statement">
          <StatementUploadForm
            accounts={((accounts ?? []) as { id: string; label: string; active: boolean }[]).filter(
              (a) => a.active,
            )}
          />
        </Panel>
      ) : null}
      <Panel title={`Lines to reconcile (${(lines ?? []).length})`} bodyClassName="p-0">
        {(lines ?? []).length === 0 ? (
          <p className="px-5 py-5 text-sm text-muted-foreground">Nothing to reconcile.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {(lines ?? []).map((l) => (
              <li key={l.id} className="space-y-2 px-5 py-3">
                <div className="flex flex-wrap justify-between gap-2">
                  <span>
                    {formatDate(l.tx_date)} · {l.description}
                    {l.reference ? (
                      <span className="text-muted-foreground"> · ref {l.reference}</span>
                    ) : null}
                  </span>
                  <span
                    className={`tabular font-semibold ${Number(l.amount) < 0 ? 'text-destructive' : ''}`}
                  >
                    {formatZar(Number(l.amount), { cents: true })}
                  </span>
                </div>
                {l.suggested_purchaser_id ? (
                  <p className="text-xs text-muted-foreground">
                    Suggested: {name.get(l.suggested_purchaser_id) ?? '—'} (from the{' '}
                    {String(l.suggestion_rule).replace('_', ' ')})
                  </p>
                ) : null}
                {ctx.canRecordPayments ? (
                  <BankLineActions
                    txId={l.id}
                    amount={Number(l.amount)}
                    suggestedPurchaserId={l.suggested_purchaser_id}
                    holders={holderList}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <Panel title="Bank accounts and recent imports">
        <ul className="mb-3 text-sm">
          {(accounts ?? []).map((a) => (
            <li key={a.id}>
              {a.label} · {String(a.bank).toUpperCase()}
              {a.account_last4 ? ` · ••••${a.account_last4}` : ''}
              {a.active ? '' : ' (inactive)'}
            </li>
          ))}
        </ul>
        <ul className="mb-4 text-xs text-muted-foreground">
          {(imports ?? []).map((i) => (
            <li key={i.id}>
              {i.file_name} ·{' '}
              {i.period_from ? `${formatDate(i.period_from)}–${formatDate(i.period_to)}` : ''} ·{' '}
              {i.rows_new} new of {i.rows_total}
            </li>
          ))}
        </ul>
        {ctx.canManage ? <BankAccountForm /> : null}
      </Panel>
    </div>
  );
}
