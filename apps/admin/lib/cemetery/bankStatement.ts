// Bank statement parsing for cemetery reconciliation (migration 196). Pure functions (no I/O) so they are unit
// tested. Supports CSV exports (FNB online banking and similar: a header row naming Date / Amount or Debit+Credit /
// Balance / Description / Reference, possibly after title lines) and OFX. The exact FNB export layout used by a
// client must be checked against a real (masked) file before go-live: see ONBOARDING_QUESTIONNAIRE.md B2.

export interface StatementRow {
  date: string; // YYYY-MM-DD
  amount: number; // positive = money in, negative = money out
  description: string;
  reference: string;
  balance: number | null;
}

export interface ParsedStatement {
  format: 'fnb_csv' | 'generic_csv' | 'ofx';
  rows: StatementRow[];
  errors: string[];
}

const MONTHS: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

function validDate(y: string, m: string, d: string): string | null {
  const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** Dates as banks print them: 2026/11/03, 2026-11-03, 03/11/2026, 3 Nov 2026, 20261103. */
export function parseStatementDate(raw: string): string | null {
  const s = raw.trim().replace(/^"|"$/g, '');
  let m = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (m) return validDate(m[1]!, m[2]!, m[3]!);
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return validDate(m[3]!, m[2]!, m[1]!); // South African day-first
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$/);
  if (m) {
    const month = MONTHS[m[2]!.toLowerCase()];
    return month ? validDate(m[3]!, month, m[1]!) : null;
  }
  m = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) return validDate(m[1]!, m[2]!, m[3]!);
  return null;
}

/** Amounts such as "2,300.00", "R 2 300,00", "-450.00", "(450.00)", "450.00 Dr", "1000Cr". */
export function parseStatementAmount(raw: string): number | null {
  let s = raw.trim().replace(/^"|"$/g, '').replace(/^R\s*/i, '').replace(/\s/g, '');
  if (!s) return null;
  let sign = 1;
  if (/dr$/i.test(s)) {
    sign = -1;
    s = s.slice(0, -2);
  } else if (/cr$/i.test(s)) {
    s = s.slice(0, -2);
  }
  if (/^\(.*\)$/.test(s)) {
    sign = -1;
    s = s.slice(1, -1);
  }
  if (s.startsWith('-')) {
    sign *= -1;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  // Decimal comma ("2300,00" or "2.300,00") vs thousands comma ("2,300.00").
  if (/,\d{2}$/.test(s) && !/\.\d{2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(sign * Number(s) * 100) / 100;
}

/** Minimal RFC-4180 CSV line splitter (quotes, escaped quotes, commas or semicolons). */
export function splitCsvLine(line: string, delimiter = ','): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function parseCsv(text: string): ParsedStatement {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const errors: string[] = [];
  const isFnb = /fnb|first national bank/i.test(lines.slice(0, 8).join(' '));
  let headerIndex = -1;
  let delimiter = ',';
  let cols: string[] = [];
  for (let i = 0; i < Math.min(lines.length, 40); i += 1) {
    // Try the delimiter that yields more columns first (a ';' header is one big cell when split on ',').
    const byColumns = [',', ';'].sort(
      (a, b2) => splitCsvLine(lines[i]!, b2).length - splitCsvLine(lines[i]!, a).length,
    );
    for (const d of byColumns) {
      const c = splitCsvLine(lines[i]!, d).map((x) => x.toLowerCase());
      if (
        c.length >= 2 &&
        c.some((x) => x.includes('date')) &&
        (c.some((x) => x.includes('amount')) ||
          (c.some((x) => x.includes('debit')) && c.some((x) => x.includes('credit'))))
      ) {
        headerIndex = i;
        delimiter = d;
        cols = c;
        break;
      }
    }
    if (headerIndex >= 0) break;
  }
  if (headerIndex < 0)
    return {
      format: 'generic_csv',
      rows: [],
      errors: ['No header row with Date and Amount columns was found.'],
    };
  const find = (...names: string[]) => cols.findIndex((c) => names.some((n) => c.includes(n)));
  const iDate = find('date');
  const iAmount = find('amount');
  const iDebit = find('debit');
  const iCredit = find('credit');
  const iBalance = find('balance');
  const iDesc = find('description', 'details', 'narrative', 'transaction');
  const iRef = find('reference', 'ref');
  const rows: StatementRow[] = [];
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const cells = splitCsvLine(lines[i]!, delimiter);
    const date = parseStatementDate(cells[iDate] ?? '');
    if (!date) {
      if ((cells[iDate] ?? '').trim())
        errors.push(`Line ${i + 1}: unreadable date "${cells[iDate]}".`);
      continue;
    }
    let amount: number | null = null;
    if (iAmount >= 0) amount = parseStatementAmount(cells[iAmount] ?? '');
    else {
      const credit = parseStatementAmount(cells[iCredit] ?? '') ?? 0;
      const debit = parseStatementAmount(cells[iDebit] ?? '') ?? 0;
      amount = Math.round((Math.abs(credit) - Math.abs(debit)) * 100) / 100;
    }
    if (amount === null || amount === 0) {
      if (amount === null) errors.push(`Line ${i + 1}: unreadable amount.`);
      continue;
    }
    rows.push({
      date,
      amount,
      description: (iDesc >= 0 ? cells[iDesc] : '')?.slice(0, 500) ?? '',
      reference: (iRef >= 0 ? cells[iRef] : '')?.slice(0, 200) ?? '',
      balance: iBalance >= 0 ? parseStatementAmount(cells[iBalance] ?? '') : null,
    });
  }
  return { format: isFnb ? 'fnb_csv' : 'generic_csv', rows, errors };
}

function ofxTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}>([^<\\r\\n]*)`, 'i'));
  return m ? m[1]!.trim() : '';
}

function parseOfx(text: string): ParsedStatement {
  const errors: string[] = [];
  const rows: StatementRow[] = [];
  const blocks = text.split(/<STMTTRN>/i).slice(1);
  blocks.forEach((raw, n) => {
    const block = raw.split(/<\/STMTTRN>/i)[0]!;
    const date = parseStatementDate(ofxTag(block, 'DTPOSTED'));
    const amount = parseStatementAmount(ofxTag(block, 'TRNAMT'));
    if (!date || amount === null) {
      errors.push(`Transaction ${n + 1}: unreadable date or amount.`);
      return;
    }
    if (amount === 0) return;
    rows.push({
      date,
      amount,
      description: [ofxTag(block, 'NAME'), ofxTag(block, 'MEMO')]
        .filter(Boolean)
        .join(' ')
        .slice(0, 500),
      reference: (
        ofxTag(block, 'REFNUM') ||
        ofxTag(block, 'CHECKNUM') ||
        ofxTag(block, 'FITID')
      ).slice(0, 200),
      balance: null,
    });
  });
  return { format: 'ofx', rows, errors };
}

/** Parse a statement file's text. */
export function parseBankStatement(text: string): ParsedStatement {
  const trimmed = text.replace(/^\uFEFF/, '');
  if (/<OFX>|<STMTTRN>/i.test(trimmed)) return parseOfx(trimmed);
  return parseCsv(trimmed);
}
