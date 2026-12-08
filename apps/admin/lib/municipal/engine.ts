// Deterministic municipal account reconciliation engine (migration 223). Pure: no I/O, no clock
// (the caller passes `asOf`), no AI. Money is integer cents (BigInt); quantities and rates use the
// Smart Utilities 6-dp scaled BigInt helpers, so every figure is reproducible to the cent.
//
// Balance convention: balance > 0 = owed to the municipality; balance < 0 = credit.
// Line amount > 0 raises the balance; < 0 lowers it (payments, credits).
//
// What each finding MEANS is carried by `classification`, and how sure we are by `certainty`:
//   confirmed_credit     -- the municipality's own confirmed statement shows a credit balance.
//   unapplied_payment    -- a payment we hold evidence of is not (yet) on the municipal account.
//   estimated_overcharge -- our calculation suggests the bill is too high; NOT money owed to us.
//   suspected_error      -- something does not add up and needs a person to investigate.
//   refund_due           -- the municipality agreed a credit (recorded dispute outcome) that has not appeared.
//   tenant_credit        -- reserved for tenant-side corrections (never produced automatically).
// Only 'confirmed_credit' (certainty 'confirmed') is money the municipality itself shows. Nothing
// here treats an estimate as a refund or as available credit.

import { divRound, SCALE, toScaled } from '../smartUtility/money';

// 1.1.0 (2026-11-23, independent financial review): stable finding identity across statement
// corrections, credit episodes, reversal netting, split payments, VAT-inclusive and stepped lines,
// July detection by date range, meter multipliers, verified tariff schedules.
// 1.2.0 (2026-11-23): partly allocated payments report only the shortfall.
export const ENGINE_VERSION = 'municipal-recon-1.2.0';

export type Service = 'water' | 'electricity' | 'sanitation' | 'refuse' | 'rates' | 'other';
export type LineType =
  | 'charge'
  | 'fixed_charge'
  | 'vat'
  | 'interest'
  | 'payment'
  | 'refund'
  | 'reversal'
  | 'adjustment'
  | 'other';

export interface LineInput {
  id: string;
  /** Identity that survives statement corrections (`<root statement id>#<line no>`); defaults to id. */
  key?: string;
  /** Meter multiplier printed on the statement (e.g. 40 for a CT-metered supply). */
  multiplier?: number | string | null;
  lineType: LineType;
  service: Service;
  description: string;
  amountCents: bigint;
  tariffCode?: string | null;
  quantity?: number | string | null;
  unit?: 'kL' | 'kWh' | 'days' | 'units' | null;
  rate?: number | string | null;
  meterNumber?: string | null;
  readingPrevious?: number | string | null;
  readingCurrent?: number | string | null;
  readingType?: 'actual' | 'estimated' | null;
  lineDate?: string | null; // YYYY-MM-DD
  reference?: string | null;
}

export interface StatementInput {
  id: string;
  /** The first version's id when this statement corrects (supersedes) earlier ones; defaults to id.
   * Finding keys use it, so a decision on a finding survives a corrected statement. */
  identityId?: string;
  statementDate: string; // YYYY-MM-DD
  periodStart: string | null;
  periodEnd: string;
  openingCents: bigint;
  closingCents: bigint;
  creditBroughtForwardCents?: bigint | null;
  creditCarriedForwardCents?: bigint | null;
  lines: LineInput[];
}

export interface PaymentInput {
  id: string;
  paidOn: string; // YYYY-MM-DD
  amountCents: bigint; // > 0
  reference?: string | null;
}

/** Verified meter consumption for a statement period, computed by the caller from Smart Utilities data. */
export interface MeterEvidence {
  statementId: string;
  service: 'water' | 'electricity';
  /** Consumption in the statement's unit (kL / kWh), or null when not computable. */
  metered: number | null;
  quality: 'complete' | 'partial' | 'insufficient';
  /** Meter replaced, reset or rolled over inside the period: the comparison is not reliable. */
  discontinuity: boolean;
  /** Readings used (for the evidence pack). */
  readings: { at: string; value: number; source: string; verified: boolean }[];
  meterLabel: string;
}

export interface DisputeOutcome {
  id: string;
  resolvedOn: string; // YYYY-MM-DD
  agreedCreditCents: bigint;
}

export interface EngineConfig {
  asOf: string; // YYYY-MM-DD
  balanceToleranceCents: bigint;
  consumptionTolerancePct: number;
  highUsageRatio: number;
  paymentLagDays: number;
  /** Days after a recorded dispute outcome before a missing credit is flagged. */
  outcomeLagDays?: number;
  /** VAT rate used to recognise VAT-inclusive lines (South Africa: 15). */
  vatRatePct?: number;
  /** Verified, effective-dated tariff schedules for THIS municipality only (see tariffs.ts). */
  tariffs?: TariffSchedule[];
}

/** One verified tariff for one municipality, service and customer category, effective-dated. */
export interface TariffSchedule {
  id: string;
  service: 'water' | 'electricity';
  /** Must match the line's tariff code exactly; schedules are never applied by guesswork. */
  tariffCode: string;
  effectiveFrom: string; // YYYY-MM-DD inclusive
  effectiveTo: string | null; // YYYY-MM-DD inclusive
  /** Rates on the schedule include VAT (true) or exclude it (false). */
  vatInclusive: boolean;
  /** Stepped blocks; `upTo` null = no upper limit. Rates in rand per unit. */
  blocks: { upTo: number | string | null; rate: number | string }[];
  /** 'period': block limits apply to the statement period as printed; 'daily': limits are per day and
   * scale with the number of days billed. */
  thresholdBasis: 'period' | 'daily';
  source: string;
}

export type FindingType =
  | 'confirmed_credit'
  | 'potential_overpayment'
  | 'payment_missing'
  | 'credit_not_carried_forward'
  | 'incorrect_opening_balance'
  | 'duplicate_charge'
  | 'adjustment_reversed'
  | 'adjustment_not_applied'
  | 'possible_tariff_error'
  | 'excess_consumption'
  | 'consumption_mismatch'
  | 'unexplained_difference'
  | 'statement_arithmetic';

export type Classification =
  | 'confirmed_credit'
  | 'unapplied_payment'
  | 'estimated_overcharge'
  | 'suspected_error'
  | 'refund_due'
  | 'tenant_credit';

export interface Finding {
  type: FindingType;
  classification: Classification;
  certainty: 'confirmed' | 'likely' | 'possible';
  service: Service | null;
  amountCents: bigint | null;
  title: string;
  explanation: string;
  recommendedAction: string;
  calculation: Record<string, unknown>;
  evidence: Record<string, unknown>;
  statementId: string | null;
  relatedStatementId: string | null;
  dedupeKey: string;
}

// ---------------------------------------------------------------- helpers

const DAY = 86_400_000;
const dayNum = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY);
const abs = (v: bigint) => (v < 0n ? -v : v);

export function formatRand(cents: bigint): string {
  const neg = cents < 0n;
  const a = abs(cents);
  const rands = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${neg ? '-' : ''}R${rands}.${(a % 100n).toString().padStart(2, '0')}`;
}

/** Rand string (e.g. "123.45") to cents, half-up. */
export function randToCentsExact(v: number | string): bigint {
  return divRound(toScaled(v), SCALE / 100n);
}

const scaledStr = (s: bigint) => {
  const neg = s < 0n;
  const a = abs(s);
  const frac = (a % SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${a / SCALE}${frac ? `.${frac}` : ''}`;
};

