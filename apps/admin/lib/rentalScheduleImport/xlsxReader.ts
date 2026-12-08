// Minimal, read-only XLSX reader for rental-schedule imports.
//
// Reads exactly what reconciliation needs and nothing else: worksheet names and visibility,
// per-cell cached values, cell formulas and hidden rows. It deliberately does NOT evaluate
// formulas -- a spreadsheet's cached value and its formula are both evidence, and the parser
// compares them against an independent recalculation instead of trusting either.
//
// Built on a bounded ZIP reader (zipReader.ts, Node's zlib with an output budget) and a strict,
// single-pass XML reader (liteXml.ts) that keeps only names, attributes and text, so no spreadsheet
// library (and no new supply-chain surface) is added. TD-107 replaced the full DOM, which cost ~1.3 KB
// per node, with that compact tree. Defensive limits bound the work an uploaded file can
// cause (TD-103): inflation stops at a per-part and per-workbook byte budget whatever the archive
// declares; DTDs/entities are refused before XML parsing; rows, columns, cells, shared strings,
// string length and formula length are capped. Nothing is evaluated, nothing outside the archive
// is ever opened, and external-workbook links are counted but never read or followed.

import {
  LiteXmlError,
  attribute,
  attributeNS,
  childElements,
  descendantElements,
  parseLiteXml,
  textContent,
  type XmlElement,
} from './liteXml';
import { BoundedZip, ZIP_LIMITS, ZipReadError } from './zipReader';

export const XLSX_LIMITS = {
  maxPartBytes: ZIP_LIMITS.maxEntryBytes,
  maxWorkbookBytes: ZIP_LIMITS.maxTotalBytes,
  maxRows: 5000,
  maxColumns: 60,
  maxSheets: 50,
  /** <c> elements in one worksheet, including those beyond maxColumns that are skipped. A large real
   *  rental schedule (2,000 rows x 30 columns) fits; the cap bounds DOM memory (third review, F1). */
  maxCellsPerSheet: 30_000,
  maxSharedStrings: 50_000,
  /** DOM nodes -- element tags ('<') plus attributes (every '=') -- in ALL XML parts read from one
   *  workbook together, counted BEFORE each DOM is built (third review F1: 8 MB of `<a/>` built a 2 GB
   *  DOM; fourth: per-part caps were beaten by 22 sheets; sixth: attributes were not counted, 126 KB
   *  cost 17 s). A 1,500-row x 16-column formula sheet needs ~175,000. */
  maxXmlNodes: 250_000,
  /** Nodes in xl/workbook.xml or its relationships part on their own (fifth review). Real ones have
   *  tens of elements. */
  maxStructureNodes: 10_000,
  /** Bytes of xl/workbook.xml or its relationships part (real ones are a few KB). */
  maxStructureBytes: 256 * 1024,
  /** Element nesting depth and namespace declarations per part (ninth review: nested elements each
   *  declaring a prefix made xmldom quadratic -- 1.8 KB took 23 s). Real worksheet XML is ~7 levels deep
   *  and declares a few dozen namespaces. */
  maxXmlDepth: 64,
  maxNamespaceDeclarations: 200,
  /** Attributes on one element (eleventh review F3: one element carrying 249,000 prefixed attributes
   *  was the costliest shape). Real worksheet elements carry about ten. */
  maxAttributesPerElement: 512,
  /** Characters in one namespace URI (twelfth review: long URIs multiplied attribute cost). Real
   *  OOXML namespace names are under 100 characters. */
  maxNamespaceUriLength: 1024,
  /** Formula characters in the whole workbook after shared formulas are expanded (F1: one 8,190-
   *  character master shared by 20,000 cells produced 171 M characters and 46 s of CPU). */
  maxFormulaChars: 2_000_000,
  /** A cached numeric value longer than this is not a number Excel writes. */
  maxNumberLength: 64,
  /** Excel's own limit for the text of one cell. */
  maxStringLength: 32_767,
  /** Excel's own limit for the text of one formula. */
  maxFormulaLength: 8_192,
} as const;

