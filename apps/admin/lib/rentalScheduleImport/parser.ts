// Generic rental-schedule parser and reconciliation engine.
//
// Turns one worksheet of a landlord's rental schedule into classified rows: ownership-entity
// headings, property headings and addresses, tenant records, vacant units, blank placeholders,
// subtotals, group totals, notes, hidden rows and a summary block. Structure is detected from
// the sheet itself -- header synonyms, section codes, "SUBTOTAL"/"TOTAL"/"Summary" labels and
// what follows each text-only row -- never from fixed row numbers, so schedules laid out
// differently import through the same code.
//
// Every derived column is recalculated with exact decimal arithmetic and compared with the
// sheet's displayed (cached) value and with the formula that produced it. Differences are
// reported as issues; nothing here corrects, posts or invents a figure. A record's source
// worksheet and row are carried through as provenance, and the sheet's own reference number is
// treated as a label only (schedules repeat and skip them).

import type { XlsxCell, XlsxRow, XlsxSheet } from './xlsxReader';
import { XLSX_LIMITS, columnIndex, columnLetters } from './xlsxReader';

/** Fourth review: bounds on structures the parser compares pairwise. A real schedule has a few dozen
 *  sections and summary lines. */
const MAX_SECTIONS = 300;
const MAX_SUMMARY_LINES = 300;
import {
  HALF_CENT,
  absMicro,
  formatMicro,
  parseMicro,
  percentOf,
  sumMicro,
  type Micro,
} from './decimal';

export const AMOUNT_FIELDS = [
  'openingBalance',
  'basicRent',
  'totalRental',
  'water',
  'electricity',
  'otherExpenses',
  'vatOnExpenses',
  'totalExpense',
  'deposit',
  'suspense',
  'total',
  'receipt',
  'outstandingBalance',
] as const;
export type AmountField = (typeof AMOUNT_FIELDS)[number];
export type ScheduleField = 'ref' | 'tenant' | 'vatPercent' | AmountField;

/** Fields the sheet derives from others; the rest are inputs typed by the landlord. */
export const DERIVED_FIELDS: ReadonlyArray<AmountField> = [
  'totalRental',
  'vatOnExpenses',
  'totalExpense',
  'total',
  'outstandingBalance',
];

const HEADER_SYNONYMS: Record<ScheduleField, string[]> = {
  ref: ['no', 'no.', 'nr', 'ref', 'ref no', 'reference', '#'],
  tenant: ['tenant', 'tenants', 'tenant name', 'description', 'lessee'],
  openingBalance: ['opening balance', 'opening bal', 'balance b/f', 'b/f', 'brought forward'],
  basicRent: ['basic rent', 'basic rental', 'rent'],
  vatPercent: ['vat %', 'vat%', 'vat percent', 'vat rate'],
  totalRental: ['total rental', 'total rent', 'rental incl vat'],
  water: ['water'],
  electricity: ['electricity', 'electric', 'lights'],
  otherExpenses: ['other expenses', 'other expense', 'sundries'],
  vatOnExpenses: ['vat on expenses', 'vat on expense', 'expense vat'],
  totalExpense: ['total expense', 'total expenses'],
  deposit: ['deposit', 'deposits'],
  suspense: ['suspense'],
  total: ['total', 'total due'],
  receipt: ['receipt', 'receipts', 'paid', 'payments'],
  outstandingBalance: ['outstanding balance', 'outstanding', 'closing balance', 'balance c/f'],
};

export type RowKind =
  | 'title'
  | 'column_header'
  | 'entity_heading'
  | 'property_heading'
  | 'property_address'
  | 'record'
  | 'subtotal'
  | 'group_total'
  | 'section_note'
  | 'summary_heading'
  | 'summary_line'
  | 'summary_total'
  | 'hidden'
  | 'empty';

export type RecordClass = 'tenant' | 'vacant' | 'placeholder' | 'ambiguous_label';

export type VatTreatment = { kind: 'explicit'; percent: Micro } | { kind: 'unspecified' };

export interface FieldValue {
  /** Displayed (cached) value, exact. Null when the cell is blank. */
  displayed: Micro | null;
  /** Formula without "=", or null when typed or blank. */
  formula: string | null;
  /** Non-numeric text found in an amount column (e.g. a stray space), kept for evidence. */
  text: string | null;
}

export interface ParsedRecord {
  sourceRow: number;
  sourceKey: string;
  ref: number | null;
  refFormula: string | null;
  rawName: string | null;
  tenantName: string | null;
  unitCodes: string[];
  areaM2: Micro | null;
  recordClass: RecordClass;
  zeroActivity: boolean;
  entity: string | null;
  property: string | null;
  propertyAddress: string | null;
  summaryGroup: string | null;
  vat: VatTreatment;
  fields: Record<AmountField, FieldValue>;
  /** Independent recalculation of the derived fields. */
  calculated: Record<
    'totalRental' | 'vatOnExpenses' | 'totalExpense' | 'total' | 'outstandingBalance',
    Micro
  >;
  annotations: Record<string, string>;
}

export interface ParsedSection {
  key: string;
  entity: string | null;
  property: string | null;
  propertyAddress: string | null;
  summaryGroup: string | null;
  headingRow: number | null;
  records: ParsedRecord[];
  subtotalRow: number | null;
  subtotalDisplayed: Partial<Record<AmountField, Micro | null>>;
  notes: Array<{ row: number; text: string }>;
  expected: Record<AmountField, Micro>;
}

export interface SummaryLine {
  row: number;
  label: string;
  matchedGroup: string | null;
  displayed: Partial<Record<AmountField, Micro | null>>;
  expected: Record<AmountField, Micro> | null;
}

export type IssueSeverity = 'error' | 'warning' | 'info';

