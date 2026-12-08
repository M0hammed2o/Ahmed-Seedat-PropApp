import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { canWriteUtilities } from '@/lib/smartUtility/http';
import { createDisputeDraft } from './disputes';
import { formatRand, randToCentsExact } from './engine';

// Municipal questions for the manager copilot (migration 223). Every figure comes from STORED
// records read with the signed-in user's own client (RLS: org role + selected-property access),
// i.e. confirmed statements and the deterministic engine's findings. The model never computes or
// states a balance. Confirmed credit and estimates are always reported separately and labelled.

export const MUNICIPAL_INTENTS = [
  'municipal_credit',
  'municipal_overpaid',
  'municipal_unusual',
  'municipal_unallocated',
  'municipal_carried_forward',
  'municipal_evidence',
  'municipal_dispute',
] as const;
export type MunicipalIntent = (typeof MUNICIPAL_INTENTS)[number];

const MUNICIPAL_CONTEXT =
  /(municipal|municipality|council|water|electricity|utilit|rates account|statement)/;

export function routeMunicipalIntent(raw: string): MunicipalIntent | null {
  const t = raw.toLowerCase();
  if (
    /(prepare|draft|write|raise|lodge).*(dispute|query|complaint)|dispute (this|the|my) .*(bill|account|charge)/.test(
      t,
    )
  )
    return MUNICIPAL_CONTEXT.test(t) || /bill/.test(t) ? 'municipal_dispute' : null;
  if (
    /(evidence|proof|how (did|was) (you|it) (work|calculat)|show me why)/.test(t) &&
    /(overcharg|bill|finding|municipal|water|electricity|charge)/.test(t)
  )
    return 'municipal_evidence';
  if (/(carried|brought|carry) forward/.test(t) && /(credit|balance)/.test(t))
    return 'municipal_carried_forward';
  if (
    /(unallocated|not allocat|didn'?t allocat|did not allocat|never allocat|missing payment|payments? (that )?(the )?(municipality|council) (did not|didn'?t)|payments? (missing|not (shown|reflected)))/.test(
      t,
    )
  )
    return 'municipal_unallocated';
  if (/overpa(id|y|ying)|paid too much/.test(t) && MUNICIPAL_CONTEXT.test(t))
    return 'municipal_overpaid';
  if (
    /(unusual|high|strange|abnormal|odd|spike|excess)/.test(t) &&
    /(utility|utilities|water|electricity|municipal).*(charge|bill|usage|consumption)|(charge|bill|usage|consumption).*(utility|utilities|water|electricity|municipal)/.test(
      t,
    )
  )
    return 'municipal_unusual';
  if (/credit/.test(t) && MUNICIPAL_CONTEXT.test(t)) return 'municipal_credit';
  return null;
}

interface FindingRow {
  id: string;
  account_id: string;
  property_id: string;
  finding_type: string;
  classification: string;
  certainty: string;
  service: string | null;
  amount: string | null;
  title: string;
  explanation: string;
  recommended_action: string;
  calculation: Record<string, unknown>;
  evidence: {
    statementIds?: string[];
    paymentIds?: string[];
    readings?: { at: string; value: number }[];
  };
  status: string;
}

const money = (v: string | null) => (v === null ? '—' : formatRand(randToCentsExact(v)));
const CERTAINTY: Record<string, string> = {
  confirmed: 'confirmed',
  likely: 'likely',
  possible: 'possible',
};

/** Properties named in the question (only ones the user can see). */
async function namedProperties(sb: SupabaseClient, orgId: string, text: string) {
  const { data } = await sb
    .from('properties')
    .select('id, nickname')
    .eq('org_id', orgId)
    .neq('status', 'archived')
    .limit(500);
  const t = text.toLowerCase();
  return ((data ?? []) as { id: string; nickname: string | null }[]).filter(
    (p) => p.nickname && p.nickname.trim().length >= 3 && t.includes(p.nickname.toLowerCase()),
  );
}

async function scope(sb: SupabaseClient, orgId: string, text: string) {
  const named = await namedProperties(sb, orgId, text);
  const { data: accounts } = await sb
    .from('municipal_accounts')
    .select(
      'id, property_id, municipality_name, municipality_code, account_number_last4, properties(nickname)',
    )
    .eq('org_id', orgId)
    .eq('active', true);
  const all = (
    (accounts ?? []) as unknown as {
      id: string;
      property_id: string;
      municipality_name: string | null;
      municipality_code: string;
      account_number_last4: string;
      properties: { nickname: string | null } | null;
    }[]
  ).filter((a) => named.length === 0 || named.some((p) => p.id === a.property_id));
  const label = (a: (typeof all)[number]) =>
    `${a.properties?.nickname ?? 'Property'} (${a.municipality_name ?? a.municipality_code} ••••${a.account_number_last4})`;
  return { accounts: all, label, named };
}