export type XlsxReadErrorCode =
  | 'not_a_zip'
  | 'not_a_workbook'
  | 'part_too_large'
  | 'workbook_too_large'
  | 'too_many_entries'
  | 'too_many_rows'
  | 'too_many_cells'
  | 'too_complex'
  | 'too_many_sheets'
  | 'cell_too_long'
  | 'formula_too_long'
  | 'malformed_xml'
  | 'malformed_archive'
  | 'unsupported_archive'
  | 'encrypted_archive'
  | 'macro_enabled';

export class XlsxReadError extends Error {
  constructor(
    message: string,
    readonly code: XlsxReadErrorCode,
  ) {
    super(message);
    this.name = 'XlsxReadError';
  }
}

export type XlsxCellType = 'number' | 'string' | 'boolean' | 'error' | 'empty';

export interface XlsxCell {
  /** Column letters, e.g. "C". */
  column: string;
  type: XlsxCellType;
  /** The cached value exactly as stored: decimal text for numbers, the string for text. */
  raw: string | null;
  /** Formula text WITHOUT the leading "=", or null when the cell holds a typed value. */
  formula: string | null;
}

export interface XlsxRow {
  row: number;
  hidden: boolean;
  cells: Record<string, XlsxCell>;
}

export interface XlsxSheet {
  name: string;
  state: 'visible' | 'hidden' | 'veryHidden';
  dimension: string | null;
  rows: XlsxRow[];
  hiddenColumns: string[];
  maxRow: number;
  maxColumn: number;
  /** false when the caller asked for another sheet: only this sheet's name and state are known. */
  parsed: boolean;
}

export interface XlsxWorkbook {
  sheets: XlsxSheet[];
  /** External-workbook links the file declares. They are never opened or followed; callers
   *  surface the count so a reviewer knows some cached values came from another file. */
  externalLinks: number;
}

/** Work allowed for one workbook, shared by every part read from it (fourth review). */
interface ReadBudget {
  nodes: number;
  formulaChars: number;
}

function readPart(zip: BoundedZip, path: string): string | null {
  let bytes: Buffer | null;
  try {
    bytes = zip.read(path);
  } catch (e) {
    if (e instanceof ZipReadError) throw new XlsxReadError(e.message, e.code);
    throw e;
  }
  if (bytes === null) return null;
  // Strict UTF-8 (thirteenth review): invalid byte sequences are refused, never silently turned into
  // U+FFFD and imported as cell text. Spreadsheet programs always write valid UTF-8.
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    throw new XlsxReadError('Malformed XML: the part is not valid UTF-8', 'malformed_xml');
  }
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

function parseXml(text: string, budget: ReadBudget, partCap?: number): XmlElement {
  // OOXML parts never carry a DTD. Refusing one outright removes entity expansion ("billion
  // laughs") and external-entity resolution from the attack surface, whatever the parser does.
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
    throw new XlsxReadError(
      'Malformed XML: document type declarations are not allowed',
      'malformed_xml',
    );
  }
  // Refuse an element or attribute flood before building a DOM for it, counting across the whole
  // workbook (F1 and the fourth to sixth reviews). Attributes are counted by their '='.
  let partNodes = 0;
  const count = (needle: string) => {
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) {
      if (
        ++budget.nodes > XLSX_LIMITS.maxXmlNodes ||
        (partCap !== undefined && ++partNodes > partCap)
      ) {
        throw new XlsxReadError('The workbook is too complex to read', 'too_complex');
      }
    }
  };
  // Every '=' counts as a possible attribute (seventh review: 'a= ""' and 'a=x' slipped past a
  // two-character marker). Over-counting '=' in text or formulas is safe.
  count('<');
  let declarations = 0;
  for (let i = text.indexOf('xmlns'); i !== -1; i = text.indexOf('xmlns', i + 5)) {
    if (++declarations > XLSX_LIMITS.maxNamespaceDeclarations) {
      throw new XlsxReadError('The workbook is too complex to read', 'too_complex');
    }
  }
  count('=');
  count('&'); // character and entity references (eighth review: not DOM nodes, but parsing cost)
  // Element depth and namespace declarations are enforced exactly while parsing (TD-109: quoted
  // attribute values, comments and CDATA can no longer make the depth count wrong).
  try {
    return parseLiteXml(text, {
      maxDepth: XLSX_LIMITS.maxXmlDepth,
      maxNamespaceDeclarations: XLSX_LIMITS.maxNamespaceDeclarations,
      maxAttributesPerElement: XLSX_LIMITS.maxAttributesPerElement,
      maxNamespaceUriLength: XLSX_LIMITS.maxNamespaceUriLength,
    });
  } catch (e) {
    if (e instanceof LiteXmlError) {
      if (e.kind === 'too_complex')
        throw new XlsxReadError('The workbook is too complex to read', 'too_complex');
      throw new XlsxReadError(e.message.slice(0, 200), 'malformed_xml');
    }
    throw e;
  }
}

