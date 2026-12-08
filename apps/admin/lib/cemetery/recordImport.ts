import {
  splitCsvLine,
  parseStatementDate,
  parseStatementAmount,
} from '@/lib/cemetery/bankStatement';

// Record import (migration 198): parse and validate the operator's CSV registers before anything is written. Pure
// functions (unit tested). The database validates again when the batch is committed (one transaction, all or none).

export type ImportKind = 'holders' | 'graves' | 'sales';

export interface ImportPreview {
  kind: ImportKind;
  rows: Record<string, unknown>[];
  errors: { line: number; message: string }[];
  headers: string[];
}

/** Columns each kind understands (header names are matched case-insensitively; extra columns are ignored). */
export const IMPORT_COLUMNS: Record<ImportKind, { required: string[]; optional: string[] }> = {
  holders: { required: ['full_name'], optional: ['phone', 'email', 'address', 'notes'] },
  graves: {
    required: ['section_code', 'site_number'],
    optional: ['section_name', 'site_type', 'list_price', 'unavailable'],
  },
  sales: {
    required: ['site_reference', 'holder_name', 'price', 'sale_date'],
    optional: ['holder_phone', 'amount_paid'],
  },
};

const SITE_TYPES = ['single', 'double', 'child', 'cremation'];

function normalisePhone(raw: string): string | null {
  const s = raw.trim().replace(/[\s()-]/g, '');
  if (!s) return null;
  if (/^\+[1-9]\d{7,14}$/.test(s)) return s;
  if (/^0\d{9}$/.test(s)) return `+27${s.slice(1)}`;
  return null;
}

export function previewImport(kind: ImportKind, text: string): ImportPreview {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const errors: { line: number; message: string }[] = [];
  if (lines.length < 2)
    return {
      kind,
      rows: [],
      errors: [{ line: 1, message: 'The file needs a header row and at least one data row.' }],
      headers: [],
    };
  const delimiter = lines[0]!.split(';').length > lines[0]!.split(',').length ? ';' : ',';
  const headers = splitCsvLine(lines[0]!, delimiter).map((h) =>
    h.trim().toLowerCase().replace(/\s+/g, '_'),
  );
  const spec = IMPORT_COLUMNS[kind];
  const missing = spec.required.filter((c) => !headers.includes(c));
  if (missing.length)
    return {
      kind,
      rows: [],
      errors: [{ line: 1, message: `Missing column(s): ${missing.join(', ')}.` }],
      headers,
    };
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitCsvLine(lines[i]!, delimiter);
    const get = (c: string) =>
      headers.includes(c) ? (cells[headers.indexOf(c)] ?? '').trim() : '';
    const line = i + 1;
    const fail = (m: string) => errors.push({ line, message: m });
    if (kind === 'holders') {
      const name = get('full_name');
      if (!name) {
        fail('Name is empty.');
        continue;
      }
      const phone = get('phone');
      const e164 = phone ? normalisePhone(phone) : null;
      if (phone && !e164)
        fail(`Phone "${phone}" is not a valid number (it is imported without a messaging number).`);
      const email = get('email');
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        fail(`E-mail "${email}" is not valid.`);
        continue;
      }
      rows.push({
        full_name: name,
        phone: phone || null,
        phone_e164: e164,
        email: email || null,
        address: get('address') || null,
        notes: get('notes') || null,
      });
    } else if (kind === 'graves') {
      const code = get('section_code').toUpperCase();
      const n = Number(get('site_number'));
      if (!/^[A-Z0-9]{1,6}$/.test(code) || !Number.isInteger(n) || n < 1 || n > 2000) {
        fail(
          'Needs a section code (1–6 letters or digits) and a whole site number from 1 to 2000.',
        );
        continue;
      }
      const key = `${code}-${n}`;
      if (seen.has(key)) {
        fail(`Grave ${key} appears twice in the file.`);
        continue;
      }
      seen.add(key);
      const type = (get('site_type') || 'single').toLowerCase();
      if (!SITE_TYPES.includes(type)) {
        fail(`Site type "${type}" must be one of ${SITE_TYPES.join(', ')}.`);
        continue;
      }
      const priceRaw = get('list_price');
      const price = priceRaw ? parseStatementAmount(priceRaw) : null;
      if (priceRaw && (price === null || price < 0)) {
        fail(`Price "${priceRaw}" is not a valid amount.`);
        continue;
      }
      rows.push({
        section_code: code,
        section_name: get('section_name') || null,
        site_number: n,
        site_type: type,
        list_price: price,
        unavailable: /^(y|yes|true|1)$/i.test(get('unavailable')),
      });
    } else {
      const ref = get('site_reference').toUpperCase();
      const holder = get('holder_name');
      const price = parseStatementAmount(get('price'));
      const date = parseStatementDate(get('sale_date'));
      const paidRaw = get('amount_paid');
      const paid = paidRaw ? parseStatementAmount(paidRaw) : 0;
      if (!ref || !holder) {
        fail('Grave reference and holder name are required.');
        continue;
      }
      if (price === null || price <= 0) {
        fail(`Price "${get('price')}" must be an amount above zero.`);
        continue;
      }
      if (!date) {
        fail(`Sale date "${get('sale_date')}" is not a date.`);
        continue;
      }
      if (paid === null || paid < 0 || paid > price) {
        fail(`Amount paid "${paidRaw}" must be between 0 and the price.`);
        continue;
      }
      if (seen.has(ref)) {
        fail(`Grave ${ref} is sold twice in the file.`);
        continue;
      }
      seen.add(ref);
      const phone = get('holder_phone');
      rows.push({
        site_reference: ref,
        holder_name: holder,
        holder_phone_e164: phone ? normalisePhone(phone) : null,
        price,
        sale_date: date,
        amount_paid: paid,
      });
    }
  }
  return { kind, rows, errors, headers };
}