export interface ScheduleIssue {
  code:
    | 'missing_formula_result'
    | 'value_mismatch'
    | 'formula_unexpected_reference'
    | 'suspense_sign_inconsistent'
    | 'non_numeric_amount'
    | 'vat_unspecified'
    | 'vat_rent_zero_expense_vat_charged'
    | 'vacant_with_amount'
    | 'subtotal_missing_value'
    | 'subtotal_mismatch'
    | 'group_total_missing_value'
    | 'group_total_mismatch'
    | 'summary_missing_value'
    | 'summary_mismatch'
    | 'summary_total_mismatch'
    | 'summary_line_unmatched'
    | 'duplicate_reference'
    | 'missing_reference'
    | 'hidden_row_content'
    | 'credit_balance'
    | 'opening_credit_used'
    | 'negative_amount'
    | 'receipt_equals_deposit'
    | 'section_without_receipts'
    | 'rounding_residual'
    | 'blank_placeholder'
    | 'ambiguous_label'
    | 'section_without_property'
    | 'external_links_ignored';
  severity: IssueSeverity;
  row: number | null;
  field: AmountField | null;
  message: string;
  displayed?: string | null;
  expected?: string | null;
  difference?: string | null;
}

export interface ParsedSchedule {
  sheetName: string;
  title: string | null;
  headerRow: number;
  columns: Partial<Record<ScheduleField, string>>;
  rows: Array<{ row: number; kind: RowKind; hidden: boolean; label: string | null }>;
  sections: ParsedSection[];
  records: ParsedRecord[];
  groupTotals: Array<{
    row: number;
    group: string | null;
    displayed: Partial<Record<AmountField, Micro | null>>;
    expected: Record<AmountField, Micro>;
  }>;
  summary: {
    headingRow: number | null;
    lines: SummaryLine[];
    totalRow: number | null;
    totalDisplayed: Partial<Record<AmountField, Micro | null>>;
  };
  grandExpected: Record<AmountField, Micro>;
  issues: ScheduleIssue[];
  counts: {
    records: number;
    numberedOrNamed: number;
    named: number;
    tenants: number;
    vacant: number;
    placeholders: number;
    ambiguousLabels: number;
    zeroActivityNamed: number;
  };
  /** Expense VAT rate taken from the sheet's own formula, or assumed. */
  expenseVatPercent: { value: Micro; source: 'formula' | 'assumed' };
}

export class ScheduleParseError extends Error {
  constructor(
    message: string,
    readonly code: 'header_not_found' | 'tenant_column_missing' | 'too_complex',
  ) {
    super(message);
    this.name = 'ScheduleParseError';
  }
}

// ---------------------------------------------------------------------------------------------
// helpers

const normalizeHeader = (s: string) =>
  s.toLowerCase().replace(/\s+/g, ' ').replace(/[:]+$/, '').trim();

export const normalizeName = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const GROUP_STOP_WORDS = new Set([
  'pty',
  'ltd',
  'limited',
  'cc',
  'inc',
  'the',
  'properties',
  'property',
  'proprietary',
]);
const groupTokens = (s: string) =>
  normalizeName(s)
    .split(' ')
    .filter((t) => t && !GROUP_STOP_WORDS.has(t));

/** Cell text the parser reasons about is capped: no rental-schedule cell needs more, and every regex
 *  downstream then runs on a bounded input (third review, F1). */
const MAX_CELL_TEXT = 1000;
const clip = (s: string, n = MAX_CELL_TEXT) => (s.length > n ? `${s.slice(0, n)}…` : s);

function cellText(cell: XlsxCell | undefined): string | null {
  if (!cell || cell.raw === null) return null;
  if (cell.type !== 'string') return null;
  const t = cell.raw
    .slice(0, MAX_CELL_TEXT * 2)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CELL_TEXT);
  return t === '' ? null : t;
}

function cellNumber(cell: XlsxCell | undefined): Micro | null {
  if (!cell || cell.type !== 'number') return null;
  return parseMicro(cell.raw);
}

function isTypedInput(cell: XlsxCell | undefined): boolean {
  return (
    !!cell &&
    cell.formula === null &&
    cell.type !== 'empty' &&
    !(cell.type === 'string' && (cell.raw ?? '').trim() === '')
  );
}