const children = childElements;
const descendants = descendantElements;
const textOf = textContent;

/** "AB12" -> { column: "AB", row: 12 } */
export function splitCellRef(ref: string): { column: string; row: number } | null {
  const m = /^([A-Z]{1,3})(\d+)$/.exec(ref);
  return m ? { column: m[1]!, row: Number(m[2]) } : null;
}

export function columnIndex(column: string): number {
  let n = 0;
  for (const ch of column) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

export function columnLetters(index: number): string {
  let s = '';
  let n = index;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function checkString(value: string): string {
  if (value.length > XLSX_LIMITS.maxStringLength) {
    throw new XlsxReadError('A cell holds more text than Excel allows', 'cell_too_long');
  }
  return value;
}

function readSharedStrings(zip: BoundedZip, budget: ReadBudget): string[] {
  const text = readPart(zip, 'xl/sharedStrings.xml');
  if (!text) return [];
  const root = parseXml(text, budget);
  const items = children(root, 'si');
  if (items.length > XLSX_LIMITS.maxSharedStrings) {
    throw new XlsxReadError('The workbook holds too many distinct text values', 'too_many_cells');
  }
  return items.map((si) => {
    // Plain <t> or rich-text runs <r><t>..</t></r>; phonetic <rPh> runs are excluded.
    const direct = children(si, 't');
    if (direct.length) return checkString(direct.map(textOf).join(''));
    return checkString(
      children(si, 'r')
        .flatMap((r) => children(r, 't'))
        .map(textOf)
        .join(''),
    );
  });
}

/** Resolves a relationship target to a part name INSIDE the archive. Returns null for external
 *  targets and for anything that would climb above the package root. */
function resolveTarget(target: string, mode: string | null): string | null {
  if (mode && mode.toLowerCase() === 'external') return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return null;
  const segments = (target.startsWith('/') ? target.slice(1) : `xl/${target}`).split('/');
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.length ? out.join('/') : null;
}

function resolveSheetPaths(
  zip: BoundedZip,
  budget: ReadBudget,
): {
  sheets: Array<{ name: string; state: XlsxSheet['state']; path: string }>;
  externalLinks: number;
} {
  const wbText = readPart(zip, 'xl/workbook.xml');
  if (!wbText)
    throw new XlsxReadError('Not an Excel workbook (xl/workbook.xml missing)', 'not_a_workbook');
  const relsText = readPart(zip, 'xl/_rels/workbook.xml.rels');
  if (
    wbText.length > XLSX_LIMITS.maxStructureBytes ||
    (relsText?.length ?? 0) > XLSX_LIMITS.maxStructureBytes
  ) {
    throw new XlsxReadError('The workbook is too complex to read', 'too_complex');
  }
  const targets = new Map<string, string>();
  let externalLinks = 0;
  if (relsText) {
    for (const rel of descendants(
      parseXml(relsText, budget, XLSX_LIMITS.maxStructureNodes),
      'Relationship',
    )) {
      const id = attribute(rel, 'Id');
      const target = attribute(rel, 'Target');
      const type = attribute(rel, 'Type') ?? '';
      if (/\/externalLink$/.test(type)) externalLinks++;
      if (id && target) {
        const resolved = resolveTarget(target, attribute(rel, 'TargetMode'));
        if (resolved) targets.set(id, resolved);
      }
    }
  }
  const sheets = descendants(parseXml(wbText, budget, XLSX_LIMITS.maxStructureNodes), 'sheet');
  if (sheets.length > XLSX_LIMITS.maxSheets) {
    throw new XlsxReadError('Workbook has too many worksheets', 'too_many_sheets');
  }
  return {
    externalLinks,
    sheets: sheets.map((s, i) => {
      const relId =
        attribute(s, 'r:id') ??
        attributeNS(s, 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
      const stateAttr = attribute(s, 'state');
      const state: XlsxSheet['state'] =
        stateAttr === 'hidden' ? 'hidden' : stateAttr === 'veryHidden' ? 'veryHidden' : 'visible';
      return {
        name: attribute(s, 'name') ?? `Sheet${i + 1}`,
        state,
        path: (relId && targets.get(relId)) || `xl/worksheets/sheet${i + 1}.xml`,
      };
    }),
  };
}

/** Shifts the relative (non-$) cell references of a formula by a row/column offset. Used to
 *  expand Excel "shared formulas", where only the first cell of a copied-down block stores the
 *  formula text and every other cell stores just a pointer to it. String literals are left
 *  untouched. */
export function shiftFormula(formula: string, rowOffset: number, colOffset: number): string {
  if (rowOffset === 0 && colOffset === 0) return formula;
  return formula
    .split(/("(?:[^"]|"")*")/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(
            /(?<![A-Za-z_\d$])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\d(A-Za-z_])/g,
            (_m, colAbs: string, col: string, rowAbs: string, row: string) => {
              const newCol = colAbs
                ? col
                : columnLetters(Math.max(1, columnIndex(col) + colOffset));
              const newRow = rowAbs ? row : String(Math.max(1, Number(row) + rowOffset));
              return `${colAbs}${newCol}${rowAbs}${newRow}`;
            },
          ),
    )
    .join('');
}

