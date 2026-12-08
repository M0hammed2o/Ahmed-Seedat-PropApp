import { describe, expect, it } from 'vitest';
import PizZip from 'pizzip';
import { XLSX_LIMITS, XlsxReadError, listXlsxSheets, readXlsx } from '../xlsxReader';
import { formulaColumns, parseRentalSchedule, parseTenantDescription } from '../parser';
import { parseMicro } from '../decimal';
import { BoundedZip, ZIP_LIMITS } from '../zipReader';
import { HEADER, buildXlsx, fictionalSchedule, type RowSpec } from './fixtures';
import { type RawEntry, rawZip } from './hostileZip';

// TD-103: adversarial uploads. Every archive here is built by hand so it can lie about sizes,
// checksums, flags and counts in ways a normal zip writer refuses to.

const CT =
  '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
const WB =
  '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>';
const RELS =
  '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
const SHEET = (data: string) =>
  `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${data}</sheetData></worksheet>`;

function workbook(parts: Record<string, string | Buffer>, overrides: Partial<RawEntry> = {}) {
  const all: Record<string, string | Buffer> = {
    '[Content_Types].xml': CT,
    'xl/workbook.xml': WB,
    'xl/_rels/workbook.xml.rels': RELS,
    'xl/worksheets/sheet1.xml': SHEET(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row>',
    ),
    ...parts,
  };
  return rawZip(
    Object.entries(all).map(([name, data]) => ({
      name,
      data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'),
      ...(name === 'xl/worksheets/sheet1.xml' ? overrides : {}),
    })),
  );
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof XlsxReadError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('rental-schedule XLSX reader under hostile input (TD-103)', () => {
  it('reads a deflate-compressed workbook exactly like a stored one', () => {
    const stored = fictionalSchedule(0);
    const zip = new PizZip(stored);
    const deflated = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }) as Buffer;
    expect(deflated.length).toBeLessThan(stored.length);
    expect(readXlsx(deflated)).toEqual(readXlsx(stored));
  });

  it('stops inflating a part that lies about its size (zip bomb) at the byte budget', () => {
    const bomb = Buffer.alloc(64 * 1024 * 1024, 0x20); // 64 MB of spaces -> ~64 KB deflated
    const file = workbook({}, { data: bomb, declaredSize: 1000 });
    expect(file.length).toBeLessThan(200 * 1024);
    const started = Date.now();
    expect(codeOf(() => readXlsx(file))).toBe('part_too_large');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('refuses a part whose honest declared size is over the limit without inflating it', () => {
    const zip = new BoundedZip(workbook({}, { declaredSize: ZIP_LIMITS.maxEntryBytes + 1 }));
    expect(() => zip.read('xl/worksheets/sheet1.xml')).toThrow(/too large/);
    expect(zip.bytesInflated).toBe(0);
  });

  it('enforces a cumulative budget across parts', () => {
    const pad = (n: number) =>
      SHEET('').replace('<sheetData>', `<!--${' '.repeat(n)}--><sheetData>`);
    const big = 7 * 1024 * 1024;
    const sheets = Array.from(
      { length: 5 },
      (_, i) => `<sheet name="S${i}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    ).join('');
    const rels = Array.from(
      { length: 5 },
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    ).join('');
    const parts: Record<string, string> = {
      'xl/workbook.xml': WB.replace(/<sheets>.*<\/sheets>/, `<sheets>${sheets}</sheets>`),
      'xl/_rels/workbook.xml.rels': RELS.replace(/<Relationship .*\/>/, rels),
    };
    for (let i = 1; i <= 5; i++) parts[`xl/worksheets/sheet${i}.xml`] = pad(big);
    expect(codeOf(() => readXlsx(workbook(parts)))).toBe('workbook_too_large');
  });

  it('rejects size and checksum mismatches', () => {
    expect(codeOf(() => readXlsx(workbook({}, { declaredSize: 10 })))).toBe('malformed_archive');
    expect(codeOf(() => readXlsx(workbook({}, { crc: 12345 })))).toBe('malformed_archive');
  });

  it('rejects encrypted entries, unsupported methods, too many entries, duplicates and ZIP64', () => {
    expect(codeOf(() => readXlsx(workbook({}, { flags: 1 })))).toBe('encrypted_archive');
    expect(codeOf(() => readXlsx(workbook({}, { method: 12 })))).toBe('unsupported_archive');
    const many = rawZip(
      Array.from({ length: ZIP_LIMITS.maxEntries + 1 }, (_, i) => ({
        name: `x/${i}`,
        data: Buffer.from('a'),
      })),
    );
    expect(codeOf(() => readXlsx(many))).toBe('too_many_entries');
    const dup = rawZip([
      { name: '[Content_Types].xml', data: Buffer.from(CT) },
      { name: 'xl/workbook.xml', data: Buffer.from(WB) },
      { name: 'xl/workbook.xml', data: Buffer.from(WB) },
    ]);
    expect(codeOf(() => readXlsx(dup))).toBe('malformed_archive');
    const z64 = rawZip([{ name: 'a', data: Buffer.from('a') }], { totalEntries: 0xffff });
    expect(codeOf(() => readXlsx(z64))).toBe('unsupported_archive');
  });

  it('rejects files that are not workbooks, and truncated archives', () => {
    expect(
      codeOf(() => readXlsx(Buffer.from('%PDF-1.7 not a workbook at all, padded......'))),
    ).toBe('not_a_zip');
    expect(codeOf(() => readXlsx(Buffer.alloc(0)))).toBe('not_a_zip');
    const good = fictionalSchedule(0);
    expect(['not_a_zip', 'malformed_archive']).toContain(
      codeOf(() => readXlsx(good.subarray(0, good.length - 30))),
    );
    const noTypes = rawZip([{ name: 'xl/workbook.xml', data: Buffer.from(WB) }]);
    expect(codeOf(() => readXlsx(noTypes))).toBe('not_a_workbook');
  });

  it('refuses DTDs, so neither entity expansion nor external entities can run', () => {
    const laughs =
      '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>&lol2;</t></si></sst>';
    expect(codeOf(() => readXlsx(workbook({ 'xl/sharedStrings.xml': laughs })))).toBe(
      'malformed_xml',
    );
    const xxe =
      '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&e;</t></is></c></row></sheetData></worksheet>';
    expect(codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': xxe })))).toBe(
      'malformed_xml',
    );
  });

  it('counts external links without following them, and never resolves a target outside the archive', () => {
    const rels =
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" Target="externalLinks/externalLink1.xml"/>' +
      '<Relationship Id="rId3" Type="worksheet" Target="https://attacker.example/evil.xml" TargetMode="External"/>' +
      '</Relationships>';
    const wb = readXlsx(workbook({ 'xl/_rels/workbook.xml.rels': rels }));
    expect(wb.externalLinks).toBe(1);
    expect(wb.sheets[0]!.rows[0]!.cells.A!.raw).toBe('ok');

    // A sheet whose relationship climbs out of the package: never opened as a path, the reader
    // falls back to the conventional part name inside the archive.
    const escaping = RELS.replace('worksheets/sheet1.xml', '../../../../etc/passwd');
    expect(
      readXlsx(workbook({ 'xl/_rels/workbook.xml.rels': escaping })).sheets[0]!.rows[0]!.cells.A!
        .raw,
    ).toBe('ok');
  });

  it('refuses a macro-enabled workbook renamed to .xlsx', () => {
    expect(codeOf(() => readXlsx(workbook({ 'xl/vbaProject.bin': Buffer.from([1, 2, 3]) })))).toBe(
      'macro_enabled',
    );
    const ct = CT.replace(
      '/>',
      '><Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/></Types>',
    );
    expect(codeOf(() => readXlsx(workbook({ '[Content_Types].xml': ct })))).toBe('macro_enabled');
  });

  it("caps text and formula length at Excel's own limits", () => {
    const long = 'x'.repeat(XLSX_LIMITS.maxStringLength + 1);
    const sst = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>${long}</t></si></sst>`;
    expect(codeOf(() => readXlsx(workbook({ 'xl/sharedStrings.xml': sst })))).toBe('cell_too_long');
    const inline = SHEET(`<row r="1"><c r="A1" t="inlineStr"><is><t>${long}</t></is></c></row>`);
    expect(codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': inline })))).toBe(
      'cell_too_long',
    );
    const formula = SHEET(`<row r="1"><c r="A1"><f>${'1+'.repeat(4100)}1</f><v>1</v></c></row>`);
    expect(codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': formula })))).toBe(
      'formula_too_long',
    );
  });

  it('caps cells per worksheet, including cells beyond the columns it reads', () => {
    const cells = '<c r="BZ1"/>'.repeat(XLSX_LIMITS.maxCellsPerSheet + 1);
    const sheet = SHEET(`<row r="1">${cells}</row>`);
    expect(codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': sheet })))).toBe(
      'too_many_cells',
    );
  });

  it('reads the largest legitimate sheet within the limits in reasonable time', () => {
    // 1,500 rows x 16 formula cells = 24,000 cells, inside the fifth review's caps.
    const cols = 'ABCDEFGHIJKLMNOP'.split('');
    const rows: string[] = [];
    for (let r = 1; r <= 1500; r++) {
      rows.push(
        `<row r="${r}">${cols.map((c) => `<c r="${c}${r}"><f>SUM(A${r}:B${r})</f><v>${r}.25</v></c>`).join('')}</row>`,
      );
    }
    const file = workbook({ 'xl/worksheets/sheet1.xml': SHEET(rows.join('')) });
    const started = Date.now();
    const wb = readXlsx(file);
    expect(wb.sheets[0]!.rows).toHaveLength(1500);
    expect(Date.now() - started).toBeLessThan(15000);
  });

  // ---- Third independent review, F1: small uploads that used to cost minutes of CPU or GBs of heap.
  it('refuses shared-formula amplification before expanding it (F1a)', () => {
    const master = Array.from({ length: 2000 }, () => 'A1').join('+'); // ~6,000 characters
    const children = Array.from(
      { length: 400 },
      (_, i) => `<c r="B${i + 2}"><f t="shared" si="0"/></c>`,
    ).join('');
    const sheet = SHEET(
      `<row r="1"><c r="B1"><f t="shared" ref="B1:B401" si="0">${master}</f><v>1</v></c></row><row r="2">${children}</row>`,
    );
    const file = workbook({ 'xl/worksheets/sheet1.xml': sheet });
    expect(file.length).toBeLessThan(40_000);
    const started = Date.now();
    expect(codeOf(() => readXlsx(file))).toBe('too_complex');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('refuses an element flood before building a DOM (F1b)', () => {
    const sheet = SHEET('<row r="1">' + '<a/>'.repeat(XLSX_LIMITS.maxXmlNodes + 1) + '</row>');
    const before = process.memoryUsage().heapUsed;
    const started = Date.now();
    expect(codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': sheet })))).toBe(
      'too_complex',
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(200 * 1024 * 1024);
  });

  it('parses hostile tenant descriptions in bounded time (F1c)', () => {
    for (const filler of ['1', '-', '(', ',', ' + 1']) {
      const raw = `A${filler.repeat(32_000)}x`;
      const started = Date.now();
      parseTenantDescription(raw);
      expect(Date.now() - started, `filler ${JSON.stringify(filler)}`).toBeLessThan(250);
    }
    // Ordinary descriptions still parse as before.
    expect(parseTenantDescription('EXAMPLE TRADERS - G2 + 3(95.25M²)')).toMatchObject({
      tenantName: 'EXAMPLE TRADERS',
      unitCodes: ['G2', 'G3'],
    });
  });

  it('never expands a huge exponent or an overlong number (F1 follow-up)', () => {
    const started = Date.now();
    expect(parseMicro('1E+100000000')).toBeNull();
    expect(parseMicro('1e-100000000')).toBeNull();
    expect(Date.now() - started).toBeLessThan(50);
    expect(parseMicro('1.5E+3')).toBe(1_500_000_000n);
    const sheet = SHEET(`<row r="1"><c r="A1"><v>${'9'.repeat(100)}</v></c></row>`);
    expect(codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': sheet })))).toBe(
      'malformed_xml',
    );
  });

  // ---- Fourth independent review: limits are per workbook, and the remaining parser paths are bounded.
  it('applies the element budget to the whole workbook, not per sheet', () => {
    const n = 22;
    const per = Math.floor(XLSX_LIMITS.maxXmlNodes / 20); // each sheet alone is well under the cap
    const sheets = Array.from(
      { length: n },
      (_, i) => `<sheet name="S${i}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    ).join('');
    const rels = Array.from(
      { length: n },
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    ).join('');
    const parts: Record<string, string> = {
      'xl/workbook.xml': WB.replace(/<sheets>.*<\/sheets>/, `<sheets>${sheets}</sheets>`),
      'xl/_rels/workbook.xml.rels': RELS.replace(/<Relationship .*\/>/, rels),
    };
    for (let i = 1; i <= n; i++)
      parts[`xl/worksheets/sheet${i}.xml`] = SHEET('<row r="1">' + '<a/>'.repeat(per) + '</row>');
    const file = workbook(parts);
    const started = Date.now();
    expect(codeOf(() => readXlsx(file))).toBe('too_complex');
    expect(Date.now() - started).toBeLessThan(5000);
    // Reading only the sheet that is needed costs one sheet, whatever the others hold.
    const one = readXlsx(file, { sheet: 'S0' });
    expect(one.sheets.filter((s) => s.parsed).map((s) => s.name)).toEqual(['S0']);
    expect(listXlsxSheets(file)).toHaveLength(n);
  });

  it('applies the formula budget to the whole workbook', () => {
    const n = 10;
    const master = Array.from({ length: 2000 }, () => 'A1').join('+');
    const cells = Array.from(
      { length: 40 },
      (_, i) => `<c r="B${i + 2}"><f t="shared" si="0"/></c>`,
    ).join('');
    const sheet = SHEET(
      `<row r="1"><c r="B1"><f t="shared" ref="B1:B41" si="0">${master}</f><v>1</v></c></row><row r="2">${cells}</row>`,
    );
    const sheets = Array.from(
      { length: n },
      (_, i) => `<sheet name="S${i}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    ).join('');
    const rels = Array.from(
      { length: n },
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    ).join('');
    const parts: Record<string, string> = {
      'xl/workbook.xml': WB.replace(/<sheets>.*<\/sheets>/, `<sheets>${sheets}</sheets>`),
      'xl/_rels/workbook.xml.rels': RELS.replace(/<Relationship .*\/>/, rels),
    };
    for (let i = 1; i <= n; i++) parts[`xl/worksheets/sheet${i}.xml`] = sheet; // ~250k characters each
    expect(codeOf(() => readXlsx(workbook(parts)))).toBe('too_complex');
  });

  it('never expands a formula range beyond the columns it reads', () => {
    const formula = Array.from({ length: 1000 }, (_, i) => `A${i + 1}:ZZZ${i + 1}`)
      .join('+')
      .slice(0, 8190);
    const started = Date.now();
    const cols = formulaColumns(formula);
    expect(Date.now() - started).toBeLessThan(200);
    expect(cols.size).toBeLessThanOrEqual(XLSX_LIMITS.maxColumns + 1);
  });

  it('matches summary lines in linear time and caps their number', () => {
    const build = (entities: number, lines: number) => {
      const rows: Array<RowSpec | null> = [
        { cells: { B: { v: 'Tenant Schedule MARCH 2026' } } },
        null,
        HEADER,
      ];
      for (let i = 0; i < entities; i++) {
        rows.push({ cells: { A: { v: `Entity ${i} Holdings` } } });
        rows.push({ cells: { A: { v: i + 1 }, B: { v: `Tenant ${i}` }, D: { v: 100 } } });
      }
      rows.push({ cells: { B: { v: 'Summary' } } });
      for (let j = 0; j < lines; j++)
        rows.push({ cells: { B: { v: `Entity ${j} Holdings Pty Ltd` }, D: { v: 100 } } });
      rows.push({ cells: { B: { v: 'Total' }, D: { v: 100 * lines } } });
      return readXlsx(buildXlsx(rows)).sheets[0]!;
    };
    const sheet = build(200, 290);
    const started = Date.now();
    parseRentalSchedule(sheet);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(() => parseRentalSchedule(build(10, 301))).toThrow(/too many sections or summary lines/);
    // At the caps, with many distinct tokens, matching stays fast (fifth review: 500 x 500 took 15.9 s).
    const atCaps = build(290, 290);
    const t0 = Date.now();
    parseRentalSchedule(atCaps);
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  it('caps the workbook and relationships parts on their own (fifth review)', () => {
    const flood = '<a/>'.repeat(XLSX_LIMITS.maxStructureNodes + 1);
    const wb = WB.replace('<sheets>', `<x>${flood}</x><sheets>`);
    const rels = RELS.replace('</Relationships>', `${flood}</Relationships>`);
    const variants: Array<Record<string, string>> = [
      { 'xl/workbook.xml': wb },
      { 'xl/_rels/workbook.xml.rels': rels },
    ];
    for (const parts of variants) {
      const file = workbook(parts);
      expect(file.length).toBeLessThan(5_000);
      const started = Date.now();
      expect(codeOf(() => listXlsxSheets(file))).toBe('too_complex');
      expect(codeOf(() => readXlsx(file))).toBe('too_complex');
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it('counts attributes as well as elements (sixth review)', () => {
    const attrs = Array.from({ length: 80 }, (_, i) => `a${i}="1"`).join(' ');
    const block = `<x ${attrs}/>`;
    const cases: Array<Record<string, string>> = [
      // 9,000 elements carrying 80 attributes each: under the element count, far over the node count.
      { 'xl/workbook.xml': WB.replace('<sheets>', `${block.repeat(9_000)}<sheets>`) },
      { 'xl/worksheets/sheet1.xml': SHEET(`<row r="1">${block.repeat(10_000)}</row>`) },
      {
        'xl/worksheets/sheet1.xml': SHEET(
          `<row r="1"><x ${Array.from({ length: 300_000 }, (_, i) => `b${i}="1"`).join(' ')}/></row>`,
        ),
      },
    ];
    for (const parts of cases) {
      const started = Date.now();
      expect(codeOf(() => readXlsx(workbook(parts), { sheet: 'S' }))).toBe('too_complex');
      expect(Date.now() - started).toBeLessThan(1_500);
    }
  });

  it('chooses the sheet inside one read and parses nothing when no sheet is chosen', () => {
    const file = workbook({});
    const none = readXlsx(file, { sheet: () => undefined });
    expect(none.sheets.every((s) => !s.parsed)).toBe(true);
    const one = readXlsx(file, { sheet: (list) => list[0]!.name });
    expect(one.sheets.filter((s) => s.parsed)).toHaveLength(1);
  });

  it('counts every attribute form and refuses unquoted values (seventh review)', () => {
    const spaced = Array.from({ length: 80 }, (_, i) => 'a' + i + '= ""').join(' ');
    const sheetSpaced = SHEET('<row r="1">' + ('<x ' + spaced + '/>').repeat(10_000) + '</row>');
    let started = Date.now();
    expect(
      codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': sheetSpaced }), { sheet: 'S' })),
    ).toBe('too_complex');
    expect(Date.now() - started).toBeLessThan(1_500);
    const bare = Array.from({ length: 80 }, (_, i) => 'a' + i + '=x').join(' ');
    const unquoted = SHEET('<row r="1">' + ('<x ' + bare + '/>').repeat(10_000) + '</row>');
    started = Date.now();
    expect(
      codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': unquoted }), { sheet: 'S' })),
    ).toBe('too_complex');
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('refuses value-less attributes and bounds character references (eighth review)', () => {
    const bare = SHEET('<row r="1"><x a b c/></row>');
    expect(
      codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': bare }), { sheet: 'S' })),
    ).toBe('malformed_xml');
    const refs = SHEET(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>' +
        '&#65;'.repeat(XLSX_LIMITS.maxXmlNodes + 1) +
        '</t></is></c></row>',
    );
    const started = Date.now();
    expect(
      codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': refs }), { sheet: 'S' })),
    ).toBe('too_complex');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('caps nesting depth and namespace declarations (ninth review)', () => {
    for (const same of [true, false]) {
      let open = '';
      for (let i = 0; i < 20_000; i++) open += same ? '<a xmlns:p="u">' : `<a xmlns:p${i}="u">`;
      const sheet = SHEET(open + '</a>'.repeat(20_000));
      const started = Date.now();
      expect(
        codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': sheet }), { sheet: 'S' })),
      ).toBe('too_complex');
      expect(Date.now() - started).toBeLessThan(500);
    }
    const decls = Array.from(
      { length: XLSX_LIMITS.maxNamespaceDeclarations + 1 },
      (_, i) => `xmlns:n${i}="u"`,
    ).join(' ');
    const flat =
      '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      decls +
      '><sheetData/></worksheet>';
    expect(
      codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': flat }), { sheet: 'S' })),
    ).toBe('too_complex');
  });

  it('counts depth exactly when quoted attribute values contain "/>" (TD-109)', () => {
    // The previous pre-scan took the first '>' after '<' as the end of the tag, so a quoted "/>" made
    // an opening tag look self-closing and nesting went uncounted.
    const deep = SHEET('<row r="1">' + '<a b="/>">'.repeat(100) + '</a>'.repeat(100) + '</row>');
    expect(
      codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': deep }), { sheet: 'S' })),
    ).toBe('too_complex');
    // Within the limit, quoted '>' and '/' are ordinary attribute text.
    const fine = SHEET('<row r="1"><c r="A1" t="inlineStr" x="a/>b"><is><t>ok</t></is></c></row>');
    expect(
      readXlsx(workbook({ 'xl/worksheets/sheet1.xml': fine }), { sheet: 'S' }).sheets[0]!.rows[0]!
        .cells.A!.raw,
    ).toBe('ok');
  });

  it('refuses a part that is not valid UTF-8 instead of importing replacement characters', () => {
    const good = Buffer.from(
      SHEET('<row r="1"><c r="A1" t="inlineStr"><is><t>Fictional Tenant x</t></is></c></row>'),
    );
    const bad = Buffer.from(good);
    bad[bad.indexOf('x</t>')] = 0xff; // an invalid UTF-8 byte inside the cell text
    expect(
      codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': bad }), { sheet: 'S' })),
    ).toBe('malformed_xml');
    expect(
      readXlsx(workbook({ 'xl/worksheets/sheet1.xml': good }), { sheet: 'S' }).sheets[0]!.rows[0]!
        .cells.A!.raw,
    ).toBe('Fictional Tenant x');
  });

  it('scans tags in linear time even when one ">" closes thousands of "<"', () => {
    const sheet = SHEET('<row r="1"><v>' + '<b'.repeat(200_000) + '></v></row>');
    const started = Date.now();
    expect(['too_complex', 'malformed_xml']).toContain(
      codeOf(() => readXlsx(workbook({ 'xl/worksheets/sheet1.xml': sheet }), { sheet: 'S' })),
    );
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