const normDesc = (d: string) =>
  d
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const isConsumptionUnit = (u: LineInput['unit']) => u === 'kL' || u === 'kWh';

/** Statement identity for finding keys (stable across corrections). */
const sid = (s: StatementInput) => s.identityId ?? s.id;
/** Line identity for finding keys (stable across corrections). */
const lk = (l: LineInput) => l.key ?? l.id;
const has = <T>(v: T | null | undefined): v is T => v !== null && v !== undefined;

/** True when 1 July (the SA municipal tariff change) falls within [fromDay, toDay]. */
function julyFirstWithin(fromDay: number, toDay: number): boolean {
  const y0 = new Date(fromDay * DAY).getUTCFullYear();
  const y1 = new Date(toDay * DAY).getUTCFullYear();
  for (let y = y0; y <= y1; y++) {
    const j = dayNum(`${y}-07-01`);
    if (j >= fromDay && j <= toDay) return true;
  }
  return false;
}

/** Cost of `qty` (6-dp scaled) under stepped blocks, in cents (exact, half-up). */
export function steppedChargeCents(
  qtyScaled: bigint,
  blocks: TariffSchedule['blocks'],
  thresholdScale: { num: bigint; den: bigint } = { num: 1n, den: 1n },
): bigint {
  let remaining = qtyScaled;
  let lower = 0n;
  let total = 0n; // scaled qty x scaled rate
  for (const b of blocks) {
    if (remaining <= 0n) break;
    const upper = has(b.upTo)
      ? divRound(toScaled(b.upTo) * thresholdScale.num, thresholdScale.den)
      : null;
    const width = upper === null ? remaining : upper - lower;
    const inBlock = width < remaining ? width : remaining;
    if (inBlock > 0n) {
      total += inBlock * toScaled(b.rate);
      remaining -= inBlock;
    }
    if (upper !== null) lower = upper;
  }
  return divRound(total, SCALE * (SCALE / 100n));
}

function consumptionOf(lines: LineInput[], service: Service) {
  const usage = lines.filter(
    (l) =>
      l.service === service &&
      (l.lineType === 'charge' || l.lineType === 'fixed_charge') &&
      isConsumptionUnit(l.unit ?? null) &&
      l.quantity !== null &&
      l.quantity !== undefined,
  );
  if (usage.length === 0) return null;
  const qty = usage.reduce((s, l) => s + toScaled(l.quantity!), 0n);
  const cents = usage.reduce((s, l) => s + l.amountCents, 0n);
  const estimated = usage.some((l) => l.readingType === 'estimated');
  // Prefer the statement's own reading difference when it shows one.
  const withReadings = usage.find(
    (l) =>
      l.readingPrevious !== null &&
      l.readingPrevious !== undefined &&
      l.readingCurrent !== null &&
      l.readingCurrent !== undefined,
  );
  return {
    qty,
    cents,
    unit: usage[0]!.unit!,
    estimated,
    lines: usage.map((l) => l.id),
    readingLine: withReadings ?? null,
  };
}

function sortStatements(statements: StatementInput[]) {
  return [...statements].sort(
    (a, b) => dayNum(a.periodEnd) - dayNum(b.periodEnd) || a.id.localeCompare(b.id),
  );
}

// ---------------------------------------------------------------- engine