function readSheet(
  zip: BoundedZip,
  meta: { name: string; state: XlsxSheet['state']; path: string },
  shared: string[],
  budget: ReadBudget,
): XlsxSheet {
  const text = readPart(zip, meta.path);
  if (!text) throw new XlsxReadError(`Worksheet ${meta.name} is missing`, 'not_a_workbook');
  const root = parseXml(text, budget);
  const dimension = (() => {
    const dim = descendants(root, 'dimension')[0];
    return dim ? attribute(dim, 'ref') : null;
  })();

  const hiddenColumns: string[] = [];
  for (const col of descendants(root, 'col')) {
    if (attribute(col, 'hidden') === '1' || attribute(col, 'hidden') === 'true') {
      const min = Number(attribute(col, 'min'));
      const max = Number(attribute(col, 'max'));
      for (let c = min; c <= Math.min(max, XLSX_LIMITS.maxColumns); c++)
        hiddenColumns.push(columnLetters(c));
    }
  }

  const rows: XlsxRow[] = [];
  const sharedFormulas = new Map<string, { formula: string; row: number; col: number }>();
  let maxRow = 0;
  let maxColumn = 0;
  const rowEls = descendants(root, 'row');
  if (rowEls.length > XLSX_LIMITS.maxRows) {
    throw new XlsxReadError('Worksheet has too many rows', 'too_many_rows');
  }
  let cellCount = 0;
  for (const rowEl of rowEls) {
    const rowNumber = Number(attribute(rowEl, 'r'));
    if (!Number.isFinite(rowNumber) || rowNumber < 1) continue;
    if (rowNumber > XLSX_LIMITS.maxRows)
      throw new XlsxReadError('Worksheet has too many rows', 'too_many_rows');
    const hiddenAttr = attribute(rowEl, 'hidden');
    const cells: Record<string, XlsxCell> = {};
    for (const c of children(rowEl, 'c')) {
      if (++cellCount > XLSX_LIMITS.maxCellsPerSheet) {
        throw new XlsxReadError('Worksheet has too many cells', 'too_many_cells');
      }
      const ref = splitCellRef(attribute(c, 'r') ?? '');
      if (!ref) continue;
      if (columnIndex(ref.column) > XLSX_LIMITS.maxColumns) continue;
      const t = attribute(c, 't');
      const fEl = children(c, 'f')[0];
      const vEl = children(c, 'v')[0];
      let formula = fEl ? textOf(fEl) || null : null;
      if (formula && formula.length > XLSX_LIMITS.maxFormulaLength) {
        throw new XlsxReadError(
          'A cell holds a longer formula than Excel allows',
          'formula_too_long',
        );
      }
      if (fEl && attribute(fEl, 't') === 'shared') {
        const si = attribute(fEl, 'si') ?? '';
        if (formula) {
          sharedFormulas.set(si, { formula, row: ref.row, col: columnIndex(ref.column) });
        } else {
          const master = sharedFormulas.get(si);
          // A shared-formula cell is still a formula cell even if its master was not found.
          formula = master
            ? shiftFormula(
                master.formula,
                ref.row - master.row,
                columnIndex(ref.column) - master.col,
              )
            : '(shared formula)';
        }
      }
      if (formula !== null) {
        budget.formulaChars += formula.length;
        if (budget.formulaChars > XLSX_LIMITS.maxFormulaChars) {
          throw new XlsxReadError('The workbook is too complex to read', 'too_complex');
        }
      }
      let type: XlsxCellType = 'empty';
      let raw: string | null = null;
      if (t === 's') {
        const idx = Number(textOf(vEl));
        raw = Number.isInteger(idx) && idx >= 0 && idx < shared.length ? shared[idx]! : null;
        type = raw === null ? 'empty' : 'string';
      } else if (t === 'inlineStr') {
        const is = children(c, 'is')[0];
        raw = is
          ? children(is, 't').map(textOf).join('') ||
            children(is, 'r')
              .flatMap((r) => children(r, 't'))
              .map(textOf)
              .join('')
          : null;
        type = raw === null ? 'empty' : 'string';
      } else if (t === 'str') {
        raw = vEl ? textOf(vEl) : null;
        type = raw === null ? 'empty' : 'string';
      } else if (t === 'b') {
        raw = vEl ? textOf(vEl) : null;
        type = raw === null ? 'empty' : 'boolean';
      } else if (t === 'e') {
        raw = vEl ? textOf(vEl) : null;
        type = 'error';
      } else if (vEl) {
        raw = textOf(vEl);
        type = raw === '' ? 'empty' : 'number';
      }
      if (raw !== null) checkString(raw);
      if (type === 'number' && raw !== null && raw.length > XLSX_LIMITS.maxNumberLength) {
        throw new XlsxReadError('A cell holds a number Excel would not write', 'malformed_xml');
      }
      if (type === 'empty' && formula === null) continue;
      cells[ref.column] = { column: ref.column, type, raw, formula };
      maxColumn = Math.max(maxColumn, columnIndex(ref.column));
    }
    maxRow = Math.max(maxRow, rowNumber);
    rows.push({ row: rowNumber, hidden: hiddenAttr === '1' || hiddenAttr === 'true', cells });
  }
  rows.sort((a, b) => a.row - b.row);
  return {
    name: meta.name,
    state: meta.state,
    dimension,
    rows,
    hiddenColumns,
    maxRow,
    maxColumn,
    parsed: true,
  };
}

