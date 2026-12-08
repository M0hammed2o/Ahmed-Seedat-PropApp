// Municipal statement parsing (migration 223). Pure and deterministic.
//
// 1. parseStatementText(): extracts labelled fields from the TEXT of a statement (from the OCR
//    provider or a PDF text layer). Layouts differ between municipalities and change over time,
//    so the result is a PROPOSAL: every field carries a confidence and the exact text it came from
//    (evidence), and every parsed statement is stored as 'needs_review' until a person confirms it.
//    Nothing parsed here is used as financial evidence before that confirmation.
// 2. parseStatementCsv(): the documented CSV import format (one row per statement line, header
//    fields repeated). Excel users export to CSV; there is no .xlsx parser in the app.

import { randToCentsExact } from './engine';

export interface ExtractedField<T> {
  value: T;
  confidence: number;
  evidence: string;
}

export interface ParsedLine {
  lineType:
    | 'charge'
    | 'fixed_charge'
    | 'vat'
    | 'interest'
    | 'payment'
    | 'refund'
    | 'reversal'
    | 'adjustment'
    | 'other';
  service: 'water' | 'electricity' | 'sanitation' | 'refuse' | 'rates' | 'other';
  description: string;
  amountCents: bigint;
  quantity: number | null;
  unit: 'kL' | 'kWh' | null;
  rate: number | null;
  readingPrevious: number | null;
  readingCurrent: number | null;
  /** Reading constant / CT ratio printed with the readings. */
  multiplier: number | null;
  readingType: 'actual' | 'estimated' | null;
  evidence: string;
  confidence: number;
}

export interface ParsedStatement {
  accountNumber: ExtractedField<string> | null;
  statementDate: ExtractedField<string> | null;
  dueDate: ExtractedField<string> | null;
  periodStart: ExtractedField<string> | null;
  periodEnd: ExtractedField<string> | null;
  openingBalanceCents: ExtractedField<bigint> | null;
  closingBalanceCents: ExtractedField<bigint> | null;
  paymentsCents: ExtractedField<bigint> | null;
  creditBroughtForwardCents: ExtractedField<bigint> | null;
  creditCarriedForwardCents: ExtractedField<bigint> | null;
  lines: ParsedLine[];
  /** Plain-language reasons a reviewer must look at this statement. */
  issues: string[];
  /** Lowest confidence of the required fields (0 when any is missing). */
  confidence: number;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/** Dates as printed on SA statements: 2026-10-25, 25/10/2026, 25-10-2026, 25 Oct 2026, 2026/10/25. */
export function parseDate(raw: string): string | null {
  const s = raw.trim();
  let y: number, m: number, d: number;
  let r = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (r) [y, m, d] = [+r[1]!, +r[2]!, +r[3]!];
  else if ((r = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s)))
    [d, m, y] = [+r[1]!, +r[2]!, +r[3]!];
  else if ((r = /^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})$/.exec(s))) {
    const mm = MONTHS[r[2]!.toLowerCase()];
    if (!mm) return null;
    [d, m, y] = [+r[1]!, mm, +r[3]!];
  } else return null;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return dt.toISOString().slice(0, 10);
}

/**
 * Rand amounts: "R 1 234,56", "1,234.56", "1234.56 CR", "-1 234.56", "(1 234.56)".
 * A trailing CR / leading minus / brackets mean a credit (negative balance).
 */
