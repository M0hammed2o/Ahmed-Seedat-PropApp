import PizZip from 'pizzip';

// ---------------------------------------------------------------------------------------------
// A tiny xlsx writer for fictional fixtures (no client workbook is ever committed).

export type CellSpec = {
  v?: number | string;
  f?: string;
  shared?: { si: number; ref?: string };
  ss?: boolean;
};
export type RowSpec = { cells: Record<string, CellSpec>; hidden?: boolean };

const FIXED_DATE = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function buildXlsx(rows: Array<RowSpec | null>, sheetName = 'Rental schedule'): Buffer {
  const shared: string[] = [];
  const rowXml = rows
    .map((spec, i) => {
      if (!spec) return '';
      const r = i + 1;
      const cells = Object.entries(spec.cells)
        .map(([col, c]) => {
          const ref = `${col}${r}`;
          let f = '';
          if (c.shared) {
            f = c.f
              ? `<f t="shared" ref="${c.shared.ref}" si="${c.shared.si}">${esc(c.f)}</f>`
              : `<f t="shared" si="${c.shared.si}"/>`;
          } else if (c.f) {
            f = `<f>${esc(c.f)}</f>`;
          }
          if (typeof c.v === 'string') {
            if (c.ss) {
              shared.push(c.v);
              return `<c r="${ref}" t="s">${f}<v>${shared.length - 1}</v></c>`;
            }
            return `<c r="${ref}" t="inlineStr">${f}<is><t>${esc(c.v)}</t></is></c>`;
          }
          return `<c r="${ref}">${f}${c.v === undefined ? '' : `<v>${c.v}</v>`}</c>`;
        })
        .join('');
      return `<row r="${r}"${spec.hidden ? ' hidden="1"' : ''}>${cells}</row>`;
    })
    .join('');
  // A fixed entry date keeps the bytes (and so the SHA-256 the importer uses for idempotency)
  // identical across calls; pizzip otherwise stamps the current time with 2-second resolution, which
  // made "upload the same file twice" tests fail whenever the two calls straddled a 2-second tick.
  const zip = new PizZip();
  const file = (name: string, data: string) => zip.file(name, data, { date: FIXED_DATE });
  file(
    '[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  );
  file(
    'xl/workbook.xml',
    `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  file(
    'xl/_rels/workbook.xml.rels',
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:P${rows.length}"/><sheetData>${rowXml}</sheetData></worksheet>`,
  );
  file(
    'xl/sharedStrings.xml',
    `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`,
  );
  return zip.generate({ type: 'nodebuffer' }) as Buffer;
}

export const HEADER: RowSpec = {
  cells: Object.fromEntries(
    [
      ['A', 'No'],
      ['B', 'Tenant'],
      ['C', 'Opening Balance'],
      ['D', 'Basic Rent'],
      ['E', 'VAT %'],
      ['F', 'Total Rental'],
      ['G', 'Water'],
      ['H', 'Electricity'],
      ['I', 'Other Expenses'],
      ['J', 'VAT on Expenses'],
      ['K', 'Total Expense'],
      ['L', 'Deposit'],
      ['M', 'Suspense'],
      ['N', 'Total'],
      ['O', 'Receipt'],
      ['P', 'Outstanding Balance'],
    ].map(([c, v]) => [c, { v, ss: true } as CellSpec]),
  ),
};

/** Builds the fictional schedule starting `offset` blank rows lower, so tests can prove that
 *  nothing depends on fixed row numbers. */
export function fictionalSchedule(offset = 0): Buffer {
  const rows: Array<RowSpec | null> = [];
  const at = (n: number) => n + offset; // logical row -> sheet row
  const put = (n: number, spec: RowSpec) => {
    rows[at(n) - 1] = spec;
  };
  const rec = (
    n: number,
    ref: number | undefined,
    name: string | undefined,
    v: Partial<Record<string, number>>,
    extra: Record<string, CellSpec> = {},
  ): RowSpec => {
    const r = at(n);
    const cells: Record<string, CellSpec> = {};
    if (ref !== undefined) cells.A = { v: ref };
    if (name !== undefined) cells.B = { v: name };
    for (const [col, val] of Object.entries(v)) cells[col] = { v: val };
    cells.F = { f: `D${r}*(1+E${r}%)`, v: (v.D ?? 0) * (1 + (v.E ?? 0) / 100) };
    const exp = (v.G ?? 0) + (v.H ?? 0) + (v.I ?? 0);
    cells.J = { f: `SUM(G${r}:I${r})*15%`, v: exp * 0.15 };
    cells.K = { f: `SUM(G${r}:J${r})`, v: exp * 1.15 };
    const total = (cells.F.v as number) + exp * 1.15 - (v.M ?? 0);
    cells.N = { f: `F${r}+K${r}-M${r}`, v: total };
    cells.P = { f: `C${r}+N${r}+O${r}`, v: (v.C ?? 0) + total + (v.O ?? 0) };
    return { cells: { ...cells, ...extra } };
  };
  put(1, { cells: { B: { v: 'Tenant Schedule MARCH 2026', ss: true } } });
  put(3, HEADER);
  put(4, { cells: { A: { v: 'Example Holdings' } } });
  put(5, { cells: { A: { v: 'A' }, B: { v: 'Example Centre - 1 Main Road' } } });
  put(
    6,
    rec(
      6,
      1,
      'ACME TRADING - G1 (100.00M²)',
      { C: 1000, D: 10000, E: 15, H: 500, L: 20000, O: -12000 },
      {
        J: {
          f: `SUM(G${at(6)}:I${at(6)})*15%`,
          shared: { si: 0, ref: `J${at(6)}:J${at(7)}` },
          v: 75,
        },
      },
    ),
  );
  put(
    7,
    rec(
      7,
      2,
      'BETA CO - G2 + 3(80.00M²)',
      { D: 8000, E: 15, O: -9200 },
      { J: { shared: { si: 0 }, v: 0 } },
    ),
  );
  put(8, rec(8, 3, 'VACANT - G4 (50.00M²)', { D: 4000, E: 15 }, { P: {} }));
  // Duplicate reference 3; blank VAT %; outstanding formula uses Basic Rent instead of Opening Balance.
  put(
    9,
    rec(
      9,
      3,
      'Gamma Ltd',
      { C: -500, D: 2000, O: -2000 },
      { P: { f: `D${at(9)}+N${at(9)}+O${at(9)}`, v: 2000 } },
    ),
  );
  put(10, { cells: { A: { v: 5 }, E: { v: 15 }, F: { f: `D${at(10)}*(1+E${at(10)}%)`, v: 0 } } }); // placeholder; ref 4 missing
  put(11, {
    cells: { B: { v: 'MAIN HOUSE' }, A: { v: 6 }, F: { f: `D${at(11)}*(1+E${at(11)}%)`, v: 0 } },
  });
  put(12, {
    cells: {
      B: { v: 'SUBTOTAL' },
      C: { v: 500 },
      D: { v: 24000 },
      F: { v: 26700 },
      H: { v: 500 },
      J: { v: 75 },
      K: { v: 575 },
      L: { v: 20000 },
      N: { v: 27275 },
      O: { v: -23200 },
      // P (outstanding) deliberately missing on the subtotal
    },
  });
  put(13, { hidden: true, cells: { B: { v: 'As per ledger' }, C: { f: `C${at(12)}`, v: 500 } } });
  put(14, {
    cells: { B: { v: 'Standalone Building' }, P: { f: `D${at(14)}+N${at(14)}+O${at(14)}`, v: 0 } },
  });
  put(15, rec(15, 7, 'Delta Shop', { D: 1000, E: 15 }));
  put(16, {
    cells: { B: { v: 'SUBTOTAL' }, D: { v: 1000 }, F: { v: 1150 }, N: { v: 1150 }, P: { v: 1150 } },
  });
  put(17, { cells: { B: { v: '50% SHARE TO PARTNER' } } });
  put(18, { cells: { A: { v: 'Example Trust' } } });
  put(19, rec(19, 8, 'Epsilon', { D: 3000, E: 0, G: 100, O: -3115 }));
  put(20, {
    cells: {
      B: { v: 'SUBTOTAL' },
      D: { v: 3000 },
      G: { v: 100 },
      J: { v: 15 },
      K: { v: 115 },
      N: { v: 3115 },
    },
  });
  put(22, { cells: { B: { v: 'Summary' } } });
  put(23, { cells: { B: { v: 'Example Holdings Pty Ltd' }, D: { v: 24000 }, F: { v: 26700 } } });
  put(24, { cells: { B: { v: 'Standalone Building' }, D: { v: 1000 }, F: { v: 1150 } } });
  put(25, { cells: { B: { v: 'Example Trust' }, D: { v: 3000 }, F: { v: 0 } } });
  put(26, { cells: { B: { v: 'Total' }, D: { v: 28000 }, F: { v: 27850 }, O: { v: 0 } } });
  return buildXlsx(rows);
}