function openWorkbook(data: ArrayBuffer | Uint8Array | Buffer): BoundedZip {
  let zip: BoundedZip;
  try {
    zip = new BoundedZip(data);
  } catch (e) {
    if (e instanceof ZipReadError) throw new XlsxReadError(e.message, e.code);
    throw new XlsxReadError('The file is not a valid .xlsx workbook', 'not_a_zip');
  }
  if (!zip.has('[Content_Types].xml') || !zip.has('xl/workbook.xml')) {
    throw new XlsxReadError('Not an Excel workbook', 'not_a_workbook');
  }
  // Macros are never run, but a macro-enabled workbook renamed to .xlsx is not what the upload
  // claims to be; refuse it so the reviewer re-saves it as a plain workbook.
  const contentTypes = readPart(zip, '[Content_Types].xml') ?? '';
  if (zip.has('xl/vbaProject.bin') || /macroEnabled/i.test(contentTypes)) {
    throw new XlsxReadError(
      'This workbook contains macros. Save it as an Excel Workbook (.xlsx) and upload it again.',
      'macro_enabled',
    );
  }
  return zip;
}

/** Worksheet names and visibility only (reads xl/workbook.xml and its relationships, nothing else),
 *  so a caller can choose a sheet before any worksheet is parsed. */
export function listXlsxSheets(
  data: ArrayBuffer | Uint8Array | Buffer,
): Array<{ name: string; state: XlsxSheet['state'] }> {
  const zip = openWorkbook(data);
  return resolveSheetPaths(zip, { nodes: 0, formulaChars: 0 }).sheets.map((s) => ({
    name: s.name,
    state: s.state,
  }));
}