export function parseAmountCents(raw: string): bigint | null {
  let s = raw.trim().replace(/\u00a0/g, ' ');
  let negative = false;
  // "1,100.00Cr" (no space, as eThekwini prints it) as well as "1 100.00 CR".
  if (/(?:^|[\d\s)])CR\.?$/i.test(s)) {
    negative = true;
    s = s.replace(/\s*CR\.?$/i, '');
  } else if (/(?:^|[\d\s)])DR\.?$/i.test(s)) {
    s = s.replace(/\s*DR\.?$/i, '');
  }
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/^R\s*/i, '');
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1).trim();
  }
  s = s.replace(/^R\s*/i, '');
  // Decimal separator is the LAST . or , followed by exactly two digits.
  const m = /^([\d\s.,]*?)[.,](\d{2})$/.exec(s);
  let whole: string;
  let cents: string;
  if (m) {
    whole = m[1]!.replace(/[\s.,]/g, '');
    cents = m[2]!;
  } else if (/^[\d\s]+$/.test(s)) {
    whole = s.replace(/\s/g, '');
    cents = '00';
  } else return null;
  if (whole === '') whole = '0';
  if (!/^\d+$/.test(whole)) return null;
  const v = randToCentsExact(`${whole}.${cents}`);
  return negative ? -v : v;
}

const AMOUNT = String.raw`(\(?-?\s*R?\s*-?\d{1,3}(?:[ ,.\u00a0]?\d{3})*(?:[.,]\d{2})\)?(?:\s*(?:CR|DR)\b)?)`;
const DATE = String.raw`(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4}|\d{1,2}\s+[A-Za-z]{3,9}\.?\s+\d{4})`;

function findLabelled<T>(
  text: string,
  labels: string[],
  valuePattern: string,
  convert: (raw: string) => T | null,
): ExtractedField<T> | null {
  const found: { value: T; evidence: string; key: string }[] = [];
  for (const label of labels) {
    const re = new RegExp(String.raw`(?:^|\n|\s)(${label})\s*[:\-]?\s*${valuePattern}`, 'gi');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const v = convert(m[2]!);
      if (v !== null) found.push({ value: v, evidence: m[0].trim().slice(0, 200), key: String(v) });
    }
  }
  if (found.length === 0) return null;
  const distinct = new Set(found.map((f) => f.key));
  return {
    value: found[0]!.value,
    // One consistent value: high confidence. Conflicting values on one document: low.
    confidence: distinct.size === 1 ? 0.9 : 0.4,
    evidence: found[0]!.evidence,
  };
}

const SERVICE_WORDS: [ParsedLine['service'], RegExp][] = [
  ['water', /\bwater\b/i],
  ['electricity', /\belectric(?:ity)?\b|\bkwh\b/i],
  ['sanitation', /\bsanitation\b|\bsewer(?:age)?\b|\bwaste\s*water\b/i],
  ['refuse', /\brefuse\b|\bwaste removal\b|\bsolid waste\b/i],
  ['rates', /\bproperty rates?\b|\bassessment rates?\b|\brates\b/i],
];

function serviceOf(desc: string): ParsedLine['service'] {
  for (const [svc, re] of SERVICE_WORDS) if (re.test(desc)) return svc;
  return 'other';
}

function lineTypeOf(desc: string): ParsedLine['lineType'] {
  if (/\breversal\b|\breversed\b/i.test(desc)) return 'reversal';
  if (/\bpayment\b|\breceipt\b/i.test(desc)) return 'payment';
  if (/\brefund\b/i.test(desc)) return 'refund';
  if (/\badjust|\bjournal\b|\bcorrection\b|\bcredit\b/i.test(desc)) return 'adjustment';
  if (/\binterest\b/i.test(desc)) return 'interest';
  // "Current Charges (Excl. VAT)" mentions VAT but is not the VAT line.
  if (/\bvat\b/i.test(desc) && !/\b(?:excl|incl|excluding|including)\b\.?\s*vat/i.test(desc))
    return 'vat';
  if (/\bbasic\b|\bfixed\b|\bavailability\b|\bservice charge\b|\bnetwork\b/i.test(desc))
    return 'fixed_charge';
  return 'charge';
}

/**
 * Undo common PDF text-layer artefacts before matching: spaced decimals ("24556 . 00000"),
 * letter-spaced words ("To t a l"), non-breaking spaces and trailing VAT asterisks.
 */
