// Turns a parsed rental schedule into the JSON the database stages (migration 234). All amounts are
// exact decimal strings; nothing is rounded for storage here.

import { AMOUNT_FIELDS, type AmountField, type ParsedSchedule } from './parser';
import { exactMicro, formatMicro, type Micro } from './decimal';

export const PARSER_VERSION = 'rental-schedule/1.0.0';

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/** "Tenant Schedule OCTOBER 2026" -> "2026-10-01". Null when the title names no month and year. */
export function suggestPeriodMonth(title: string | null): string | null {
  if (!title) return null;
  const m =
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b[\s,/-]*((?:19|20)\d{2})\b/i.exec(
      title,
    );
  if (!m) return null;
  const idx = MONTHS.findIndex((name) => name.startsWith(m[1]!.toLowerCase().slice(0, 3)));
  return idx < 0 ? null : `${m[2]}-${String(idx + 1).padStart(2, '0')}-01`;
}

const fmtAmounts = (a: Partial<Record<AmountField, Micro | null>> | Record<AmountField, Micro>) =>
  Object.fromEntries(
    AMOUNT_FIELDS.map((f) => [
      f,
      a[f] === null || a[f] === undefined ? null : formatMicro(a[f] as Micro),
    ]),
  );

export interface StagingRow {
  source_row: number;
  source_key: string;
  source_ref: number | null;
  section_key: string;
  entity_label: string | null;
  property_label: string | null;
  property_address: string | null;
  summary_group: string | null;
  record_class: string;
  raw_name: string | null;
  tenant_name: string | null;
  unit_codes: string[];
  area_m2: string | null;
  vat_percent: string | null;
  amounts: Record<
    string,
    { displayed: string | null; calculated?: string; formula: string | null; text?: string | null }
  >;
  annotations: Record<string, string>;
  issue_codes: string[];
}

export function buildStagingPayload(parsed: ParsedSchedule) {
  const sectionOf = new Map<number, string>();
  for (const s of parsed.sections) for (const r of s.records) sectionOf.set(r.sourceRow, s.key);

  const rows: StagingRow[] = parsed.records.map((r) => {
    const amounts: StagingRow['amounts'] = {};
    for (const f of AMOUNT_FIELDS) {
      const fv = r.fields[f];
      const calc = (r.calculated as Record<string, Micro | undefined>)[f];
      amounts[f] = {
        displayed: fv.displayed === null ? null : exactMicro(fv.displayed),
        ...(calc !== undefined ? { calculated: exactMicro(calc) } : {}),
        formula: fv.formula,
        ...(fv.text !== null ? { text: fv.text } : {}),
      };
    }
    return {
      source_row: r.sourceRow,
      source_key: r.sourceKey,
      source_ref: r.ref,
      section_key: sectionOf.get(r.sourceRow) ?? 'S0',
      entity_label: r.entity,
      property_label: r.property,
      property_address: r.propertyAddress,
      summary_group: r.summaryGroup,
      record_class: r.recordClass,
      raw_name: r.rawName,
      tenant_name: r.tenantName,
      unit_codes: r.unitCodes,
      area_m2: r.areaM2 === null ? null : formatMicro(r.areaM2),
      vat_percent: r.vat.kind === 'explicit' ? exactMicro(r.vat.percent) : null,
      amounts,
      annotations: r.annotations,
      issue_codes: [
        ...new Set(parsed.issues.filter((i) => i.row === r.sourceRow).map((i) => i.code)),
      ],
    };
  });

  const summary = {
    title: parsed.title,
    headerRow: parsed.headerRow,
    columns: parsed.columns,
    counts: parsed.counts,
    expenseVatPercent: {
      value: formatMicro(parsed.expenseVatPercent.value),
      source: parsed.expenseVatPercent.source,
    },
    recalculatedTotals: fmtAmounts(parsed.grandExpected),
    displayedSummaryTotal: fmtAmounts(parsed.summary.totalDisplayed),
    sections: parsed.sections.map((s) => ({
      key: s.key,
      entity: s.entity,
      property: s.property,
      address: s.propertyAddress,
      summaryGroup: s.summaryGroup,
      headingRow: s.headingRow,
      subtotalRow: s.subtotalRow,
      rows: s.records.map((r) => r.sourceRow),
      notes: s.notes,
      recalculated: fmtAmounts(s.expected),
      displayedSubtotal: fmtAmounts(s.subtotalDisplayed),
    })),
    summaryLines: parsed.summary.lines.map((l) => ({
      row: l.row,
      label: l.label,
      matchedGroup: l.matchedGroup,
      displayed: fmtAmounts(l.displayed),
      recalculated: l.expected ? fmtAmounts(l.expected) : null,
    })),
    groupTotals: parsed.groupTotals.map((g) => ({
      row: g.row,
      group: g.group,
      displayed: fmtAmounts(g.displayed),
      recalculated: fmtAmounts(g.expected),
    })),
    hiddenRows: parsed.rows.filter((r) => r.hidden).map((r) => r.row),
  };

  const issues = parsed.issues.map((i) => ({ ...i }));
  return { summary, issues, rows };
}