async function openFindings(
  sb: SupabaseClient,
  accountIds: string[],
  filter: (f: FindingRow) => boolean,
) {
  if (accountIds.length === 0) return [];
  const { data, error } = await sb
    .from('municipal_findings')
    .select(
      'id, account_id, property_id, finding_type, classification, certainty, service, amount, title, explanation, recommended_action, calculation, evidence, status',
    )
    .in('account_id', accountIds)
    .in('status', ['open', 'investigating', 'disputed'])
    .order('amount', { ascending: false, nullsFirst: false })
    .limit(200);
  if (error) throw new Error(error.message);
  return ((data ?? []) as FindingRow[]).filter(filter);
}

const NO_ACCOUNTS =
  'No municipal accounts are set up for the properties you can see. Add one under the property → Utilities → Municipal accounts, then upload statements.';

export async function answerMunicipalQuestion(
  sb: SupabaseClient,
  input: { orgId: string; userId: string; intent: MunicipalIntent; text: string },
): Promise<{ replyText: string; disputeId?: string }> {
  const { accounts, label } = await scope(sb, input.orgId, input.text);
  if (accounts.length === 0) return { replyText: NO_ACCOUNTS };
  const ids = accounts.map((a) => a.id);
  const accountOf = (id: string) => accounts.find((a) => a.id === id)!;

  switch (input.intent) {
    case 'municipal_credit': {
      const credits = await openFindings(sb, ids, (f) => f.classification === 'confirmed_credit');
      const estimates = await openFindings(sb, ids, (f) =>
        ['unapplied_payment', 'refund_due'].includes(f.classification),
      );
      const lines: string[] = [];
      if (credits.length) {
        lines.push('Confirmed credit (shown on the municipality’s own confirmed statement):');
        for (const c of credits)
          lines.push(`• ${label(accountOf(c.account_id))}: ${money(c.amount)}`);
      } else lines.push('No confirmed municipal credit on the latest confirmed statements.');
      if (estimates.length) {
        lines.push(
          '',
          'Not yet confirmed — money that may become credit once the municipality applies it:',
        );
        for (const e of estimates.slice(0, 10))
          lines.push(`• ${label(accountOf(e.account_id))}: ${e.title} (${CERTAINTY[e.certainty]})`);
      }
      return { replyText: lines.join('\n') };
    }
    case 'municipal_overpaid': {
      const rows = await openFindings(sb, ids, (f) =>
        ['potential_overpayment', 'confirmed_credit', 'payment_missing'].includes(f.finding_type),
      );
      if (rows.length === 0)
        return {
          replyText:
            'No overpayment found: your recorded payments match the confirmed statements. (Only confirmed statements and payments you recorded are checked.)',
        };
      return {
        replyText:
          'What the records show:\n' +
          rows
            .slice(0, 10)
            .map(
              (r) =>
                `• ${label(accountOf(r.account_id))}: ${r.title} — ${r.classification === 'confirmed_credit' ? 'CONFIRMED by the statement' : `${CERTAINTY[r.certainty]}, not confirmed`}`,
            )
            .join('\n'),
      };
    }
    case 'municipal_unusual': {
      const rows = await openFindings(sb, ids, (f) =>
        [
          'excess_consumption',
          'consumption_mismatch',
          'possible_tariff_error',
          'duplicate_charge',
          'unexplained_difference',
          'statement_arithmetic',
        ].includes(f.finding_type),
      );
      if (rows.length === 0)
        return {
          replyText: 'No unusual municipal charges were found on the confirmed statements.',
        };
      const byProp = new Map<string, FindingRow[]>();
      for (const r of rows) byProp.set(r.account_id, [...(byProp.get(r.account_id) ?? []), r]);
      return {
        replyText:
          `Accounts with unusual charges (${byProp.size}):\n` +
          [...byProp]
            .map(
              ([acc, fs]) =>
                `• ${label(accountOf(acc))}: ${fs
                  .slice(0, 3)
                  .map((f) => `${f.title} (${CERTAINTY[f.certainty]})`)
                  .join('; ')}`,
            )
            .join('\n') +
          '\n\nThese are estimates or questions to investigate, not confirmed overcharges.',
      };
    }
    case 'municipal_unallocated': {
      const rows = await openFindings(sb, ids, (f) => f.finding_type === 'payment_missing');
      if (rows.length === 0)
        return {
          replyText:
            'Every payment you recorded appears on a confirmed municipal statement (payments made in the last few days are not checked yet).',
        };
      return {
        replyText:
          'Payments not shown on the municipal statements:\n' +
          rows.map((r) => `• ${label(accountOf(r.account_id))}: ${r.title}`).join('\n') +
          '\n\nSend the municipality the proof of payment; you can prepare a dispute from the Municipal reconciliation screen.',
      };
    }
    case 'municipal_carried_forward': {
      const { data } = await sb
        .from('municipal_statements')
        .select('account_id, period_end, closing_balance, credit_carried_forward')
        .in('account_id', ids)
        .eq('status', 'confirmed')
        .order('period_end', { ascending: false })
        .limit(200);
      const latestByAcc = new Map<
        string,
        { period_end: string; closing_balance: string; credit_carried_forward: string | null }
      >();
      for (const s of (data ?? []) as {
        account_id: string;
        period_end: string;
        closing_balance: string;
        credit_carried_forward: string | null;
      }[])
        if (!latestByAcc.has(s.account_id)) latestByAcc.set(s.account_id, s);
      if (latestByAcc.size === 0)
        return {
          replyText:
            'There are no confirmed statements yet, so nothing can be said about credit carried forward.',
        };
      // A credit that disappeared between statements is the point of this question: report the open
      // findings first (they are suspected errors, not confirmed money), then the latest balances.
      const { data: lost } = await sb
        .from('municipal_findings')
        .select('account_id, title, amount, status')
        .in('account_id', ids)
        .eq('finding_type', 'credit_not_carried_forward')
        .in('status', ['open', 'investigating', 'disputed']);
      const lostText = ((lost ?? []) as { account_id: string; title: string; status: string }[])
        .map(
          (f) =>
            `• ${label(accountOf(f.account_id))}: ${f.title} (${f.status === 'disputed' ? 'disputed' : 'not yet confirmed by the municipality'})`,
        )
        .join('\n');
      return {
        replyText:
          (lostText
            ? `Credit that was NOT carried forward (suspected errors — ask the municipality to reinstate it; prepare a dispute from the reconciliation screen):\n${lostText}\n\n`
            : '') +
          'From the latest confirmed statement of each account:\n' +
          [...latestByAcc]
            .map(([acc, s]) => {
              const bal = randToCentsExact(s.closing_balance);
              const cf =
                s.credit_carried_forward !== null
                  ? `credit carried forward ${money(s.credit_carried_forward)}`
                  : bal < 0n
                    ? `in credit ${formatRand(-bal)}`
                    : 'no credit';
              return `• ${label(accountOf(acc))}, period ending ${s.period_end}: ${cf} (closing balance ${formatRand(bal)})`;
            })
            .join('\n'),
      };
    }
    case 'municipal_evidence': {
      const rows = await openFindings(
        sb,
        ids,
        (f) => f.classification !== 'confirmed_credit' && f.amount !== null,
      );
      if (rows.length === 0)
        return { replyText: 'There is no open overcharge finding to show evidence for.' };
      const f = rows[0]!;
      const calc = Object.entries(f.calculation ?? {})
        .map(
          ([k, v]) =>
            `${k
              .replace(/Cents$/, '')
              .replace(/([A-Z])/g, ' $1')
              .toLowerCase()}: ${/Cents$/.test(k) && /^-?\d+$/.test(String(v)) ? formatRand(BigInt(String(v))) : String(v)}`,
        )
        .join('; ');
      const { data: stmts } = f.evidence?.statementIds?.length
        ? await sb
            .from('municipal_statements')
            .select('statement_date, period_end')
            .in('id', f.evidence.statementIds)
        : { data: [] };
      return {
        replyText:
          `${f.title} — ${label(accountOf(f.account_id))} (${CERTAINTY[f.certainty]}; ${f.classification.replace(/_/g, ' ')}).\n` +
          `${f.explanation}\n` +
          (calc ? `Calculation: ${calc}.\n` : '') +
          (stmts?.length
            ? `Statements: ${(stmts as { statement_date: string; period_end: string }[]).map((s) => `${s.statement_date} (period ending ${s.period_end})`).join('; ')}.\n`
            : '') +
          (f.evidence?.readings?.length
            ? `Meter readings: ${f.evidence.readings
                .slice(0, 6)
                .map((r) => `${r.at.slice(0, 10)} ${r.value}`)
                .join('; ')}.\n`
            : '') +
          `Next step: ${f.recommended_action}` +
          (rows.length > 1
            ? `\n\n${rows.length - 1} more finding(s) on the Municipal reconciliation screen.`
            : ''),
      };
    }
    case 'municipal_dispute': {
      const service = /electric/i.test(input.text)
        ? 'electricity'
        : /water/i.test(input.text)
          ? 'water'
          : null;
      const rows = await openFindings(
        sb,
        ids,
        (f) =>
          f.classification !== 'confirmed_credit' &&
          f.status !== 'disputed' &&
          (service === null || f.service === service || f.service === null),
      );
      const accs = [...new Set(rows.map((r) => r.account_id))];
      if (accs.length === 0)
        return {
          replyText: `No open ${service ?? 'municipal'} findings to dispute on the accounts you can see.`,
        };
      if (accs.length > 1)
        return {
          replyText: `Open findings exist on ${accs.length} accounts: ${accs.map((a) => label(accountOf(a))).join('; ')}. Name the property, e.g. "prepare a dispute for the water bill at Sea View".`,
        };
      const account = accountOf(accs[0]!);
      const { data: acc } = await sb
        .from('municipal_accounts')
        .select('org_id')
        .eq('id', account.id)
        .single();
      if (
        !acc ||
        !(await canWriteUtilities(sb, (acc as { org_id: string }).org_id, account.property_id))
      )
        return {
          replyText: 'You can see this account but you are not allowed to prepare disputes for it.',
        };
      const chosen = rows.filter((r) => r.account_id === account.id).slice(0, 10);
      const res = await createDisputeDraft(
        sb,
        account.id,
        chosen.map((r) => r.id),
        input.userId,
      );
      if (!res.ok)
        return { replyText: 'The findings changed while preparing the dispute; please try again.' };
      return {
        replyText:
          `Prepared a DRAFT dispute for ${label(account)} covering ${chosen.length} finding(s): "${res.subject}". ` +
          'Nothing has been sent. Review the wording on the Municipal reconciliation screen; a manager (or the owner) must approve it, and someone must then press Submit.',
        disputeId: res.id,
      };
    }
  }
}