export function normaliseStatementText(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/(\d) ?\. ?(\d)/g, '$1.$2')
    .split('\n')
    .map((line) =>
      line
        // "To t a l" / "T o t a l": rejoin runs of 1-2 letter fragments separated by single spaces.
        .replace(/\b([A-Za-z]{1,2})((?: [a-z]){2,})\b/g, (m, a: string, rest: string) => {
          const joined = a + rest.replace(/ /g, '');
          return /^[A-Za-z][a-z]{2,}$/.test(joined) ? joined : m;
        })
        .replace(/(\d)\*(\s|$)/g, '$1$2'),
    )
    .join('\n');
}

/**
 * Value printed UNDER a label in a column layout ("Account Number" header, value on a later line in
 * the same column). Returns the first token on the next lines starting within `slack` characters of
 * the label's column that `accept` approves.
 */
function belowLabel(
  lines: string[],
  labelRe: RegExp,
  accept: (token: string) => boolean,
  slack = 8,
): { token: string; evidence: string } | null {
  for (let i = 0; i < lines.length; i++) {
    const m = labelRe.exec(lines[i]!);
    if (!m) continue;
    const col = m.index;
    for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
      const row = lines[j]!;
      const re = /\S+(?: \S+)*/g; // tokens separated by 2+ spaces are separate columns
      let t: RegExpExecArray | null;
      while ((t = re.exec(row))) {
        if (Math.abs(t.index - col) <= slack && accept(t[0])) {
          return { token: t[0], evidence: `${lines[i]!.trim().slice(0, 80)} / ${t[0]}` };
        }
      }
    }
  }
  return null;
}

/** "1,234.5" (thousands) / "3,2795" (decimal comma) / "183.00000" -> number; null if not numeric. */
export function parseQuantity(raw: string): number | null {
  const s = raw.trim().replace(/\s/g, '');
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
  if (/^\d+,\d+$/.test(s)) return Number(s.replace(',', '.'));
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  return null;
}