/** Column letters referenced by a formula, with ranges expanded. */
export function formulaColumns(formula: string): Set<string> {
  const cols = new Set<string>();
  const seen = new Set<string>();
  const re = /\$?([A-Z]{1,3})\$?\d+(?::\$?([A-Z]{1,3})\$?\d+)?/g;
  for (const m of formula.toUpperCase().matchAll(re)) {
    const key = `${m[1]}:${m[2] ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const from = columnIndex(m[1]!);
    const to = m[2] ? columnIndex(m[2]) : from;
    // Fourth review: only the columns the reader reads matter; a range like A1:ZZZ1 no longer
    // expands to 18,278 columns per occurrence.
    const lo = Math.min(from, to);
    const hi = Math.min(Math.max(from, to), XLSX_LIMITS.maxColumns + 1);
    if (lo > hi) cols.add(columnLetters(lo)); // a reference beyond the read columns is still recorded
    for (let c = lo; c <= hi; c++) cols.add(columnLetters(c));
  }
  return cols;
}

// Quantifiers are bounded and descriptions are truncated first (third review, F1: unbounded runs made
// a single 32,000-character cell take 12.8 s).
const UNIT_RE =
  /(?:^|[\s\-–(,])([A-Z]{1,2})\s?(\d{1,3})((?:\s{0,3}\+\s{0,3}(?:[A-Z]{1,2})?\s?\d{1,3}){0,12})\s{0,3}(?:\(\s{0,3}([\d.,]{1,20})\s{0,3}(?:m²|m2|m�|sqm|m)\s{0,3}\)|\))?/i;
const AREA_RE = /\(?\s{0,3}(\d[\d.,]{0,19})\s{0,3}(?:m²|m2|m�|sqm)\s{0,3}\)?/i;
/** Longest description the parser looks at (the database keeps 300 characters of it). */
const MAX_DESCRIPTION = 300;
const PREMISES_LABEL_RE =
  /^(main\s+house|house|cottage|flat|garage|store|storeroom|shop|office|room|yard|land)\b/i;

/** Splits "EXAMPLE TRADERS - G2 + 3(95.25M²)" into name, unit codes and area. */
export function parseTenantDescription(raw: string): {
  tenantName: string | null;
  unitCodes: string[];
  areaM2: Micro | null;
  isVacant: boolean;
} {
  const text = raw
    .slice(0, MAX_DESCRIPTION * 2)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DESCRIPTION);
  const isVacant = /^vacant\b/i.test(text);
  let unitCodes: string[] = [];
  let areaM2: Micro | null = null;
  let namePart = text;
  const m = UNIT_RE.exec(text);
  // Only accept a unit code that sits after the start of the description (or is the whole of a
  // vacant description), so ordinary words are never mistaken for unit numbers.
  if (m && (m.index > 0 || isVacant)) {
    const prefix = m[1]!.toUpperCase();
    unitCodes = [`${prefix}${Number(m[2])}`];
    for (const part of (m[3] ?? '')
      .split('+')
      .map((p) => p.trim())
      .filter(Boolean)) {
      const pm = /^([A-Z]{1,2})?\s?(\d{1,3})$/i.exec(part);
      if (pm) unitCodes.push(`${(pm[1] ?? prefix).toUpperCase()}${Number(pm[2])}`);
    }
    if (m[4]) areaM2 = parseMicro(m[4].replace(/,/g, ''));
    namePart = text.slice(0, m.index);
  }
  if (areaM2 === null) {
    const a = AREA_RE.exec(text);
    if (a) areaM2 = parseMicro(a[1]!.replace(/,/g, ''));
  }
  // Trailing separators trimmed with a loop, not an end-anchored regex (backtracking, F1).
  let end = namePart.length;
  while (end > 0 && ' \t-–(,'.includes(namePart[end - 1]!)) end--;
  namePart = namePart.slice(0, end).trim();
  const tenantName = isVacant ? null : namePart || null;
  return { tenantName, unitCodes, areaM2, isVacant };
}

const emptyAmounts = (): Record<AmountField, Micro> =>
  Object.fromEntries(AMOUNT_FIELDS.map((f) => [f, 0n])) as Record<AmountField, Micro>;

function addInto(target: Record<AmountField, Micro>, source: Record<AmountField, Micro>) {
  for (const f of AMOUNT_FIELDS) target[f] += source[f];
}

/** The record's per-field values used for totals: inputs as displayed, derived fields as
 *  recalculated (the sheet's own derived cells are what is being checked). */
export function recordAmounts(r: ParsedRecord): Record<AmountField, Micro> {
  const out = emptyAmounts();
  for (const f of AMOUNT_FIELDS) {
    out[f] =
      (DERIVED_FIELDS.includes(f)
        ? r.calculated[f as keyof ParsedRecord['calculated']]
        : r.fields[f].displayed) ?? 0n;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// header detection

function detectHeader(sheet: XlsxSheet): {
  headerRow: number;
  columns: Partial<Record<ScheduleField, string>>;
} {
  for (const row of sheet.rows.slice(0, 40)) {
    const columns: Partial<Record<ScheduleField, string>> = {};
    for (const cell of Object.values(row.cells)) {
      const text = cellText(cell);
      if (!text) continue;
      const norm = normalizeHeader(text);
      for (const [field, synonyms] of Object.entries(HEADER_SYNONYMS) as Array<
        [ScheduleField, string[]]
      >) {
        if (!columns[field] && synonyms.includes(norm)) {
          columns[field] = cell.column;
          break;
        }
      }
    }
    const matched = Object.keys(columns).length;
    if (matched >= 5 && columns.tenant) {
      if (!columns.ref) {
        const left = columnIndex(columns.tenant) - 1;
        if (left >= 1) columns.ref = columnLetters(left);
      }
      return { headerRow: row.row, columns };
    }
  }
  throw new ScheduleParseError(
    'No rental-schedule header row (Tenant, Basic Rent, ...) was found',
    'header_not_found',
  );
}

// ---------------------------------------------------------------------------------------------
// main entry point

export function parseRentalSchedule(sheet: XlsxSheet): ParsedSchedule {
  const { headerRow, columns } = detectHeader(sheet);
  const col = (f: ScheduleField) => columns[f];
  const get = (row: XlsxRow, f: ScheduleField) => {
    const c = col(f);
    return c ? row.cells[c] : undefined;
  };
  const amountColumns = AMOUNT_FIELDS.map((f) => col(f)).filter((c): c is string => !!c);
  const knownColumns = new Set(Object.values(columns));
  const issues: ScheduleIssue[] = [];

  const issue = (i: ScheduleIssue) => issues.push(i);

  // Expense VAT rate: read from the sheet's own VAT-on-expenses formula when it has one.
  let expenseVatPercent: ParsedSchedule['expenseVatPercent'] = {
    value: 15_000_000n,
    source: 'assumed',
  };
  for (const row of sheet.rows) {
    const f = get(row, 'vatOnExpenses')?.formula;
    const m = f ? /\*\s*(\d+(?:\.\d+)?)\s*%/.exec(f) : null;
    if (m) {
      expenseVatPercent = { value: parseMicro(m[1]!)!, source: 'formula' };
      break;
    }
  }

  const title =
    sheet.rows
      .filter((r) => r.row < headerRow)
      .flatMap((r) => Object.values(r.cells).map(cellText))
      .find((t): t is string => !!t) ?? null;

  // ---- first pass: coarse row facts
  interface RowFacts {
    row: XlsxRow;
    refText: string | null;
    refNumber: Micro | null;
    name: string | null;
    hasTypedAmount: boolean;
    hasAnyAmountCell: boolean;
    meaningful: boolean;
  }
  const facts: RowFacts[] = sheet.rows
    .filter((r) => r.row > headerRow)
    .map((row) => {
      const refCell = get(row, 'ref');
      const refText = cellText(refCell);
      const refNumber = cellNumber(refCell);
      const name = cellText(get(row, 'tenant'));
      const amountCells = [...amountColumns, col('vatPercent')]
        .filter(Boolean)
        .map((c) => row.cells[c!]);
      const hasTypedAmount = amountCells.some((c) => isTypedInput(c) && c!.type === 'number');
      const hasAnyAmountCell = amountCells.some((c) => !!c);
      const meaningful = !!refText || refNumber !== null || !!name || hasTypedAmount;
      return { row, refText, refNumber, name, hasTypedAmount, hasAnyAmountCell, meaningful };
    });

  const nextMeaningful = (i: number) => {
    for (let j = i + 1; j < facts.length; j++)
      if (facts[j]!.meaningful && !facts[j]!.row.hidden) return facts[j]!;
    return null;
  };
  const isRecordLike = (f: RowFacts | null) =>
    !!f &&
    !f.row.hidden &&
    (f.refNumber !== null ||
      (!!f.name && f.hasTypedAmount) ||
      (!f.name && f.hasAnyAmountCell && !f.refText));

  const rowsOut: ParsedSchedule['rows'] = [];
  for (const r of sheet.rows.filter((x) => x.row < headerRow)) {
    rowsOut.push({
      row: r.row,
      kind: Object.keys(r.cells).length ? 'title' : 'empty',
      hidden: r.hidden,
      label: Object.values(r.cells).map(cellText).find(Boolean) ?? null,
    });
  }
  rowsOut.push({ row: headerRow, kind: 'column_header', hidden: false, label: null });

  const sections: ParsedSection[] = [];
  const records: ParsedRecord[] = [];
  const groupTotals: ParsedSchedule['groupTotals'] = [];
  const summaryLines: SummaryLine[] = [];
  let summaryHeadingRow: number | null = null;
  let summaryTotalRow: number | null = null;
  let summaryTotalDisplayed: Partial<Record<AmountField, Micro | null>> = {};

  let entity: string | null = null;
  let current: ParsedSection | null = null;
  let lastClosed: ParsedSection | null = null;
  let lastKind: RowKind | null = null;
  let inSummary = false;
  let sectionsSinceEntity: ParsedSection[] = [];

  const displayedAmounts = (row: XlsxRow) => {
    const out: Partial<Record<AmountField, Micro | null>> = {};
    for (const f of AMOUNT_FIELDS) {
      const c = get(row, f);
      out[f] = c ? cellNumber(c) : null;
    }
    return out;
  };

  const openSection = (property: string | null, headingRow: number | null): ParsedSection => {
    const s: ParsedSection = {
      key: `S${sections.length + 1}`,
      entity,
      property,
      propertyAddress: null,
      summaryGroup: null,
      headingRow,
      records: [],
      subtotalRow: null,
      subtotalDisplayed: {},
      notes: [],
      expected: emptyAmounts(),
    };
    sections.push(s);
    sectionsSinceEntity.push(s);
    return s;
  };

  for (let i = 0; i < facts.length; i++) {
    const f = facts[i]!;
    const { row } = f;
    const nameLower = (f.name ?? '').toLowerCase();
    let kind: RowKind;

    if (row.hidden) {
      kind = 'hidden';
      const content = Object.values(row.cells)
        .map(
          (c) =>
            cellText(c) ?? (c.formula ? clip(`=${c.formula}`, 200) : c.raw && clip(c.raw, 200)),
        )
        .filter(Boolean)
        .join(' | ')
        .slice(0, 1000);
      if (content) {
        issue({
          code: 'hidden_row_content',
          severity: 'warning',
          row: row.row,
          field: null,
          message: `Hidden row contains: ${content}`,
        });
      }
    } else if (!f.meaningful) {
      kind = 'empty';
    } else if (/^summary$/i.test(f.name ?? '') || /^summary$/i.test(f.refText ?? '')) {
      kind = 'summary_heading';
      summaryHeadingRow = row.row;
      inSummary = true;
      current = null;
    } else if (inSummary) {
      if (/^(grand\s+)?total$/i.test(f.name ?? '')) {
        kind = 'summary_total';
        summaryTotalRow = row.row;
        summaryTotalDisplayed = displayedAmounts(row);
        inSummary = false;
      } else {
        kind = 'summary_line';
        summaryLines.push({
          row: row.row,
          label: f.name ?? f.refText ?? '',
          matchedGroup: null,
          displayed: displayedAmounts(row),
          expected: null,
        });
      }
    } else if (/^sub\s*-?\s*total$/i.test(nameLower)) {
      kind = 'subtotal';
      const target: ParsedSection | null = current ?? lastClosed;
      if (target) {
        target.subtotalRow = row.row;
        target.subtotalDisplayed = displayedAmounts(row);
        lastClosed = target;
      }
      current = null;
    } else if (/^(grand\s+)?total$/i.test(nameLower)) {
      kind = 'group_total';
      const expected = emptyAmounts();
      for (const s of sectionsSinceEntity) addInto(expected, s.expected);
      groupTotals.push({ row: row.row, group: entity, displayed: displayedAmounts(row), expected });
      current = null;
    } else if (f.refText && f.refText.length > 2 && !f.name && f.refNumber === null) {
      kind = 'entity_heading';
      entity = f.refText;
      current = null;
      lastClosed = null;
      sectionsSinceEntity = [];
    } else if (f.refText && f.refText.length <= 2 && f.name && !f.hasTypedAmount) {
      kind = 'property_heading';
      current = openSection(f.name, row.row);
    } else if (f.name && f.refNumber === null && !f.refText && !f.hasTypedAmount) {
      // Text-only row: an address under a heading, a new heading, or a note on the last section.
      if (lastKind === 'property_heading' && current && current.records.length === 0) {
        kind = 'property_address';
        current.propertyAddress = f.name;
      } else if (isRecordLike(nextMeaningful(i))) {
        kind = 'property_heading';
        current = openSection(f.name, row.row);
      } else {
        kind = 'section_note';
        (current ?? lastClosed)?.notes.push({ row: row.row, text: f.name });
      }
    } else {
      kind = 'record';
      if (!current) current = openSection(null, null);
      const rec = buildRecord(row, f.name, f.refNumber, current);
      current.records.push(rec);
      records.push(rec);
      // Expected subtotal accumulates as records arrive (group totals read it later).
      addInto(current.expected, recordAmounts(rec));
    }
    rowsOut.push({ row: row.row, kind, hidden: row.hidden, label: f.name ?? f.refText });
    if (kind !== 'empty') lastKind = kind;
  }

  function buildRecord(
    row: XlsxRow,
    name: string | null,
    refNumber: Micro | null,
    section: ParsedSection,
  ): ParsedRecord {
    const fields = {} as Record<AmountField, FieldValue>;
    for (const fld of AMOUNT_FIELDS) {
      const c = get(row, fld);
      const text = c && c.type === 'string' && c.raw !== null ? clip(c.raw, 200) : null;
      fields[fld] = { displayed: cellNumber(c), formula: c?.formula ?? null, text };
      if (text !== null) {
        issue({
          code: 'non_numeric_amount',
          severity: 'warning',
          row: row.row,
          field: fld,
          message: `Text ${JSON.stringify(text)} in the ${fld} column was treated as blank`,
        });
      }
    }
    const vatCell = get(row, 'vatPercent');
    const vatValue = cellNumber(vatCell);
    const vat: VatTreatment =
      vatValue === null ? { kind: 'unspecified' } : { kind: 'explicit', percent: vatValue };
    const v = (fld: AmountField) => fields[fld].displayed ?? 0n;
    const basic = v('basicRent');
    const totalRental = vat.kind === 'explicit' ? basic + percentOf(basic, vat.percent) : basic;
    const expenseBase = v('water') + v('electricity') + v('otherExpenses');
    const vatOnExpenses = percentOf(expenseBase, expenseVatPercent.value);
    const totalExpense = expenseBase + vatOnExpenses;
    const total = totalRental + totalExpense - v('suspense');
    const outstandingBalance = v('openingBalance') + total + v('receipt');

    const desc = name
      ? parseTenantDescription(name)
      : { tenantName: null, unitCodes: [], areaM2: null, isVacant: false };
    const inputsZero = (
      [
        'openingBalance',
        'basicRent',
        'water',
        'electricity',
        'otherExpenses',
        'deposit',
        'suspense',
        'receipt',
      ] as const
    ).every((fld) => (fields[fld].displayed ?? 0n) === 0n);
    let recordClass: RecordClass;
    if (!name) recordClass = 'placeholder';
    else if (desc.isVacant) recordClass = 'vacant';
    else if (PREMISES_LABEL_RE.test(name) || /^[A-Z]{1,3}$/.test(name))
      recordClass = 'ambiguous_label';
    else recordClass = 'tenant';

    const annotations: Record<string, string> = {};
    for (const [letter, cell] of Object.entries(row.cells)) {
      if (knownColumns.has(letter) || cell.raw === null) continue;
      annotations[letter] = clip(cell.formula ? `=${cell.formula} -> ${cell.raw}` : cell.raw, 500);
    }

    return {
      sourceRow: row.row,
      sourceKey: `${sheet.name}!R${row.row}`,
      ref: refNumber === null ? null : Number(formatMicro(refNumber, 0)),
      refFormula: get(row, 'ref')?.formula ?? null,
      rawName: name,
      tenantName: desc.tenantName,
      unitCodes: desc.unitCodes,
      areaM2: desc.areaM2,
      recordClass,
      zeroActivity: inputsZero,
      entity: section.entity,
      property: section.property,
      propertyAddress: section.propertyAddress,
      summaryGroup: null,
      vat,
      fields,
      calculated: { totalRental, vatOnExpenses, totalExpense, total, outstandingBalance },
      annotations,
    };
  }

  // ---- summary-group resolution: a summary line names either an ownership entity or a
  // stand-alone section (a building listed on its own line).
  const groupKeyFor = (s: ParsedSection) => s.entity;
  if (sections.length > MAX_SECTIONS || summaryLines.length > MAX_SUMMARY_LINES) {
    throw new ScheduleParseError(
      'The schedule has too many sections or summary lines to reconcile',
      'too_complex',
    );
  }
  // Tokens are computed once (fourth review: recomputing them per pair made matching quadratic).
  const sectionByKey = new Map<string, ParsedSection>();
  for (const s of sections) {
    if (!s.property) continue;
    const k = groupTokens(s.property).join(' ');
    if (!sectionByKey.has(k)) sectionByKey.set(k, s);
  }
  const entityTokens = [...new Set(sections.map(groupKeyFor).filter((e): e is string => !!e))].map(
    (e) => {
      const tokens = groupTokens(e);
      return { entity: e, tokens, set: new Set(tokens) };
    },
  );
  const entityByKey = new Map<string, string>();
  for (const e of entityTokens) {
    const k = e.tokens.join(' ');
    if (!entityByKey.has(k)) entityByKey.set(k, e.entity);
  }
  for (const line of summaryLines) {
    const tokens = groupTokens(line.label);
    const tokenKey = tokens.join(' ');
    const bySection = sectionByKey.get(tokenKey);
    if (bySection) {
      line.matchedGroup = `property:${bySection.property}`;
      continue;
    }
    const lineSet = new Set(tokens);
    const byEntity =
      entityByKey.get(tokenKey) ??
      entityTokens.find(({ tokens: et, set: eSet }) => {
        if (et.length === 0 || tokens.length === 0) return false;
        return et.every((t) => lineSet.has(t)) || tokens.every((t) => eSet.has(t));
      })?.entity;
    line.matchedGroup = byEntity ? `entity:${byEntity}` : null;
  }
  const standaloneProperties = new Set(
    summaryLines
      .filter((l) => l.matchedGroup?.startsWith('property:'))
      .map((l) => l.matchedGroup!.slice('property:'.length)),
  );
  for (const s of sections) {
    s.summaryGroup =
      s.property && standaloneProperties.has(s.property)
        ? `property:${s.property}`
        : s.entity
          ? `entity:${s.entity}`
          : null;
    if (s.summaryGroup?.startsWith('property:')) s.entity = null; // own summary line: entity unassigned
    for (const r of s.records) {
      r.summaryGroup = s.summaryGroup;
      r.entity = s.entity;
    }
  }
  const groupExpected = (group: string) => {
    const out = emptyAmounts();
    for (const s of sections) if (s.summaryGroup === group) addInto(out, s.expected);
    return out;
  };
  for (const line of summaryLines) {
    if (!line.matchedGroup) {
      issue({
        code: 'summary_line_unmatched',
        severity: 'warning',
        row: line.row,
        field: null,
        message: `Summary line "${line.label}" does not match any section or ownership entity`,
      });
      continue;
    }
    line.expected = groupExpected(line.matchedGroup);
  }

  // ---- row-level checks
  const derivedExpect: Array<[AmountField, keyof ParsedRecord['calculated'], Set<string>, string]> =
    [
      [
        'totalRental',
        'totalRental',
        new Set([col('basicRent'), col('vatPercent')].filter(Boolean) as string[]),
        'Basic rent x (1 + VAT %)',
      ],
      [
        'vatOnExpenses',
        'vatOnExpenses',
        new Set(
          [col('water'), col('electricity'), col('otherExpenses')].filter(Boolean) as string[],
        ),
        'VAT on water + electricity + other',
      ],
      [
        'totalExpense',
        'totalExpense',
        new Set(
          [col('water'), col('electricity'), col('otherExpenses'), col('vatOnExpenses')].filter(
            Boolean,
          ) as string[],
        ),
        'Water + electricity + other + VAT',
      ],
      [
        'total',
        'total',
        new Set(
          [col('totalRental'), col('totalExpense'), col('suspense')].filter(Boolean) as string[],
        ),
        'Total rental + total expense - suspense',
      ],
      [
        'outstandingBalance',
        'outstandingBalance',
        new Set([col('openingBalance'), col('total'), col('receipt')].filter(Boolean) as string[]),
        'Opening balance + total + receipt',
      ],
    ];

  for (const r of records) {
    for (const [field, calcKey, expectedCols, label] of derivedExpect) {
      const fv = r.fields[field];
      const calc = r.calculated[calcKey];
      if (fv.formula) {
        const used = formulaColumns(fv.formula);
        const unexpected = [...used].filter((c) => !expectedCols.has(c));
        const missing = [...expectedCols].filter(
          (c) =>
            !used.has(c) &&
            !(field === 'totalRental' && c === col('vatPercent') && r.vat.kind === 'unspecified'),
        );
        if (unexpected.length || (missing.length && field !== 'totalRental')) {
          issue({
            code: 'formula_unexpected_reference',
            severity: 'error',
            row: r.sourceRow,
            field,
            message: `=${fv.formula} uses column(s) ${unexpected.join(', ') || '-'} and omits ${missing.join(', ') || '-'}; expected ${label}`,
          });
        }
        if (
          field === 'total' &&
          col('suspense') &&
          new RegExp(`\\+\\s*\\$?${col('suspense')}\\$?\\d`, 'i').test(fv.formula)
        ) {
          issue({
            code: 'suspense_sign_inconsistent',
            severity: 'warning',
            row: r.sourceRow,
            field,
            message: `=${fv.formula} adds suspense; other rows subtract it`,
          });
        }
      }
      if (fv.displayed === null) {
        if (calc !== 0n && r.recordClass !== 'placeholder') {
          issue({
            code: 'missing_formula_result',
            severity: 'error',
            row: r.sourceRow,
            field,
            message: `${field} is blank; recalculated ${label}`,
            displayed: null,
            expected: formatMicro(calc),
          });
        }
      } else if (absMicro(fv.displayed - calc) >= HALF_CENT) {
        issue({
          code: 'value_mismatch',
          severity: 'error',
          row: r.sourceRow,
          field,
          message: `${field} shows ${formatMicro(fv.displayed)}; recalculated ${label} = ${formatMicro(calc)}`,
          displayed: formatMicro(fv.displayed),
          expected: formatMicro(calc),
          difference: formatMicro(fv.displayed - calc),
        });
      }
    }
    const basic = r.fields.basicRent.displayed ?? 0n;
    for (const f of ['basicRent', 'deposit'] as const) {
      const value = r.fields[f].displayed ?? 0n;
      if (value < 0n) {
        issue({
          code: 'negative_amount',
          severity: 'error',
          row: r.sourceRow,
          field: f,
          message: `Negative ${f === 'basicRent' ? 'basic rent' : 'deposit'} of ${formatMicro(value)} cannot be imported; correct the workbook or skip this section`,
          displayed: formatMicro(value),
        });
      }
    }
    if (r.vat.kind === 'unspecified' && basic !== 0n) {
      issue({
        code: 'vat_unspecified',
        severity: 'warning',
        row: r.sourceRow,
        field: null,
        message: 'Basic rent with a blank VAT % (treated as no VAT; confirm VAT treatment)',
      });
    }
    if (r.vat.kind === 'explicit' && r.vat.percent === 0n && r.calculated.vatOnExpenses !== 0n) {
      issue({
        code: 'vat_rent_zero_expense_vat_charged',
        severity: 'warning',
        row: r.sourceRow,
        field: null,
        message: 'Rent VAT is explicitly 0% but VAT is charged on expenses',
      });
    }
    if (r.recordClass === 'vacant' && (basic !== 0n || r.calculated.total !== 0n)) {
      issue({
        code: 'vacant_with_amount',
        severity: 'error',
        row: r.sourceRow,
        field: 'basicRent',
        message: `Unit marked vacant carries a rental of ${formatMicro(basic)} (asking rent? included in totals)`,
        displayed: formatMicro(basic),
      });
    }
    const out = r.fields.outstandingBalance.displayed ?? r.calculated.outstandingBalance;
    if (
      r.calculated.outstandingBalance !== 0n &&
      absMicro(r.calculated.outstandingBalance) < 50_000n
    ) {
      issue({
        code: 'rounding_residual',
        severity: 'info',
        row: r.sourceRow,
        field: 'outstandingBalance',
        message: `Recalculated outstanding of ${formatMicro(r.calculated.outstandingBalance, 4)} is a rounding residual`,
        expected: formatMicro(r.calculated.outstandingBalance, 4),
      });
    } else if (r.calculated.outstandingBalance <= -HALF_CENT) {
      issue({
        code: 'credit_balance',
        severity: 'info',
        row: r.sourceRow,
        field: 'outstandingBalance',
        message: `Credit balance: recalculated outstanding ${formatMicro(r.calculated.outstandingBalance)} (opening ${formatMicro(r.fields.openingBalance.displayed ?? 0n)}); kept as a credit, not arrears`,
        expected: formatMicro(r.calculated.outstandingBalance),
      });
    } else if ((r.fields.openingBalance.displayed ?? 0n) <= -HALF_CENT) {
      issue({
        code: 'opening_credit_used',
        severity: 'info',
        row: r.sourceRow,
        field: 'openingBalance',
        message: `Opened the month in credit (${formatMicro(r.fields.openingBalance.displayed ?? 0n)}) and ends owing ${formatMicro(r.calculated.outstandingBalance)}`,
        expected: formatMicro(r.calculated.outstandingBalance),
      });
    }
    void out;
    const receipt = r.fields.receipt.displayed ?? 0n;
    const deposit = r.fields.deposit.displayed ?? 0n;
    if (receipt !== 0n && deposit !== 0n && -receipt === deposit && r.calculated.total === 0n) {
      issue({
        code: 'receipt_equals_deposit',
        severity: 'warning',
        row: r.sourceRow,
        field: 'receipt',
        message: `Receipt of ${formatMicro(-receipt)} equals the deposit and no charges were raised; the receipt may be the deposit itself`,
      });
    }
    if (r.recordClass === 'placeholder') {
      issue({
        code: 'blank_placeholder',
        severity: 'info',
        row: r.sourceRow,
        field: null,
        message: `Blank placeholder row${r.ref !== null ? ` (reference ${r.ref})` : ''}; not imported`,
      });
    }
    if (r.recordClass === 'ambiguous_label') {
      issue({
        code: 'ambiguous_label',
        severity: 'warning',
        row: r.sourceRow,
        field: null,
        message: `"${r.rawName}" may be a premises label rather than a tenant; confirm before importing as a tenant`,
      });
    }
  }

  // ---- references: labels only; duplicates and gaps reported
  const refRows = new Map<number, number[]>();
  for (const r of records)
    if (r.ref !== null) refRows.set(r.ref, [...(refRows.get(r.ref) ?? []), r.sourceRow]);
  for (const [ref, rowsWithRef] of refRows) {
    if (rowsWithRef.length > 1) {
      issue({
        code: 'duplicate_reference',
        severity: 'warning',
        row: rowsWithRef[0]!,
        field: null,
        message: `Reference number ${ref} is used on rows ${rowsWithRef.join(', ')}`,
      });
    }
  }
  const refs = [...refRows.keys()].filter((n) => n > 0).sort((a, b) => a - b);
  if (refs.length) {
    const gaps: number[] = [];
    for (let n = refs[0]!; n <= refs[refs.length - 1]!; n++) if (!refRows.has(n)) gaps.push(n);
    if (gaps.length)
      issue({
        code: 'missing_reference',
        severity: 'info',
        row: null,
        field: null,
        message: `Reference numbers not used: ${gaps.join(', ')}`,
      });
  }

  // ---- sections: subtotals, missing properties, receipts
  for (const s of sections) {
    if (!s.property && s.records.length) {
      issue({
        code: 'section_without_property',
        severity: 'warning',
        row: s.records[0]!.sourceRow,
        field: null,
        message: `Records under "${s.entity ?? 'no heading'}" have no property heading; the physical property must be confirmed`,
      });
    }
    const charged = s.records.some((r) => r.calculated.total !== 0n);
    if (charged && s.records.every((r) => (r.fields.receipt.displayed ?? 0n) === 0n)) {
      issue({
        code: 'section_without_receipts',
        severity: 'warning',
        row: s.headingRow ?? s.records[0]?.sourceRow ?? null,
        field: 'receipt',
        message: `No receipts are recorded anywhere in "${s.property ?? s.entity ?? s.key}" although charges were raised`,
      });
    }
    if (s.subtotalRow === null) continue;
    for (const f of AMOUNT_FIELDS) {
      const shown = s.subtotalDisplayed[f] ?? null;
      const exp = s.expected[f];
      if (shown === null) {
        if (exp !== 0n)
          issue({
            code: 'subtotal_missing_value',
            severity: 'error',
            row: s.subtotalRow,
            field: f,
            message: `Subtotal for "${s.property ?? s.entity}" has no ${f}; recalculated ${formatMicro(exp)}`,
            displayed: null,
            expected: formatMicro(exp),
          });
      } else if (absMicro(shown - exp) >= HALF_CENT) {
        issue({
          code: 'subtotal_mismatch',
          severity: 'error',
          row: s.subtotalRow,
          field: f,
          message: `Subtotal ${f} for "${s.property ?? s.entity}" shows ${formatMicro(shown)}; recalculated ${formatMicro(exp)}`,
          displayed: formatMicro(shown),
          expected: formatMicro(exp),
          difference: formatMicro(shown - exp),
        });
      }
    }
  }
  for (const g of groupTotals) {
    for (const f of AMOUNT_FIELDS) {
      const shown = g.displayed[f] ?? null;
      const exp = g.expected[f];
      if (shown === null) {
        if (exp !== 0n)
          issue({
            code: 'group_total_missing_value',
            severity: 'error',
            row: g.row,
            field: f,
            message: `Total for "${g.group}" has no ${f}; recalculated ${formatMicro(exp)}`,
            displayed: null,
            expected: formatMicro(exp),
          });
      } else if (absMicro(shown - exp) >= HALF_CENT) {
        issue({
          code: 'group_total_mismatch',
          severity: 'error',
          row: g.row,
          field: f,
          message: `Total ${f} for "${g.group}" shows ${formatMicro(shown)}; recalculated ${formatMicro(exp)}`,
          displayed: formatMicro(shown),
          expected: formatMicro(exp),
          difference: formatMicro(shown - exp),
        });
      }
    }
  }
  for (const line of summaryLines) {
    if (!line.expected) continue;
    for (const f of AMOUNT_FIELDS) {
      const shown = line.displayed[f] ?? null;
      const exp = line.expected[f];
      if (shown === null) {
        if (exp !== 0n)
          issue({
            code: 'summary_missing_value',
            severity: 'error',
            row: line.row,
            field: f,
            message: `Summary "${line.label}" has no ${f}; recalculated ${formatMicro(exp)}`,
            displayed: null,
            expected: formatMicro(exp),
          });
      } else if (absMicro(shown - exp) >= HALF_CENT) {
        issue({
          code: 'summary_mismatch',
          severity: 'error',
          row: line.row,
          field: f,
          message: `Summary ${f} for "${line.label}" shows ${formatMicro(shown)}; recalculated ${formatMicro(exp)}`,
          displayed: formatMicro(shown),
          expected: formatMicro(exp),
          difference: formatMicro(shown - exp),
        });
      }
    }
  }
  const grandExpected = emptyAmounts();
  for (const s of sections) addInto(grandExpected, s.expected);
  if (summaryTotalRow !== null) {
    for (const f of AMOUNT_FIELDS) {
      const shown = summaryTotalDisplayed[f] ?? null;
      const exp = grandExpected[f];
      if ((shown ?? 0n) !== 0n || exp !== 0n) {
        if (shown === null || absMicro(shown - exp) >= HALF_CENT) {
          issue({
            code: 'summary_total_mismatch',
            severity: 'error',
            row: summaryTotalRow,
            field: f,
            message: `Summary total ${f} shows ${shown === null ? 'blank' : formatMicro(shown)}; recalculated from detail rows ${formatMicro(exp)}`,
            displayed: shown === null ? null : formatMicro(shown),
            expected: formatMicro(exp),
            difference: shown === null ? null : formatMicro(shown - exp),
          });
        }
      }
    }
  }

  const named = records.filter((r) => !!r.rawName);
  return {
    sheetName: sheet.name,
    title,
    headerRow,
    columns,
    rows: rowsOut,
    sections,
    records,
    groupTotals,
    summary: {
      headingRow: summaryHeadingRow,
      lines: summaryLines,
      totalRow: summaryTotalRow,
      totalDisplayed: summaryTotalDisplayed,
    },
    grandExpected,
    issues,
    counts: {
      records: records.length,
      numberedOrNamed: records.filter((r) => r.ref !== null || !!r.rawName).length,
      named: named.length,
      tenants: records.filter((r) => r.recordClass === 'tenant').length,
      vacant: records.filter((r) => r.recordClass === 'vacant').length,
      placeholders: records.filter((r) => r.recordClass === 'placeholder').length,
      ambiguousLabels: records.filter((r) => r.recordClass === 'ambiguous_label').length,
      zeroActivityNamed: named.filter((r) => r.zeroActivity).length,
    },
    expenseVatPercent,
  };
}

/** Sum of a field across records (recalculated values for derived fields). */
export function totalOf(records: ReadonlyArray<ParsedRecord>, field: AmountField): Micro {
  return sumMicro(records.map((r) => recordAmounts(r)[field]));
}