export function reconcileMunicipalAccount(input: {
  statements: StatementInput[]; // CONFIRMED statements only
  payments: PaymentInput[];
  meters: MeterEvidence[];
  disputes: DisputeOutcome[];
  config: EngineConfig;
}): Finding[] {
  const { config } = input;
  const tol = config.balanceToleranceCents;
  const statements = sortStatements(input.statements);
  const findings: Finding[] = [];
  const push = (f: Finding) => findings.push(f);

  // A. Arithmetic inside each statement (only when it has lines).
  for (const s of statements) {
    if (s.lines.length === 0) continue;
    const sum = s.lines.reduce((acc, l) => acc + l.amountCents, 0n);
    const expected = s.openingCents + sum;
    const diff = s.closingCents - expected;
    if (abs(diff) > tol) {
      push({
        type: 'statement_arithmetic',
        classification: 'suspected_error',
        certainty: 'likely',
        service: null,
        amountCents: abs(diff),
        title: `Statement ${s.periodEnd} does not add up by ${formatRand(abs(diff))}`,
        explanation:
          `Opening balance ${formatRand(s.openingCents)} plus the listed transactions ` +
          `(${formatRand(sum)}) gives ${formatRand(expected)}, but the statement's closing balance is ` +
          `${formatRand(s.closingCents)}. Either a transaction was not captured from the statement, ` +
          `or the municipality's total is wrong.`,
        recommendedAction:
          'Compare the captured lines with the original statement. If they match, ask the municipality to explain the difference.',
        calculation: {
          openingCents: s.openingCents.toString(),
          linesCents: sum.toString(),
          expectedClosingCents: expected.toString(),
          closingCents: s.closingCents.toString(),
          differenceCents: diff.toString(),
        },
        evidence: { statementIds: [s.id] },
        statementId: s.id,
        relatedStatementId: null,
        dedupeKey: `arith:${sid(s)}`,
      });
    }
  }

  // B. Consecutive statements: carry-forward, opening balance, gaps and overlaps.
  for (let i = 1; i < statements.length; i++) {
    const prev = statements[i - 1]!;
    const cur = statements[i]!;
    const diff = cur.openingCents - prev.closingCents;
    const prevInCredit = prev.closingCents < -tol;
    if (abs(diff) > tol) {
      if (prevInCredit && diff > 0n) {
        const lost = diff < -prev.closingCents ? diff : -prev.closingCents;
        push({
          type: 'credit_not_carried_forward',
          classification: 'suspected_error',
          certainty: 'likely',
          service: null,
          // Only the credit itself is claimed here; any further increase is a separate finding below.
          amountCents: lost,
          title: `Credit of ${formatRand(lost)} not carried forward to ${cur.periodEnd}`,
          explanation:
            `The ${prev.periodEnd} statement closed in credit at ${formatRand(prev.closingCents)}, ` +
            `but the next statement opens at ${formatRand(cur.openingCents)}. At least ` +
            `${formatRand(lost)} of the credit has disappeared without a transaction explaining it.`,
          recommendedAction:
            'Ask the municipality to reinstate the credit, quoting both statements. Prepare a dispute from this finding.',
          calculation: {
            previousClosingCents: prev.closingCents.toString(),
            openingCents: cur.openingCents.toString(),
            differenceCents: diff.toString(),
            creditLostCents: lost.toString(),
          },
          evidence: { statementIds: [prev.id, cur.id] },
          statementId: cur.id,
          relatedStatementId: prev.id,
          dedupeKey: `carry:${sid(prev)}:${sid(cur)}`,
        });
        const rest = diff - lost;
        if (rest > tol)
          push({
            type: 'incorrect_opening_balance',
            classification: 'suspected_error',
            certainty: 'likely',
            service: null,
            amountCents: rest,
            title: `Opening balance on ${cur.periodEnd} is a further ${formatRand(rest)} higher than zero`,
            explanation:
              `Beyond the ${formatRand(lost)} credit that was not carried forward, the ${cur.periodEnd} ` +
              `statement opens at ${formatRand(cur.openingCents)} -- ${formatRand(rest)} owed that no ` +
              'transaction explains.',
            recommendedAction:
              'Ask the municipality for the transaction that explains the higher opening balance.',
            calculation: {
              previousClosingCents: prev.closingCents.toString(),
              openingCents: cur.openingCents.toString(),
              creditLostCents: lost.toString(),
              remainderCents: rest.toString(),
            },
            evidence: { statementIds: [prev.id, cur.id] },
            statementId: cur.id,
            relatedStatementId: prev.id,
            dedupeKey: `opening:${sid(prev)}:${sid(cur)}`,
          });
      } else {
        push({
          type: 'incorrect_opening_balance',
          classification: 'suspected_error',
          certainty: 'likely',
          service: null,
          amountCents: abs(diff),
          title: `Opening balance on ${cur.periodEnd} differs from the previous closing balance by ${formatRand(abs(diff))}`,
          explanation:
            `The ${prev.periodEnd} statement closed at ${formatRand(prev.closingCents)}, but the next ` +
            `statement opens at ${formatRand(cur.openingCents)} ` +
            `(${diff > 0n ? 'higher -- against you' : 'lower -- in your favour'}). A correct account ` +
            `carries the closing balance forward exactly.`,
          recommendedAction:
            diff > 0n
              ? 'Ask the municipality for the transaction that explains the higher opening balance.'
              : 'Check whether a correction was made; if not, the municipality may reverse it later.',
          calculation: {
            previousClosingCents: prev.closingCents.toString(),
            openingCents: cur.openingCents.toString(),
            differenceCents: diff.toString(),
          },
          evidence: { statementIds: [prev.id, cur.id] },
          statementId: cur.id,
          relatedStatementId: prev.id,
          dedupeKey: `opening:${sid(prev)}:${sid(cur)}`,
        });
      }
    }
    // Explicit "credit carried forward" / "credit brought forward" figures.
    const cf = prev.creditCarriedForwardCents ?? null;
    const bf = cur.creditBroughtForwardCents ?? null;
    if (cf !== null && bf !== null && cf - bf > tol && !(prevInCredit && diff > 0n)) {
      push({
        type: 'credit_not_carried_forward',
        classification: 'suspected_error',
        certainty: 'likely',
        service: null,
        amountCents: cf - bf,
        title: `Credit carried forward (${formatRand(cf)}) is more than the credit brought forward (${formatRand(bf)})`,
        explanation:
          `The ${prev.periodEnd} statement carries ${formatRand(cf)} credit forward; the next statement ` +
          `brings only ${formatRand(bf)} forward.`,
        recommendedAction: 'Ask the municipality to apply the full credit carried forward.',
        calculation: {
          carriedForwardCents: cf.toString(),
          broughtForwardCents: bf.toString(),
          differenceCents: (cf - bf).toString(),
        },
        evidence: { statementIds: [prev.id, cur.id] },
        statementId: cur.id,
        relatedStatementId: prev.id,
        dedupeKey: `cfbf:${sid(prev)}:${sid(cur)}`,
      });
    }
    if (cur.periodStart) {
      const gap = dayNum(cur.periodStart) - dayNum(prev.periodEnd);
      if (gap > 3) {
        push({
          type: 'unexplained_difference',
          classification: 'suspected_error',
          certainty: 'possible',
          service: null,
          amountCents: null,
          title: `No confirmed statement for ${prev.periodEnd} to ${cur.periodStart}`,
          explanation: `There is a ${gap}-day gap between consecutive confirmed statements. Charges or payments in that gap cannot be checked.`,
          recommendedAction:
            'Upload the missing statement (or confirm the one awaiting review) so the period can be reconciled.',
          calculation: { gapDays: gap },
          evidence: { statementIds: [prev.id, cur.id] },
          statementId: cur.id,
          relatedStatementId: prev.id,
          dedupeKey: `gap:${sid(prev)}:${sid(cur)}`,
        });
      } else if (gap < -3) {
        push({
          type: 'unexplained_difference',
          classification: 'suspected_error',
          certainty: 'possible',
          service: null,
          amountCents: null,
          title: `Billing periods overlap by ${-gap} days (${cur.periodStart} – ${prev.periodEnd})`,
          explanation:
            'Two consecutive statements cover some of the same days. Fixed charges or consumption may have been billed twice for the overlap.',
          recommendedAction:
            'Check the overlapping days on both statements and ask the municipality to confirm nothing was billed twice.',
          calculation: { overlapDays: -gap },
          evidence: { statementIds: [prev.id, cur.id] },
          statementId: cur.id,
          relatedStatementId: prev.id,
          dedupeKey: `overlap:${sid(prev)}:${sid(cur)}`,
        });
      }
    }
  }

  // C. Confirmed credit on the latest confirmed statement.
  // One finding per credit EPISODE (consecutive statements closing in credit), keyed by the episode's
  // first statement: a new credit months later is a new finding, so allocations made against an
  // earlier credit never block (or count towards) a later one.
  const latest = statements[statements.length - 1];
  if (latest && latest.closingCents < -tol) {
    let first = statements.length - 1;
    while (first > 0 && statements[first - 1]!.closingCents < -tol) first--;
    const episode = statements[first]!;
    push({
      type: 'confirmed_credit',
      classification: 'confirmed_credit',
      certainty: 'confirmed',
      service: null,
      amountCents: -latest.closingCents,
      title: `Account in credit: ${formatRand(-latest.closingCents)}`,
      explanation:
        `The latest confirmed municipal statement (${latest.periodEnd}) shows a closing balance of ` +
        `${formatRand(latest.closingCents)}, i.e. a credit of ${formatRand(-latest.closingCents)} on ` +
        `the account. It will normally be used against future charges unless a refund is requested.`,
      recommendedAction:
        'Decide whether to leave the credit against future bills or request a refund. If tenants paid these charges, consider whether part belongs to them (approval required).',
      calculation: {
        closingCents: latest.closingCents.toString(),
        creditSince: episode.periodEnd,
      },
      evidence: { statementIds: [latest.id] },
      statementId: latest.id,
      relatedStatementId: episode.id === latest.id ? null : episode.id,
      dedupeKey: `credit:${sid(episode)}`,
    });
  }

  // D. Our payments missing from the municipal statements.
  type PayLine = {
    line: LineInput;
    stmt: StatementInput;
    order: number;
    used: boolean;
    reversedBy: LineInput | null;
  };
  const paymentLines: PayLine[] = [];
  const reversalLines: { line: LineInput; stmt: StatementInput; order: number; used: boolean }[] =
    [];
  statements.forEach((s, si) =>
    s.lines.forEach((l, li) => {
      const order = si * 100_000 + li;
      if (l.lineType === 'payment' && l.amountCents < 0n)
        paymentLines.push({ line: l, stmt: s, order, used: false, reversedBy: null });
      if (l.lineType === 'reversal' && l.amountCents > 0n)
        reversalLines.push({ line: l, stmt: s, order, used: false });
    }),
  );
  // A payment the municipality later reverses (dishonoured debit order, returned EFT) never reached
  // the account: net each reversal against the earliest earlier payment line of the same amount.
  for (const r of reversalLines) {
    const target = paymentLines.find(
      (c) =>
        !c.reversedBy &&
        -c.line.amountCents === r.line.amountCents &&
        c.order < r.order &&
        (!c.line.lineDate || !r.line.lineDate || r.line.lineDate >= c.line.lineDate),
    );
    if (target) {
      target.reversedBy = r.line;
      r.used = true;
    }
  }
  const linesKnown = statements.some((s) => s.lines.length > 0);
  const sortedPayments = [...input.payments].sort(
    (a, b) => dayNum(a.paidOn) - dayNum(b.paidOn) || a.id.localeCompare(b.id),
  );
  const lineDay = (c: PayLine) =>
    c.line.lineDate ? dayNum(c.line.lineDate) : dayNum(c.stmt.statementDate);
  const inWindow = (c: PayLine, pd: number) => {
    const ld = c.line.lineDate ? dayNum(c.line.lineDate) : null;
    if (ld !== null) return ld >= pd - 3 && ld <= pd + 45;
    const start = c.stmt.periodStart ? dayNum(c.stmt.periodStart) : dayNum(c.stmt.periodEnd) - 35;
    return pd >= start - 3 && pd <= dayNum(c.stmt.statementDate);
  };
  const unmatched: PaymentInput[] = [];
  const reversedPayments = new Map<string, { line: LineInput; stmt: StatementInput }>();
  for (const p of sortedPayments) {
    const pd = dayNum(p.paidOn);
    const free = paymentLines.filter((c) => !c.used && !c.reversedBy && inWindow(c, pd));
    // 1. One line for the full amount, closest in date.
    const single = free
      .filter((c) => -c.line.amountCents === p.amountCents)
      .sort(
        (a, b) => Math.abs(lineDay(a) - pd) - Math.abs(lineDay(b) - pd) || a.order - b.order,
      )[0];
    if (single) {
      single.used = true;
      continue;
    }
    // 2. The municipality split one payment across services: 2-3 lines on ONE statement adding up to it.
    let split: PayLine[] | null = null;
    for (const s of statements) {
      const c = free
        .filter((x) => x.stmt === s && -x.line.amountCents < p.amountCents)
        .slice(0, 12);
      for (let i = 0; i < c.length && !split; i++)
        for (let j = i + 1; j < c.length && !split; j++) {
          const two = -c[i]!.line.amountCents - c[j]!.line.amountCents;
          if (two === p.amountCents) split = [c[i]!, c[j]!];
          else
            for (let k = j + 1; k < c.length && !split; k++)
              if (two - c[k]!.line.amountCents === p.amountCents) split = [c[i]!, c[j]!, c[k]!];
        }
      if (split) break;
    }
    if (split) {
      for (const x of split) x.used = true;
      continue;
    }
    // 3. Shown and then reversed: the payment did not reach the account.
    const reversed = paymentLines.find(
      (c) => !c.used && c.reversedBy && -c.line.amountCents === p.amountCents && inWindow(c, pd),
    );
    if (reversed) {
      reversed.used = true;
      reversedPayments.set(p.id, { line: reversed.reversedBy!, stmt: reversed.stmt });
    }
    unmatched.push(p);
  }
  // 4. Partly allocated: after every exact match is taken, ONE remaining smaller payment line within
  //    3 days of the payment is treated as the part that arrived (the rest is missing). With two or
  //    more candidates nothing is assumed -- the whole payment is reported missing.
  const partials = new Map<string, PayLine>();
  for (const p of unmatched) {
    if (reversedPayments.has(p.id)) continue;
    const pd = dayNum(p.paidOn);
    const near = paymentLines.filter(
      (c) =>
        !c.used &&
        !c.reversedBy &&
        -c.line.amountCents < p.amountCents &&
        Math.abs(lineDay(c) - pd) <= 3,
    );
    if (near.length === 1) {
      near[0]!.used = true;
      partials.set(p.id, near[0]!);
    }
  }
  if (linesKnown) {
    for (const p of unmatched) {
      const pd = dayNum(p.paidOn);
      const reversal = reversedPayments.get(p.id) ?? null;
      const partial = partials.get(p.id) ?? null;
      if (partial) {
        const applied = -partial.line.amountCents;
        const short = p.amountCents - applied;
        push({
          type: 'payment_missing',
          classification: 'unapplied_payment',
          certainty: 'likely',
          service: null,
          amountCents: short,
          title: `Only ${formatRand(applied)} of the ${formatRand(p.amountCents)} payment on ${p.paidOn} reached the municipal account`,
          explanation:
            `You recorded a ${formatRand(p.amountCents)} payment on ${p.paidOn}` +
            `${p.reference ? ` (reference ${p.reference})` : ''}. The statement shows a payment of ` +
            `${formatRand(applied)} on that date, so ${formatRand(short)} appears not to have been allocated to ` +
            'this account (it may have been split to another account).',
          recommendedAction:
            'Send the municipality the proof of payment and ask them to allocate the balance to this account.',
          calculation: {
            paidOn: p.paidOn,
            amountCents: p.amountCents.toString(),
            appliedCents: applied.toString(),
            shortCents: short.toString(),
          },
          evidence: {
            paymentIds: [p.id],
            statementIds: [partial.stmt.id],
            lineIds: [partial.line.id],
          },
          statementId: partial.stmt.id,
          relatedStatementId: null,
          dedupeKey: `pay:${p.id}`,
        });
        continue;
      }
      // A confirmed statement, with lines, that should already show it.
      const shouldShow =
        reversal?.stmt ??
        statements.find(
          (s) =>
            s.lines.length > 0 &&
            dayNum(s.statementDate) >= pd + config.paymentLagDays &&
            dayNum(s.periodEnd) >= pd,
        );
      if (!shouldShow) continue;
      push({
        type: 'payment_missing',
        classification: 'unapplied_payment',
        certainty: 'likely',
        service: null,
        amountCents: p.amountCents,
        title: reversal
          ? `Payment of ${formatRand(p.amountCents)} on ${p.paidOn} was reversed by the municipality`
          : `Payment of ${formatRand(p.amountCents)} on ${p.paidOn} is not on the municipal statement`,
        explanation: reversal
          ? `You recorded a ${formatRand(p.amountCents)} payment on ${p.paidOn}` +
            `${p.reference ? ` (reference ${p.reference})` : ''}. The statement shows it and then ` +
            `reverses it ("${reversal.line.description}"), so it did not reduce the balance. This ` +
            'happens when a debit order is returned unpaid or a payment is moved to another account.'
          : `You recorded a ${formatRand(p.amountCents)} payment on ${p.paidOn}` +
            `${p.reference ? ` (reference ${p.reference})` : ''}. The statement dated ` +
            `${shouldShow.statementDate} should show it but no matching payment appears on any ` +
            `confirmed statement. It may have been allocated to another account or not yet processed.`,
        recommendedAction: reversal
          ? 'Check with your bank that the payment left your account. If it did, send the municipality the proof of payment and ask why it was reversed.'
          : 'Send the municipality the proof of payment and ask them to allocate it to this account.',
        calculation: {
          paidOn: p.paidOn,
          amountCents: p.amountCents.toString(),
          reversed: Boolean(reversal),
        },
        evidence: {
          paymentIds: [p.id],
          statementIds: [shouldShow.id],
          ...(reversal ? { lineIds: [reversal.line.id] } : {}),
        },
        statementId: shouldShow.id,
        relatedStatementId: null,
        dedupeKey: `pay:${p.id}`,
      });
    }
  }

  // E. Possible overpayment since the latest statement (paid more than was due).
  // Paying while the account is already in credit is all excess (nothing was due).
  if (latest) {
    const due = latest.closingCents > 0n ? latest.closingCents : 0n;
    const since = sortedPayments.filter((p) => dayNum(p.paidOn) > dayNum(latest.statementDate));
    const paid = since.reduce((s, p) => s + p.amountCents, 0n);
    const excess = paid - due;
    if (since.length > 0 && excess > tol) {
      push({
        type: 'potential_overpayment',
        classification: 'unapplied_payment',
        certainty: 'possible',
        service: null,
        amountCents: excess,
        title: `Possibly overpaid by ${formatRand(excess)} since the ${latest.periodEnd} statement`,
        explanation:
          (latest.closingCents < 0n
            ? `The ${latest.periodEnd} statement already showed a credit of ${formatRand(-latest.closingCents)}, so nothing was due; you have `
            : `The ${latest.periodEnd} statement asked for ${formatRand(latest.closingCents)}; you have `) +
          `paid ${formatRand(paid)} since it was issued. The next statement should show the ` +
          `${formatRand(excess)} excess as a credit (less any new charges). This is not yet a ` +
          'confirmed credit.',
        recommendedAction:
          'Check that the next statement shows the payment and the credit. Consider reducing the next payment.',
        calculation: {
          amountDueCents: due.toString(),
          paidSinceCents: paid.toString(),
          excessCents: excess.toString(),
        },
        evidence: { statementIds: [latest.id], paymentIds: since.map((p) => p.id) },
        statementId: latest.id,
        relatedStatementId: null,
        dedupeKey: `overpay:${sid(latest)}`,
      });
    }
  }

  // F. Duplicate charges inside a statement.
  for (const s of statements) {
    const groups = new Map<string, LineInput[]>();
    for (const l of s.lines) {
      if (l.lineType !== 'charge' && l.lineType !== 'fixed_charge') continue;
      const key = [
        l.service,
        normDesc(l.description),
        l.amountCents.toString(),
        l.quantity ?? '',
        l.tariffCode ?? '',
        l.meterNumber ?? '',
      ].join('|');
      groups.set(key, [...(groups.get(key) ?? []), l]);
    }
    for (const lines of groups.values()) {
      if (lines.length < 2) continue;
      const extra = lines[0]!.amountCents * BigInt(lines.length - 1);
      if (extra <= 0n) continue;
      push({
        type: 'duplicate_charge',
        classification: 'suspected_error',
        certainty: 'likely',
        service: lines[0]!.service,
        amountCents: extra,
        title: `"${lines[0]!.description}" charged ${lines.length} times on ${s.periodEnd}`,
        explanation:
          `The same ${lines[0]!.service} charge (${formatRand(lines[0]!.amountCents)}) appears ` +
          `${lines.length} times on one statement. If the account covers one connection, ` +
          `${formatRand(extra)} may have been billed in error.`,
        recommendedAction:
          'Confirm how many connections/units the account covers; if one, ask the municipality to reverse the duplicate.',
        calculation: {
          lineAmountCents: lines[0]!.amountCents.toString(),
          occurrences: lines.length,
          extraCents: extra.toString(),
        },
        evidence: { statementIds: [s.id], lineIds: lines.map((l) => l.id) },
        statementId: s.id,
        relatedStatementId: null,
        dedupeKey: `dup:${sid(s)}:${lk(lines[0]!)}`,
      });
    }
  }

  // G. Adjustments reversed, and agreed credits not applied.
  // Reversals already explained by a reversed payment (section D) are not credit reversals.
  const paymentReversals = new Set(reversalLines.filter((r) => r.used).map((r) => r.line));
  const priorAdjustments: { line: LineInput; stmt: StatementInput; used: boolean }[] = [];
  for (const s of statements) {
    for (const l of s.lines) {
      if (l.lineType === 'reversal' && l.amountCents > 0n && !paymentReversals.has(l)) {
        const original = priorAdjustments.find(
          (a) => !a.used && a.line.amountCents === -l.amountCents && a.stmt.id !== s.id,
        );
        if (original) {
          original.used = true;
          push({
            type: 'adjustment_reversed',
            classification: 'suspected_error',
            certainty: 'likely',
            service: l.service,
            amountCents: l.amountCents,
            title: `Earlier credit of ${formatRand(l.amountCents)} reversed on ${s.periodEnd}`,
            explanation:
              `A ${formatRand(-original.line.amountCents)} credit ("${original.line.description}") ` +
              `on the ${original.stmt.periodEnd} statement was reversed by "${l.description}" on ` +
              `the ${s.periodEnd} statement. Credits are sometimes reversed in error, or because ` +
              'the original query was closed without telling you.',
            recommendedAction:
              'Ask the municipality why the credit was reversed. If it was agreed in writing, attach that agreement to a dispute.',
            calculation: { reversedCents: l.amountCents.toString() },
            evidence: {
              statementIds: [original.stmt.id, s.id],
              lineIds: [original.line.id, l.id],
            },
            statementId: s.id,
            relatedStatementId: original.stmt.id,
            dedupeKey: `rev:${lk(original.line)}:${lk(l)}`,
          });
        }
      }
      if (l.lineType === 'adjustment' && l.amountCents < 0n)
        priorAdjustments.push({ line: l, stmt: s, used: false });
    }
  }
  const outcomeLag = config.outcomeLagDays ?? 45;
  // The outcome is usually RECORDED after the municipality applied the credit, so credit lines up to
  // 60 days before the recorded date count. Each credit line settles at most one dispute; a credit
  // split across services (several lines) counts in total.
  const creditLines = statements.flatMap((s) =>
    s.lines
      .filter(
        (l) =>
          (l.lineType === 'adjustment' || l.lineType === 'refund' || l.lineType === 'other') &&
          l.amountCents < 0n,
      )
      .map((l) => ({ line: l, day: l.lineDate ? dayNum(l.lineDate) : dayNum(s.statementDate) })),
  );
  const usedCredit = new Set<LineInput>();
  const disputesByDate = [...input.disputes].sort(
    (a, b) => dayNum(a.resolvedOn) - dayNum(b.resolvedOn) || a.id.localeCompare(b.id),
  );
  for (const d of disputesByDate) {
    if (d.agreedCreditCents <= 0n) continue;
    const candidates = creditLines
      .filter((c) => !usedCredit.has(c.line) && c.day >= dayNum(d.resolvedOn) - 60)
      .sort((a, b) => a.day - b.day);
    const whole = candidates.find((c) => abs(-c.line.amountCents - d.agreedCreditCents) <= tol);
    let take: typeof candidates = whole ? [whole] : [];
    if (!whole) {
      let sum = 0n;
      for (const c of candidates) {
        if (sum + tol >= d.agreedCreditCents) break;
        take.push(c);
        sum += -c.line.amountCents;
      }
      if (sum + tol < d.agreedCreditCents) take = [];
    }
    if (take.length) {
      for (const c of take) usedCredit.add(c.line);
      continue;
    }
    if (dayNum(config.asOf) < dayNum(d.resolvedOn) + outcomeLag) continue;
    push({
      type: 'adjustment_not_applied',
      classification: 'refund_due',
      certainty: 'likely',
      service: null,
      amountCents: d.agreedCreditCents,
      title: `Agreed credit of ${formatRand(d.agreedCreditCents)} has not appeared on the account`,
      explanation:
        `A dispute was recorded as resolved on ${d.resolvedOn} with an agreed credit of ` +
        `${formatRand(d.agreedCreditCents)}. No matching credit appears on any confirmed statement ` +
        `in the ${outcomeLag} days since.`,
      recommendedAction:
        'Follow up with the municipality, quoting the dispute reference and the outcome you recorded.',
      calculation: { agreedCreditCents: d.agreedCreditCents.toString(), lagDays: outcomeLag },
      evidence: { disputeIds: [d.id] },
      statementId: latest?.id ?? null,
      relatedStatementId: null,
      dedupeKey: `outcome:${d.id}`,
    });
  }

  // H. Line arithmetic (quantity x rate as PRINTED), reading arithmetic, rate jumps, and -- only where a
  // verified schedule for this municipality and tariff code exists -- the published tariff.
  const vatPct = BigInt(Math.round((config.vatRatePct ?? 15) * 100)); // basis points
  const withVat = (c: bigint) => divRound(c * (10_000n + vatPct), 10_000n);
  for (const s of statements) {
    for (const l of s.lines) {
      if (l.quantity === null || l.quantity === undefined) continue;
      const qty = toScaled(l.quantity);
      // Credits such as free basic water/electricity are negative lines: not a charge to check.
      if (has(l.rate) && l.amountCents >= 0n) {
        const computed = divRound(qty * toScaled(l.rate), SCALE * (SCALE / 100n));
        const computedVat = withVat(computed);
        const diff = l.amountCents - computed;
        const diffVat = l.amountCents - computedVat;
        const pctTol = abs(computed) / 100n; // 1%
        const lim = pctTol > tol ? pctTol : tol;
        // A line may show the rate excluding VAT and the amount including it.
        if (abs(diff) > lim && abs(diffVat) > lim) {
          const nearest = abs(diffVat) < abs(diff) ? diffVat : diff;
          push({
            type: 'possible_tariff_error',
            classification: nearest > 0n ? 'estimated_overcharge' : 'suspected_error',
            certainty: 'possible',
            service: l.service,
            amountCents: abs(nearest),
            title: `"${l.description}" does not equal the quantity × rate printed on it (${formatRand(abs(nearest))} ${nearest > 0n ? 'more' : 'less'})`,
            explanation:
              `${scaledStr(qty)} ${l.unit ?? ''} at R${scaledStr(toScaled(l.rate))} comes to ` +
              `${formatRand(computed)} (${formatRand(computedVat)} with VAT), but the line charges ` +
              `${formatRand(l.amountCents)}. This is an arithmetic check of the statement's own figures, ` +
              'not a check against the published tariff: a stepped tariff printed as one line can explain it.',
            recommendedAction:
              "Check the line against the municipality's published tariff for this period. If the calculation is wrong, dispute the difference.",
            calculation: {
              check: 'line_arithmetic',
              quantity: scaledStr(qty),
              rate: scaledStr(toScaled(l.rate)),
              computedCents: computed.toString(),
              computedWithVatCents: computedVat.toString(),
              vatRatePct: config.vatRatePct ?? 15,
              chargedCents: l.amountCents.toString(),
              differenceCents: nearest.toString(),
            },
            evidence: { statementIds: [s.id], lineIds: [l.id] },
            statementId: s.id,
            relatedStatementId: null,
            dedupeKey: `tariff:${lk(l)}`,
          });
        }
      }
      if (has(l.readingPrevious) && has(l.readingCurrent)) {
        const rawReadings = toScaled(l.readingCurrent) - toScaled(l.readingPrevious);
        let mult = has(l.multiplier) ? toScaled(l.multiplier) : SCALE;
        // No multiplier printed, but the billed quantity is an exact whole multiple (10x or more) of
        // the reading difference: almost certainly a CT/multiplier meter. Not priced as an
        // overcharge; a person confirms the multiplier instead. (Smaller multiples are still checked.)
        if (
          !has(l.multiplier) &&
          rawReadings > 0n &&
          qty >= rawReadings * 10n &&
          qty % rawReadings === 0n
        ) {
          mult = 0n;
          push({
            type: 'statement_arithmetic',
            classification: 'suspected_error',
            certainty: 'possible',
            service: l.service,
            amountCents: null,
            title: `Billed ${scaledStr(qty)} ${l.unit ?? ''} is exactly ${(qty / rawReadings).toString()}× the reading difference`,
            explanation:
              'This usually means the meter has a multiplier (CT ratio / reading constant) that was not ' +
              'captured from the statement. It has not been treated as an overcharge.',
            recommendedAction:
              'Enter the multiplier printed on the statement for this line, or confirm with the municipality.',
            calculation: {
              readingDifference: scaledStr(rawReadings),
              billedQuantity: scaledStr(qty),
              impliedMultiplier: (qty / rawReadings).toString(),
            },
            evidence: { statementIds: [s.id], lineIds: [l.id] },
            statementId: s.id,
            relatedStatementId: null,
            dedupeKey: `multiplier:${lk(l)}`,
          });
        }
        const fromReadings = mult === 0n ? null : divRound(rawReadings * mult, SCALE);
        const delta = fromReadings === null ? 0n : qty - fromReadings;
        if (
          fromReadings !== null &&
          fromReadings >= 0n &&
          abs(delta) * 200n > (fromReadings > 0n ? fromReadings : SCALE)
        ) {
          // > 0.5% difference
          const amount = delta > 0n && qty > 0n ? divRound(delta * l.amountCents, qty) : null;
          push({
            type: 'statement_arithmetic',
            classification: delta > 0n ? 'estimated_overcharge' : 'suspected_error',
            certainty: 'likely',
            service: l.service,
            amountCents: amount,
            title: `Billed ${scaledStr(qty)} ${l.unit ?? ''} but the readings on the statement show ${scaledStr(fromReadings)}`,
            explanation:
              `The statement's own readings (${scaledStr(toScaled(l.readingPrevious))} → ` +
              `${scaledStr(toScaled(l.readingCurrent))}${mult !== SCALE ? `, multiplier ${scaledStr(mult)}` : ''}) give ` +
              `${scaledStr(fromReadings)} ${l.unit ?? ''}, not the ${scaledStr(qty)} billed.` +
              (amount !== null
                ? ` At the billed average rate that is about ${formatRand(amount)} too much.`
                : ''),
            recommendedAction:
              'Ask the municipality to rebill using the readings shown on the statement.',
            calculation: {
              readingPrevious: scaledStr(toScaled(l.readingPrevious)),
              readingCurrent: scaledStr(toScaled(l.readingCurrent)),
              multiplier: scaledStr(mult),
              billedQuantity: scaledStr(qty),
              differenceQuantity: scaledStr(delta),
            },
            evidence: { statementIds: [s.id], lineIds: [l.id] },
            statementId: s.id,
            relatedStatementId: null,
            dedupeKey: `readings:${lk(l)}`,
          });
        }
      }
    }
  }
  for (let i = 1; i < statements.length; i++) {
    const prev = statements[i - 1]!;
    const cur = statements[i]!;
    // SA municipal tariffs change on 1 July; an increase is expected on any statement pair whose dates
    // span 1 July (from the start of the previous period to the end of the current one).
    const fromDay = prev.periodStart ? dayNum(prev.periodStart) : dayNum(prev.periodEnd) - 35;
    if (julyFirstWithin(fromDay, dayNum(cur.periodEnd))) continue;
    // Pair lines by tariff code AND position within that code: stepped blocks share a code, so
    // block 2 is compared with the previous block 2, never with block 1. Skipped when the number
    // of lines for the code changed (blocks cannot be paired reliably).
    const byCode = (s: StatementInput) => {
      const m = new Map<string, LineInput[]>();
      for (const l of s.lines)
        if (l.tariffCode && has(l.rate)) {
          const k = `${l.service}|${l.tariffCode}`;
          m.set(k, [...(m.get(k) ?? []), l]);
        }
      return m;
    };
    const before = byCode(prev);
    for (const [k, nowLines] of byCode(cur)) {
      const thenLines = before.get(k);
      if (!thenLines || thenLines.length !== nowLines.length) continue;
      nowLines.forEach((l, idx) => {
        const b = thenLines[idx]!;
        const rNow = toScaled(l.rate!);
        const rBefore = toScaled(b.rate!);
        if (rBefore <= 0n || (rNow - rBefore) * 4n <= rBefore) return; // <= 25% increase
        const qty = has(l.quantity) ? toScaled(l.quantity) : 0n;
        const amount = qty > 0n ? divRound(qty * (rNow - rBefore), SCALE * (SCALE / 100n)) : null;
        push({
          type: 'possible_tariff_error',
          classification: 'estimated_overcharge',
          certainty: 'possible',
          service: l.service,
          amountCents: amount,
          title: `Rate for tariff ${l.tariffCode} rose from R${scaledStr(rBefore)} to R${scaledStr(rNow)} outside the July tariff change`,
          explanation:
            'Municipal tariffs normally change once a year on 1 July. A rate increase of more than 25% ' +
            'at another time may mean the account was moved to a different tariff category. This compares ' +
            'two statements; it is not a check against the published tariff.',
          recommendedAction:
            'Check the tariff category on the account (e.g. domestic vs business) and ask the municipality to explain the change.',
          calculation: {
            check: 'rate_change',
            previousRate: scaledStr(rBefore),
            currentRate: scaledStr(rNow),
            quantity: scaledStr(qty),
            estimatedExtraCents: amount?.toString() ?? null,
          },
          evidence: { statementIds: [prev.id, cur.id], lineIds: [b.id, l.id] },
          statementId: cur.id,
          relatedStatementId: prev.id,
          dedupeKey: `ratejump:${lk(b)}:${lk(l)}`,
        });
      });
    }
  }
  // Verified tariff schedules: the consumption charge for a tariff code recomputed from the
  // published stepped blocks. Only when a schedule for exactly this code covers the WHOLE period;
  // never borrowed from another municipality (the caller loads this municipality's schedules only).
  for (const s of statements) {
    if (!s.periodStart || !config.tariffs?.length) continue;
    const groups = new Map<string, LineInput[]>();
    for (const l of s.lines)
      if (
        l.tariffCode &&
        (l.service === 'water' || l.service === 'electricity') &&
        l.lineType === 'charge' &&
        has(l.quantity) &&
        l.amountCents >= 0n &&
        isConsumptionUnit(l.unit ?? null)
      ) {
        const k = `${l.service}|${l.tariffCode}`;
        groups.set(k, [...(groups.get(k) ?? []), l]);
      }
    for (const [k, lines] of groups) {
      const [service, code] = k.split('|') as ['water' | 'electricity', string];
      const sched = config.tariffs.find(
        (t) =>
          t.service === service &&
          t.tariffCode === code &&
          dayNum(t.effectiveFrom) <= dayNum(s.periodStart!) &&
          (t.effectiveTo === null || dayNum(t.effectiveTo) >= dayNum(s.periodEnd)),
      );
      if (!sched) continue;
      // Stepped blocks are cumulative over the lines of one code: sum the quantity first.
      const qty = lines.reduce((a, l) => a + toScaled(l.quantity!), 0n);
      const charged = lines.reduce((a, l) => a + l.amountCents, 0n);
      const days = BigInt(Math.max(1, dayNum(s.periodEnd) - dayNum(s.periodStart)));
      const expected = steppedChargeCents(
        qty,
        sched.blocks,
        sched.thresholdBasis === 'daily' ? { num: days, den: 1n } : undefined,
      );
      // Compare like with like: the schedule's VAT basis vs the line's (the line may exclude VAT
      // that is shown separately).
      const expectedExcl = sched.vatInclusive
        ? divRound(expected * 10_000n, 10_000n + vatPct)
        : expected;
      const expectedIncl = sched.vatInclusive ? expected : withVat(expected);
      const dExcl = charged - expectedExcl;
      const dIncl = charged - expectedIncl;
      const nearest = abs(dIncl) < abs(dExcl) ? dIncl : dExcl;
      const lim = abs(expectedExcl) / 100n > tol ? abs(expectedExcl) / 100n : tol;
      if (abs(nearest) <= lim) continue;
      push({
        type: 'possible_tariff_error',
        classification: nearest > 0n ? 'estimated_overcharge' : 'suspected_error',
        certainty: 'likely',
        service,
        amountCents: abs(nearest),
        title: `${service === 'water' ? 'Water' : 'Electricity'} tariff ${code}: charged ${formatRand(charged)}, the published tariff gives ${formatRand(nearest === dIncl ? expectedIncl : expectedExcl)}`,
        explanation:
          `${scaledStr(qty)} ${lines[0]!.unit} under the verified ${code} schedule effective ` +
          `${sched.effectiveFrom} (${sched.source}) comes to ${formatRand(expectedExcl)} excluding VAT ` +
          `(${formatRand(expectedIncl)} including). The statement charges ${formatRand(charged)}. ` +
          `Block limits are applied ${sched.thresholdBasis === 'daily' ? `per day over ${days} days` : 'to the period as billed'}; ` +
          'a different pro-rating rule can explain small differences.',
        recommendedAction:
          'Ask the municipality to recalculate the charge using the published tariff, quoting the schedule.',
        calculation: {
          check: 'verified_tariff',
          scheduleId: sched.id,
          quantity: scaledStr(qty),
          expectedExclVatCents: expectedExcl.toString(),
          expectedInclVatCents: expectedIncl.toString(),
          chargedCents: charged.toString(),
          differenceCents: nearest.toString(),
          thresholdBasis: sched.thresholdBasis,
          days: days.toString(),
        },
        evidence: {
          statementIds: [s.id],
          lineIds: lines.map((l) => l.id),
          tariffScheduleId: sched.id,
        },
        statementId: s.id,
        relatedStatementId: null,
        dedupeKey: `tariffsched:${sid(s)}:${service}:${code}`.slice(0, 300),
      });
    }
  }

  // I. Consumption: municipal bill vs verified meter readings; unusual usage vs history.
  for (const s of statements) {
    for (const service of ['water', 'electricity'] as const) {
      const billed = consumptionOf(s.lines, service);
      if (!billed || billed.qty <= 0n) continue;
      const meter = input.meters.find((m) => m.statementId === s.id && m.service === service);
      if (
        meter &&
        meter.metered !== null &&
        meter.quality !== 'insufficient' &&
        !meter.discontinuity
      ) {
        const metered = toScaled(meter.metered);
        const tolScaled = divRound(
          metered * BigInt(Math.round(config.consumptionTolerancePct * 100)),
          10_000n,
        );
        const avgRate = divRound(billed.cents * (SCALE / 100n) * SCALE, billed.qty); // R/unit, 6-dp scaled
        if (billed.qty > metered + tolScaled) {
          const excessQty = billed.qty - metered;
          const amount = divRound(excessQty * billed.cents, billed.qty);
          push({
            type: 'excess_consumption',
            classification: 'estimated_overcharge',
            certainty: billed.estimated && meter.quality === 'complete' ? 'likely' : 'possible',
            service,
            amountCents: amount,
            title: `Billed ${service} (${scaledStr(billed.qty)} ${billed.unit}) exceeds your meter readings (${scaledStr(metered)} ${billed.unit})`,
            explanation:
              `For ${s.periodStart ?? '?'} to ${s.periodEnd} the municipality billed ` +
              `${scaledStr(billed.qty)} ${billed.unit}${billed.estimated ? ' on an ESTIMATED reading' : ''}; ` +
              `verified readings of ${meter.meterLabel} show ${scaledStr(metered)} ${billed.unit} ` +
              `(${meter.quality === 'complete' ? 'readings at both ends of the period' : 'readings do not exactly match the period dates'}). ` +
              `At the billed average rate the excess is about ${formatRand(amount)}. This is an estimate, not a confirmed overcharge: ` +
              'reading dates, multipliers and common-area use can explain differences.',
            recommendedAction: billed.estimated
              ? 'Submit your actual reading (with photo) and ask the municipality to rebill the estimate.'
              : 'Compare the meter number and reading dates on the bill with your meter; if they match, dispute the difference with the readings as evidence.',
            calculation: {
              billedQuantity: scaledStr(billed.qty),
              meteredQuantity: scaledStr(metered),
              tolerancePct: config.consumptionTolerancePct,
              excessQuantity: scaledStr(excessQty),
              averageRateRandPerUnit: scaledStr(avgRate),
              estimatedExcessCents: amount.toString(),
            },
            evidence: { statementIds: [s.id], lineIds: billed.lines, readings: meter.readings },
            statementId: s.id,
            relatedStatementId: null,
            dedupeKey: `meter:${sid(s)}:${service}`,
          });
        } else if (metered > billed.qty + tolScaled) {
          push({
            type: 'consumption_mismatch',
            classification: 'suspected_error',
            certainty: 'possible',
            service,
            amountCents: null,
            title: `Your meter shows more ${service} (${scaledStr(metered)} ${billed.unit}) than was billed (${scaledStr(billed.qty)} ${billed.unit})`,
            explanation:
              'The municipality billed less than your verified readings. This often happens with estimated readings and is usually corrected later in one larger catch-up bill.',
            recommendedAction:
              'Submit an actual reading so the account is billed correctly and a large catch-up bill is avoided.',
            calculation: {
              billedQuantity: scaledStr(billed.qty),
              meteredQuantity: scaledStr(metered),
              tolerancePct: config.consumptionTolerancePct,
            },
            evidence: { statementIds: [s.id], lineIds: billed.lines, readings: meter.readings },
            statementId: s.id,
            relatedStatementId: null,
            dedupeKey: `meterlow:${sid(s)}:${service}`,
          });
        }
      }
    }
  }
  // Unusual usage vs the previous (up to) six confirmed statements.
  for (const service of ['water', 'electricity'] as const) {
    const history = statements
      .map((s) => ({ s, c: consumptionOf(s.lines, service) }))
      .filter((h) => h.c && h.c.qty > 0n);
    for (let i = 3; i < history.length; i++) {
      const prior = history
        .slice(Math.max(0, i - 6), i)
        .map((h) => h.c!.qty)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const median = prior[Math.floor(prior.length / 2)]!;
      const cur = history[i]!;
      const ratioScaled = divRound(cur.c!.qty * 100n, median); // percent
      if (ratioScaled < BigInt(Math.round(config.highUsageRatio * 100))) continue;
      const amount = divRound((cur.c!.qty - median) * cur.c!.cents, cur.c!.qty);
      push({
        type: 'excess_consumption',
        classification: 'suspected_error',
        certainty: 'possible',
        service,
        amountCents: amount,
        title: `${service === 'water' ? 'Water' : 'Electricity'} usage on ${cur.s.periodEnd} is ${(Number(ratioScaled) / 100).toFixed(1)}× the usual`,
        explanation:
          `Billed usage was ${scaledStr(cur.c!.qty)} ${cur.c!.unit} against a recent median of ` +
          `${scaledStr(median)} ${cur.c!.unit}${cur.c!.estimated ? ' (the reading was estimated)' : ''}. ` +
          'This may be a leak, a change in occupancy, an estimated reading or a billing error -- it does not by itself prove an overcharge.',
        recommendedAction:
          'Check for leaks and compare with your own meter readings. If your readings are lower, dispute with the readings attached.',
        calculation: {
          billedQuantity: scaledStr(cur.c!.qty),
          medianQuantity: scaledStr(median),
          ratio: (Number(ratioScaled) / 100).toFixed(2),
          estimatedExtraCents: amount.toString(),
        },
        evidence: {
          statementIds: history.slice(Math.max(0, i - 6), i + 1).map((h) => h.s.id),
          lineIds: cur.c!.lines,
        },
        statementId: cur.s.id,
        relatedStatementId: null,
        dedupeKey: `usage:${sid(cur.s)}:${service}`,
      });
    }
  }

  // J. Charges jumped without a matching change in usage.
  for (let i = 1; i < statements.length; i++) {
    const prev = statements[i - 1]!;
    const cur = statements[i]!;
    const charges = (s: StatementInput) =>
      s.lines
        .filter((l) => ['charge', 'fixed_charge', 'vat'].includes(l.lineType) && l.amountCents > 0n)
        .reduce((a, l) => a + l.amountCents, 0n);
    const cPrev = charges(prev);
    const cCur = charges(cur);
    if (cPrev <= 0n || cCur * 2n <= cPrev * 3n) continue; // < 50% increase
    const usageSteady = (['water', 'electricity'] as const).every((svc) => {
      const a = consumptionOf(prev.lines, svc);
      const b = consumptionOf(cur.lines, svc);
      if (!a && !b) return true;
      if (!a || !b || a.qty === 0n) return false;
      return abs(b.qty - a.qty) * 10n <= a.qty; // within 10%
    });
    if (!usageSteady) continue;
    push({
      type: 'unexplained_difference',
      classification: 'suspected_error',
      certainty: 'possible',
      service: null,
      amountCents: cCur - cPrev,
      title: `Charges rose by ${formatRand(cCur - cPrev)} while usage stayed about the same`,
      explanation:
        `Charges went from ${formatRand(cPrev)} (${prev.periodEnd}) to ${formatRand(cCur)} ` +
        `(${cur.periodEnd}) with water and electricity usage within 10%. A new charge, a tariff ` +
        'category change or a back-dated adjustment may explain it.',
      recommendedAction:
        'Compare the two statements line by line; ask the municipality about any new or changed charge.',
      calculation: { previousChargesCents: cPrev.toString(), currentChargesCents: cCur.toString() },
      evidence: { statementIds: [prev.id, cur.id] },
      statementId: cur.id,
      relatedStatementId: prev.id,
      dedupeKey: `jump:${sid(prev)}:${sid(cur)}`,
    });
  }

  return findings;
}

