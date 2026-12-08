// Draft municipal dispute / correction request (migration 223). Pure: builds the text from stored
// findings and their evidence. The draft states only what the records show -- figures, periods,
// calculations, payments, readings and the documents relied on -- and asks the municipality to
// investigate. It never claims an outcome. A person edits, approves and submits it.

import { formatRand } from './engine';

export interface DraftFinding {
  id: string;
  title: string;
  explanation: string;
  classification: string;
  certainty: string;
  amountCents: bigint | null;
  calculation: Record<string, unknown>;
  evidence: {
    statementIds?: string[];
    paymentIds?: string[];
    readings?: { at: string; value: number; source: string; verified: boolean }[];
  };
}

export interface DraftContext {
  municipalityName: string;
  accountNumber: string;
  accountHolder: string | null;
  serviceAddress: string | null;
  preparedBy: string;
  statements: {
    id: string;
    statementDate: string | null;
    periodStart: string | null;
    periodEnd: string | null;
    documentName: string | null;
  }[];
  payments: {
    id: string;
    paidOn: string;
    amountCents: bigint;
    reference: string | null;
    hasProof: boolean;
  }[];
}

export function buildDisputeDraft(ctx: DraftContext, findings: DraftFinding[]) {
  const disputable = findings.filter((f) => f.classification !== 'confirmed_credit');
  const amountCents = disputable.reduce((a, f) => a + (f.amountCents ?? 0n), 0n);
  const stmtIds = new Set(findings.flatMap((f) => f.evidence.statementIds ?? []));
  const payIds = new Set(findings.flatMap((f) => f.evidence.paymentIds ?? []));
  const stmts = ctx.statements
    .filter((s) => stmtIds.has(s.id))
    .sort((a, b) => String(a.periodEnd).localeCompare(String(b.periodEnd)));
  const pays = ctx.payments.filter((p) => payIds.has(p.id));
  const periods = stmts
    .map((s) =>
      s.periodStart && s.periodEnd
        ? `${s.periodStart} to ${s.periodEnd}`
        : (s.periodEnd ?? s.statementDate ?? ''),
    )
    .filter(Boolean);

  const subject = `Account ${ctx.accountNumber}: request to investigate and correct${periods.length ? ` (${periods[0]}${periods.length > 1 ? ` – ${stmts[stmts.length - 1]!.periodEnd}` : ''})` : ''}`;

  const lines: string[] = [
    `Dear ${ctx.municipalityName} accounts department,`,
    '',
    `I am writing about municipal account ${ctx.accountNumber}${ctx.accountHolder ? ` (account holder: ${ctx.accountHolder})` : ''}${ctx.serviceAddress ? `, service address ${ctx.serviceAddress}` : ''}.`,
    `Having reconciled the statements for ${periods.length ? periods.join('; ') : 'the periods below'}, I ask you to investigate the following and correct the account where necessary.`,
    '',
  ];
  findings.forEach((f, i) => {
    lines.push(`${i + 1}. ${f.title}`);
    lines.push(`   ${f.explanation}`);
    const calc = Object.entries(f.calculation)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => {
        const label = k
          .replace(/Cents$/, '')
          .replace(/([A-Z])/g, ' $1')
          .toLowerCase();
        return /Cents$/.test(k) && /^-?\d+$/.test(String(v))
          ? `${label}: ${formatRand(BigInt(String(v)))}`
          : `${label}: ${String(v)}`;
      });
    if (calc.length) lines.push(`   Calculation — ${calc.join('; ')}.`);
    if (f.evidence.readings?.length) {
      lines.push(
        `   Meter readings: ${f.evidence.readings
          .slice(0, 6)
          .map((r) => `${r.at.slice(0, 10)} ${r.value}${r.verified ? ' (verified)' : ''}`)
          .join('; ')}.`,
      );
    }
    if (f.amountCents !== null && f.classification !== 'confirmed_credit') {
      lines.push(
        `   Amount in question: ${formatRand(f.amountCents)}${f.certainty === 'confirmed' ? '' : ' (our calculation; please confirm)'}.`,
      );
    }
    lines.push('');
  });
  if (pays.length) {
    lines.push('Payments made to this account and relied on above:');
    for (const p of pays)
      lines.push(
        `- ${p.paidOn}: ${formatRand(p.amountCents)}${p.reference ? `, reference ${p.reference}` : ''}${p.hasProof ? ' (proof of payment attached)' : ''}`,
      );
    lines.push('');
  }
  if (stmts.length) {
    lines.push('Statements referred to:');
    for (const s of stmts)
      lines.push(
        `- Statement dated ${s.statementDate ?? 'unknown'}${s.periodEnd ? `, period ending ${s.periodEnd}` : ''}${s.documentName ? ` (${s.documentName})` : ''}`,
      );
    lines.push('');
  }
  lines.push(
    amountCents > 0n
      ? `Please confirm in writing whether the account will be corrected, and quote a reference number for this query. The total amount in question is ${formatRand(amountCents)}.`
      : 'Please confirm in writing whether the account will be corrected, and quote a reference number for this query.',
    '',
    'Kind regards,',
    ctx.preparedBy,
  );
  return {
    subject: subject.slice(0, 200),
    body: lines.join('\n').slice(0, 20000),
    amountDisputedCents: amountCents,
  };
}