/**
 * Municipal items for the manager copilot's "pending approvals" and "needs attention" answers. Reads
 * through the caller's own client, so RLS limits it to what they may see (dispute letters are
 * writer-only). Confirmed and unconfirmed amounts are never added together.
 */
export async function municipalWorkSummary(
  sb: SupabaseClient,
  orgId: string,
): Promise<{ approvals: string[]; attention: string[] }> {
  const [disputes, statements, findings] = await Promise.all([
    sb
      .from('municipal_disputes')
      .select('status')
      .eq('org_id', orgId)
      .in('status', ['draft', 'approved']),
    sb
      .from('municipal_statements')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', orgId)
      .eq('status', 'needs_review'),
    sb
      .from('municipal_findings')
      .select('classification, amount, status')
      .eq('org_id', orgId)
      .in('status', ['open', 'investigating']),
  ]);
  const approvals: string[] = [];
  const attention: string[] = [];
  const d = (disputes.data ?? []) as { status: string }[];
  const drafts = d.filter((x) => x.status === 'draft').length;
  const approved = d.filter((x) => x.status === 'approved').length;
  if (drafts)
    approvals.push(`${drafts} municipal dispute draft(s) awaiting manager/owner approval`);
  if (approved) approvals.push(`${approved} approved municipal dispute(s) not yet submitted`);
  if (statements.count)
    approvals.push(`${statements.count} municipal statement(s) to check and confirm`);
  const f = (findings.data ?? []) as { classification: string; amount: string | null }[];
  const sum = (cls: string) =>
    f
      .filter((x) => x.classification === cls)
      .reduce((t, x) => t + randToCentsExact(x.amount ?? '0'), 0n);
  const credit = sum('confirmed_credit');
  const unapplied = sum('unapplied_payment');
  const estimated = sum('estimated_overcharge');
  const suspected = f.filter((x) => x.classification === 'suspected_error').length;
  if (credit > 0n)
    attention.push(`Confirmed municipal credit: ${formatRand(credit)} (shown on the statements)`);
  if (unapplied > 0n)
    attention.push(
      `Payments not yet on the municipal account: ${formatRand(unapplied)} (not confirmed)`,
    );
  if (estimated > 0n)
    attention.push(
      `Estimated municipal overcharges: ${formatRand(estimated)} (our estimate, not credit)`,
    );
  if (suspected) attention.push(`${suspected} municipal discrepancy(ies) to investigate`);
  return { approvals, attention };
}