/**
 * Split an amount across leases in proportion to what each was charged (suggestion only; a person
 * approves the actual allocation). Largest-remainder, so the parts always add up to the total.
 */
export function suggestTenantSplit(
  totalCents: bigint,
  charged: { leaseId: string; chargedCents: bigint }[],
): { leaseId: string; suggestedCents: bigint }[] {
  const weights = charged.map((c) => (c.chargedCents > 0n ? c.chargedCents : 0n));
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum === 0n || totalCents <= 0n)
    return charged.map((c) => ({ leaseId: c.leaseId, suggestedCents: 0n }));
  const base = weights.map((w) => (totalCents * w) / sum);
  let rest = totalCents - base.reduce((a, b) => a + b, 0n);
  const order = weights
    .map((w, i) => ({ i, rem: (totalCents * w) % sum }))
    .sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  for (const o of order) {
    if (rest <= 0n) break;
    base[o.i]! += 1n;
    rest -= 1n;
  }
  return charged.map((c, i) => ({ leaseId: c.leaseId, suggestedCents: base[i]! }));
}

/** Exact cents -> "1234.56" / "-0.05" for numeric(14,2) columns (no floating point). */
export function centsToDecimal(cents: bigint): string {
  const neg = cents < 0n;
  const a = neg ? -cents : cents;
  return `${neg ? '-' : ''}${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`;
}