/** Reads an .xlsx file: every worksheet, or only the one `options.sheet` names -- a sheet name, or a
 *  chooser given the sheet list that returns a name (or undefined to parse no worksheet at all). The
 *  others are returned by name with `parsed: false`. The archive and the workbook structure are read
 *  once per call; every limit applies to the workbook as a whole. Throws XlsxReadError for anything
 *  that is not a readable workbook or that exceeds the defensive limits. */
export function readXlsx(
  data: ArrayBuffer | Uint8Array | Buffer,
  options: {
    sheet?:
      string | ((sheets: Array<{ name: string; state: XlsxSheet['state'] }>) => string | undefined);
  } = {},
): XlsxWorkbook {
  const zip = openWorkbook(data);
  const budget: ReadBudget = { nodes: 0, formulaChars: 0 };
  const resolved = resolveSheetPaths(zip, budget);
  const chooser = options.sheet;
  const chooses = typeof chooser === 'function';
  const wanted =
    typeof chooser === 'function'
      ? chooser(resolved.sheets.map((m) => ({ name: m.name, state: m.state })))
      : chooser;
  if (wanted !== undefined && !resolved.sheets.some((m) => m.name === wanted)) {
    throw new XlsxReadError('That worksheet is not in the workbook', 'not_a_workbook');
  }
  const unparsed = (meta: { name: string; state: XlsxSheet['state'] }): XlsxSheet => ({
    name: meta.name,
    state: meta.state,
    dimension: null,
    rows: [],
    hiddenColumns: [],
    maxRow: 0,
    maxColumn: 0,
    parsed: false,
  });
  if (chooses && wanted === undefined) {
    return { sheets: resolved.sheets.map(unparsed), externalLinks: resolved.externalLinks };
  }
  const shared = readSharedStrings(zip, budget);
  const sheets = resolved.sheets.map((meta) =>
    wanted === undefined || meta.name === wanted
      ? readSheet(zip, meta, shared, budget)
      : {
          name: meta.name,
          state: meta.state,
          dimension: null,
          rows: [],
          hiddenColumns: [],
          maxRow: 0,
          maxColumn: 0,
          parsed: false,
        },
  );
  return { sheets, externalLinks: resolved.externalLinks };
}