const NUM = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?)`;

/** Quantity and rate from a charge description; ranges and bracketed step limits are ignored. */
function quantityAndRate(desc: string): {
  quantity: number | null;
  unit: 'kL' | 'kWh' | null;
  rate: number | null;
} {
  const cleaned = desc
    .replace(/\([^)]*\)/g, ' ') // "(6-15kl)" step limits
    .replace(new RegExp(String.raw`${NUM}\s*-\s*${NUM}\s*(?:kl|kwh)\b`, 'gi'), ' '); // "6-15 kL"
  const units = [...cleaned.matchAll(new RegExp(String.raw`${NUM}\s*(kl|kwh)\b`, 'gi'))];
  // "@ R 24.330" / "@ 3.2795" / "3,2795 /kWh" after the quantity.
  const at = new RegExp(String.raw`@\s*R?\s*${NUM}`, 'i').exec(cleaned);
  let quantity: number | null = null;
  let unit: 'kL' | 'kWh' | null = null;
  let rate: number | null = at ? parseQuantity(at[1]!) : null;
  if (units.length) {
    quantity = parseQuantity(units[0]![1]!);
    unit = units[0]![2]!.toLowerCase() === 'kl' ? 'kL' : 'kWh';
    // eThekwini prints "183.00000 kWh  3,2795 kWh": the second unit-tagged figure is the rate.
    if (rate === null && units.length >= 2) rate = parseQuantity(units[1]![1]!);
  }
  return { quantity, unit, rate };
}

interface ReadingBlock {
  previous: number;
  current: number;
  multiplier: number | null;
  usage: number | null;
  unit: 'kL' | 'kWh' | null;
  readingType: 'actual' | 'estimated' | null;
  evidence: string;
}

/** Meter reading blocks: eThekwini (two dated readings, constant, usage) and Johannesburg-style labels. */
function readingBlocks(t: string): ReadingBlock[] {
  const out: ReadingBlock[] = [];
  const dated = new RegExp(
    String.raw`${DATE}\s+${NUM}\s+${DATE}\s+${NUM}(?:\s+${NUM})?\s+${NUM}\s*(kWh|kL)\b`,
    'gi',
  );
  for (const m of t.matchAll(dated)) {
    const previous = parseQuantity(m[2]!);
    const current = parseQuantity(m[4]!);
    if (previous === null || current === null) continue;
    out.push({
      previous,
      current,
      multiplier: m[5] ? parseQuantity(m[5]) : null,
      usage: parseQuantity(m[6]!),
      unit: m[7]!.toLowerCase() === 'kl' ? 'kL' : 'kWh',
      readingType: null,
      evidence: m[0].replace(/\s+/g, ' ').slice(0, 200),
    });
  }
  const labelled = new RegExp(
    String.raw`Start\s*reading\s*:\s*${NUM}\s*;?\s*End\s*reading\s*:\s*${NUM}`,
    'gi',
  );
  for (const m of t.matchAll(labelled)) {
    const tail = t.slice(m.index!, m.index! + 400);
    const previous = parseQuantity(m[1]!);
    const current = parseQuantity(m[2]!);
    if (previous === null || current === null) continue;
    const mult = new RegExp(String.raw`Multiply\s*factor\s*:\s*${NUM}`, 'i').exec(
      t.slice(Math.max(0, m.index! - 120), m.index! + 40),
    );
    const cons = new RegExp(String.raw`Consumption\s*:\s*${NUM}`, 'i').exec(tail);
    const unit = /Units\s*:\s*(kWh|kL)/i.exec(tail)?.[1];
    const type = /Type\s*:\s*(Actual|Estimat)/i.exec(tail)?.[1];
    out.push({
      previous,
      current,
      multiplier: mult ? parseQuantity(mult[1]!) : null,
      usage: cons ? parseQuantity(cons[1]!) : null,
      unit: unit ? (unit.toLowerCase() === 'kl' ? 'kL' : 'kWh') : null,
      readingType: type ? (/^actual$/i.test(type) ? 'actual' : 'estimated') : null,
      evidence: m[0].replace(/\s+/g, ' ').slice(0, 200),
    });
  }
  return out;
}

/** Parse statement text into a reviewable proposal. */
export function parseStatementText(
  text: string,
  opts: { expectedAccountNumber?: string } = {},
): ParsedStatement {
  const t = normaliseStatementText(text);
  const rows = t.split('\n');
  const issues: string[] = [];
  const hasDigits = (v: string, n: number) => (v.match(/\d/g) ?? []).length >= n;

  // Account number: never a label word; it must contain at least 4 digits. Column layouts too.
  let accountNumber = findLabelled(
    t,
    ['account\\s*(?:number|no\\.?|#)', 'acc\\.?\\s*no\\.?'],
    String.raw`([A-Za-z0-9][A-Za-z0-9 /\-]{2,38}[A-Za-z0-9])`,
    (raw) => {
      const v = raw.trim().replace(/\s{2,}.*$/, '');
      return hasDigits(v, 4) ? v : null;
    },
  );
  if (!accountNumber) {
    const below = belowLabel(
      rows,
      /account\s*(?:number|no\.?)/i,
      (tok) => /^[0-9][0-9 /-]{3,30}$/.test(tok) && hasDigits(tok, 4),
    );
    if (below) accountNumber = { value: below.token, confidence: 0.7, evidence: below.evidence };
  }
  let statementDate = findLabelled(
    t,
    [
      'statement\\s*date',
      'invoice\\s*date',
      'bill\\s*date',
      'date\\s*of\\s*(?:statement|account)',
      'tax\\s*invoice\\s*date',
    ],
    DATE,
    parseDate,
  );
  if (!statementDate) {
    // A line that starts with "Date" (not due/valuation/reading date), value beside or below it.
    const same = new RegExp(String.raw`^\s*Date\s*[:\-]?\s*${DATE}`, 'im').exec(t);
    const v = same ? parseDate(same[1]!) : null;
    if (same && v) statementDate = { value: v, confidence: 0.7, evidence: same[0].trim() };
    else {
      const below = belowLabel(
        rows,
        /(?:^|\s{2})Date(?:\s{2}|$)/,
        (tok) => parseDate(tok) !== null,
      );
      if (below)
        statementDate = {
          value: parseDate(below.token)!,
          confidence: 0.6,
          evidence: below.evidence,
        };
    }
  }
  const dueDate = findLabelled(
    t,
    ['due\\s*date', 'payment\\s*due(?:\\s*date)?', 'pay\\s*by', 'payable\\s*by', 'due\\s*by'],
    DATE,
    parseDate,
  );
  const opening = findLabelled(
    t,
    [
      'opening\\s*balance',
      'previous\\s*balance',
      'balance\\s*brought\\s*forward',
      'balance\\s*b/f',
      'previous\\s*account\\s*balance',
    ],
    AMOUNT,
    parseAmountCents,
  );
  let closing = findLabelled(
    t,
    [
      'closing\\s*balance',
      'total\\s*(?:amount\\s*)?due',
      'amount\\s*due',
      'balance\\s*due',
      'total\\s*(?:amount\\s*)?outstanding',
      'balance\\s*carried\\s*forward',
    ],
    AMOUNT,
    parseAmountCents,
  );
  if (!closing) {
    // A row labelled just "Total" (the final amount on eThekwini-style bills).
    const amountEnd = new RegExp(`${AMOUNT}\\s*$`, 'i');
    for (const r of rows) {
      const am = amountEnd.exec(r.trim());
      if (!am) continue;
      const label = r
        .trim()
        .slice(0, am.index)
        .replace(/[^A-Za-z]/g, '')
        .toLowerCase();
      const v = parseAmountCents(am[1]!);
      if (label === 'total' && v !== null)
        closing = {
          value: v,
          confidence: 0.7,
          evidence: r
            .trim()
            .replace(/\s{2,}/g, ' ')
            .slice(0, 200),
        };
    }
  }
  const payments = findLabelled(
    t,
    ['payments?\\s*received', 'total\\s*payments?', 'payments?'],
    AMOUNT,
    parseAmountCents,
  );
  const creditBf = findLabelled(
    t,
    ['credit\\s*brought\\s*forward', 'credit\\s*b/f'],
    AMOUNT,
    (r) => {
      const v = parseAmountCents(r);
      return v === null ? null : v < 0n ? -v : v;
    },
  );
  const creditCf = findLabelled(
    t,
    ['credit\\s*carried\\s*forward', 'credit\\s*c/f'],
    AMOUNT,
    (r) => {
      const v = parseAmountCents(r);
      return v === null ? null : v < 0n ? -v : v;
    },
  );

  // Billing period: "Period: 25/09/2026 to 25/10/2026", "From 2026-09-25 To 2026-10-25",
  // "Service from 2025/07/18 to 2025/08/15", "(Reading period = 2025/07/27 to 2025/08/28 = 33 days)".
  let periodStart: ExtractedField<string> | null = null;
  let periodEnd: ExtractedField<string> | null = null;
  const pm = new RegExp(
    String.raw`(?:billing\s*period|reading\s*period|period|from)\s*[:\-=]?\s*${DATE}\s*(?:to|-|–|until)\s*${DATE}`,
    'i',
  ).exec(t);
  if (pm) {
    const a = parseDate(pm[1]!);
    const b = parseDate(pm[2]!);
    if (a && b && b > a) {
      periodStart = { value: a, confidence: 0.85, evidence: pm[0].trim().slice(0, 200) };
      periodEnd = { value: b, confidence: 0.85, evidence: pm[0].trim().slice(0, 200) };
    }
  }

  // Service lines: a text line naming a service (or a payment/credit/VAT) and ending in an amount.
  const lines: ParsedLine[] = [];
  const amountAtEnd = new RegExp(`${AMOUNT}\\s*$`, 'i');
  // "Current charges" totals: used ONLY when no individual charge is recognised (otherwise they would
  // double-count the detailed lines, e.g. eThekwini prints both).
  const currentChargeTotals: { desc: string; cents: bigint; row: string }[] = [];
  for (const raw of rows) {
    const row = raw.trim().replace(/\s{2,}/g, '  ');
    if (row.length < 5 || row.length > 220) continue;
    if (
      /balance|total|amount\s*due|brought\s*forward|carried\s*forward|sub\s*-?\s*total/i.test(row)
    )
      continue;
    const am = amountAtEnd.exec(row);
    if (!am) continue;
    const desc = row
      .slice(0, am.index)
      .trim()
      .replace(/[.:\s]+$/, '');
    if (desc.length < 3) continue;
    const service = serviceOf(desc);
    const lineType = lineTypeOf(desc);
    if (service === 'other' && lineType === 'charge') {
      const c = /^current\s*(?:month'?s\s*)?charges\b/i.test(desc)
        ? parseAmountCents(am[1]!)
        : null;
      if (c !== null && c > 0n) currentChargeTotals.push({ desc, cents: c, row });
      continue; // unrecognised row: leave to the reviewer
    }
    // A VAT footnote repeating a VAT amount already captured ("VAT Raised items marked with *").
    const cents = parseAmountCents(am[1]!);
    if (cents === null) continue;
    if (
      lineType === 'vat' &&
      /marked|asterisk|raised items/i.test(desc) &&
      lines.some((l) => l.lineType === 'vat' && l.amountCents === cents)
    )
      continue;
    const { quantity, unit, rate } = quantityAndRate(desc);
    // Balance convention: payments and credits lower the balance; a refund paid OUT to the owner
    // raises it again; charges raise it. A printed "CR"/minus sign already gives a negative value.
    const magnitude = cents < 0n ? -cents : cents;
    const lowersBalance =
      lineType === 'payment' ||
      (lineType === 'adjustment' && /\bcredit\b/i.test(desc)) ||
      cents < 0n;
    const amountCents = lineType === 'refund' ? magnitude : lowersBalance ? -magnitude : magnitude;
    lines.push({
      lineType,
      service,
      description: desc.replace(/\s{2,}/g, ' ').slice(0, 300),
      amountCents,
      quantity,
      unit,
      rate,
      readingPrevious: null,
      readingCurrent: null,
      multiplier: null,
      readingType: /\bestimat/i.test(desc)
        ? 'estimated'
        : /\bactual\b/i.test(desc)
          ? 'actual'
          : null,
      evidence: row.slice(0, 200),
      confidence: 0.5,
    });
  }

  if (
    currentChargeTotals.length === 1 &&
    !lines.some((l) => l.lineType === 'charge' || l.lineType === 'fixed_charge')
  ) {
    const c = currentChargeTotals[0]!;
    lines.push({
      lineType: 'charge',
      service: 'other',
      description: c.desc.replace(/\s{2,}/g, ' ').slice(0, 300),
      amountCents: c.cents,
      quantity: null,
      unit: null,
      rate: null,
      readingPrevious: null,
      readingCurrent: null,
      multiplier: null,
      readingType: null,
      evidence: c.row.slice(0, 200),
      confidence: 0.3,
    });
    issues.push(
      'Only the TOTAL of current charges was recognised. Enter the individual charges (water, electricity, rates...) from the document so they can be checked.',
    );
  }

  // Attach meter readings to the consumption line with the same unit (and usage, when shown).
  for (const rb of readingBlocks(t)) {
    const target =
      lines.find(
        (l) =>
          l.readingPrevious === null &&
          l.unit !== null &&
          (rb.unit === null || l.unit === rb.unit) &&
          (rb.usage === null || l.quantity === null || Math.abs(l.quantity - rb.usage) < 0.001),
      ) ?? null;
    if (!target) {
      issues.push(
        `Meter readings found (${rb.evidence}) but no matching charge line: check the consumption lines.`,
      );
      continue;
    }
    target.readingPrevious = rb.previous;
    target.readingCurrent = rb.current;
    target.multiplier = rb.multiplier;
    target.readingType = rb.readingType ?? target.readingType;
  }

  if (!accountNumber) issues.push('Account number not found.');
  if (!statementDate) issues.push('Statement date not found.');
  if (!periodEnd) issues.push('Billing period not found.');
  if (!opening) issues.push('Opening (previous) balance not found.');
  if (!closing) issues.push('Closing balance / amount due not found.');
  for (const [name, f] of [
    ['account number', accountNumber],
    ['statement date', statementDate],
    ['opening balance', opening],
    ['closing balance', closing],
  ] as const) {
    if (f && f.confidence < 0.6)
      issues.push(`More than one different ${name} appears on the document.`);
  }
  if (accountNumber && opts.expectedAccountNumber) {
    const norm = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (norm(accountNumber.value) !== norm(opts.expectedAccountNumber)) {
      issues.push(
        `The account number on the document (ending ${norm(accountNumber.value).slice(-4)}) does not match this account (ending ${norm(opts.expectedAccountNumber).slice(-4)}).`,
      );
    }
  }
  if (opening && closing && lines.length > 0) {
    const sum = lines.reduce((a, l) => a + l.amountCents, 0n);
    if (opening.value + sum !== closing.value) {
      issues.push(
        'The lines found do not add up to the closing balance: some lines were probably not recognised.',
      );
    }
  }
  if (lines.length === 0)
    issues.push('No individual charges or payments were recognised; enter them from the document.');
  if (statementDate && dueDate && dueDate.value < statementDate.value)
    issues.push('Due date is before the statement date.');

  const required = [accountNumber, statementDate, periodEnd, opening, closing];
  const confidence = required.some((f) => !f) ? 0 : Math.min(...required.map((f) => f!.confidence));

  return {
    accountNumber,
    statementDate,
    dueDate,
    periodStart,
    periodEnd,
    openingBalanceCents: opening,
    closingBalanceCents: closing,
    paymentsCents: payments,
    creditBroughtForwardCents: creditBf,
    creditCarriedForwardCents: creditCf,
    lines,
    issues,
    confidence,
  };
}

// ------------------------------------------------------------------ CSV

export const CSV_COLUMNS = [
  'account_number',
  'statement_date',
  'period_start',
  'period_end',
  'opening_balance',
  'closing_balance',
  'line_type',
  'service',
  'description',
  'amount',
  'quantity',
  'unit',
  'rate',
  'meter_number',
  'reading_previous',
  'reading_current',
  'reading_type',
  'line_date',
  'reference',
] as const;

export interface CsvStatement {
  accountNumber: string;
  statementDate: string;
  periodStart: string | null;
  periodEnd: string;
  openingCents: bigint;
  closingCents: bigint;
  lines: {
    lineType: ParsedLine['lineType'];
    service: ParsedLine['service'];
    description: string;
    amountCents: bigint;
    quantity: number | null;
    unit: 'kL' | 'kWh' | 'days' | 'units' | null;
    rate: number | null;
    meterNumber: string | null;
    readingPrevious: number | null;
    readingCurrent: number | null;
    readingType: 'actual' | 'estimated' | null;
    lineDate: string | null;
    reference: string | null;
  }[];
}

/** RFC 4180 CSV rows (quoted fields, doubled quotes, CRLF/LF). */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

const LINE_TYPES = new Set([
  'charge',
  'fixed_charge',
  'vat',
  'interest',
  'payment',
  'refund',
  'reversal',
  'adjustment',
  'other',
]);
const SERVICES = new Set(['water', 'electricity', 'sanitation', 'refuse', 'rates', 'other']);

export function parseStatementCsv(text: string): { statements: CsvStatement[]; errors: string[] } {
  const rows = csvRows(text);
  const errors: string[] = [];
  if (rows.length < 2) return { statements: [], errors: ['The file has no data rows.'] };
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const missing = [
    'account_number',
    'statement_date',
    'period_end',
    'opening_balance',
    'closing_balance',
    'line_type',
    'description',
    'amount',
  ].filter((c) => !header.includes(c));
  if (missing.length)
    return { statements: [], errors: [`Missing column(s): ${missing.join(', ')}.`] };
  const col = (r: string[], name: string) => {
    const i = header.indexOf(name);
    return i >= 0 ? (r[i] ?? '').trim() : '';
  };
  const num = (v: string) => (v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : NaN);
  const byKey = new Map<string, CsvStatement>();
  rows.slice(1).forEach((r, idx) => {
    const n = idx + 2;
    const accountNumber = col(r, 'account_number');
    const statementDate = parseDate(col(r, 'statement_date'));
    const periodEnd = parseDate(col(r, 'period_end'));
    const periodStartRaw = col(r, 'period_start');
    const periodStart = periodStartRaw ? parseDate(periodStartRaw) : null;
    const opening = parseAmountCents(col(r, 'opening_balance'));
    const closing = parseAmountCents(col(r, 'closing_balance'));
    const amount = parseAmountCents(col(r, 'amount'));
    const lineType = col(r, 'line_type').toLowerCase();
    const service = (col(r, 'service') || 'other').toLowerCase();
    const unitRaw = col(r, 'unit');
    const unit =
      unitRaw === ''
        ? null
        : (({ kl: 'kL', kwh: 'kWh', days: 'days', units: 'units' } as const)[
            unitRaw.toLowerCase() as 'kl'
          ] ?? undefined);
    const readingTypeRaw = col(r, 'reading_type').toLowerCase();
    const quantity = num(col(r, 'quantity'));
    const rate = num(col(r, 'rate'));
    const rPrev = num(col(r, 'reading_previous'));
    const rCur = num(col(r, 'reading_current'));
    const lineDateRaw = col(r, 'line_date');
    const lineDate = lineDateRaw ? parseDate(lineDateRaw) : null;
    const problems: string[] = [];
    if (!accountNumber) problems.push('account_number is empty');
    if (!statementDate) problems.push('statement_date is not a date');
    if (!periodEnd) problems.push('period_end is not a date');
    if (periodStartRaw && !periodStart) problems.push('period_start is not a date');
    if (opening === null) problems.push('opening_balance is not an amount');
    if (closing === null) problems.push('closing_balance is not an amount');
    if (amount === null) problems.push('amount is not an amount');
    if (!LINE_TYPES.has(lineType))
      problems.push(`line_type "${lineType}" is not one of ${[...LINE_TYPES].join('/')}`);
    if (!SERVICES.has(service))
      problems.push(`service "${service}" is not one of ${[...SERVICES].join('/')}`);
    if (unit === undefined) problems.push(`unit "${unitRaw}" is not kL/kWh/days/units`);
    if ([quantity, rate, rPrev, rCur].some((v) => Number.isNaN(v)))
      problems.push('a numeric column is not a number');
    if (readingTypeRaw && !['actual', 'estimated'].includes(readingTypeRaw))
      problems.push('reading_type must be actual or estimated');
    if (lineDateRaw && !lineDate) problems.push('line_date is not a date');
    if (!col(r, 'description')) problems.push('description is empty');
    if (problems.length) {
      errors.push(`Row ${n}: ${problems.join('; ')}.`);
      return;
    }
    const key = `${accountNumber}|${statementDate}|${periodEnd}`;
    let st = byKey.get(key);
    if (!st) {
      st = {
        accountNumber,
        statementDate: statementDate!,
        periodStart,
        periodEnd: periodEnd!,
        openingCents: opening!,
        closingCents: closing!,
        lines: [],
      };
      byKey.set(key, st);
    } else if (st.openingCents !== opening || st.closingCents !== closing) {
      errors.push(
        `Row ${n}: opening/closing balance differs from earlier rows of the same statement.`,
      );
      return;
    }
    st.lines.push({
      lineType: lineType as ParsedLine['lineType'],
      service: service as ParsedLine['service'],
      description: col(r, 'description').slice(0, 300),
      amountCents: amount!,
      quantity,
      unit: unit ?? null,
      rate,
      meterNumber: col(r, 'meter_number') || null,
      readingPrevious: rPrev,
      readingCurrent: rCur,
      readingType: (readingTypeRaw || null) as 'actual' | 'estimated' | null,
      lineDate,
      reference: col(r, 'reference') || null,
    });
  });
  return { statements: [...byKey.values()], errors };
}
