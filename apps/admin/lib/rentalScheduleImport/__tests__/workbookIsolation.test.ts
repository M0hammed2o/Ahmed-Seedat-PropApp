import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { processWorkbook } from '../processWorkbook';
import {
  WORKBOOK_ISOLATION,
  WorkbookBusyError,
  acquireWorkbookSlot,
  processWorkbookIsolated,
  readBodyWithin,
  workbookSlotState,
} from '../workbookIsolation';
import { fictionalSchedule } from './fixtures';
import { rawZip } from './hostileZip';

// TD-107: uploads are read in a worker thread with its own heap limit, a wall-clock timeout that
// terminates it, and bounded admission. Fictional data only.

const CT =
  '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
const WB =
  '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>';
const RELS =
  '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
const SHEET = (data: string) =>
  `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${data}</sheetData></worksheet>`;
const workbook = (sheet: string | Buffer, declaredSize?: number) =>
  rawZip([
    { name: '[Content_Types].xml', data: Buffer.from(CT) },
    { name: 'xl/workbook.xml', data: Buffer.from(WB) },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(RELS) },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: Buffer.isBuffer(sheet) ? sheet : Buffer.from(sheet),
      ...(declaredSize ? { declaredSize } : {}),
    },
  ]);
/** A legitimate 2,000-row formula sheet: the largest shape a real schedule plausibly takes. */
function largeLegitimate(): Buffer {
  const cols = 'ABCDEFGHIJKLMNO'.split('');
  const rows: string[] = [];
  for (let r = 1; r <= 2000; r++) {
    rows.push(
      `<row r="${r}">${cols.map((c) => `<c r="${c}${r}"><f>SUM(A${r}:B${r})</f><v>${r}.25</v></c>`).join('')}</row>`,
    );
  }
  return workbook(SHEET(rows.join('')));
}
const fresh = (b: Buffer) => new Uint8Array(b); // processWorkbookIsolated detaches what it is given

describe('rental-schedule upload isolation (TD-107)', () => {
  const saved = { ...WORKBOOK_ISOLATION };
  afterEach(() => Object.assign(WORKBOOK_ISOLATION, saved));

  it('spawns the worker in the only form the Next.js build compiles (literal URL and options)', () => {
    // Vitest bundles the worker itself, so only this static check protects the production build: a
    // computed URL or an options variable makes Turbopack skip compiling the worker (observed).
    const source = readFileSync(new URL('../workbookIsolation.ts', import.meta.url), 'utf8');
    expect(source).toContain(
      "return new Worker(new URL('./workbookWorker.ts', import.meta.url), { ...options });",
    );
    expect(source).not.toContain('import.meta.url), options)');
  });

  it('returns exactly what in-process processing returns for a legitimate workbook', async () => {
    const file = fictionalSchedule(0);
    const isolated = await processWorkbookIsolated(fresh(file), '');
    expect(isolated.ok).toBe(true);
    expect(isolated).toEqual(processWorkbook(fresh(file), ''));
  });

  it('answers hostile workbooks with the same typed errors, from inside the worker', async () => {
    const bomb = workbook(
      Buffer.concat([Buffer.from(SHEET('')), Buffer.alloc(64 * 1024 * 1024, 0x20)]),
      1000,
    );
    const dtd = workbook(
      '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><worksheet/>',
    );
    const flood = workbook(SHEET('<row r="1">' + '<a/>'.repeat(260_000) + '</row>'));
    const quotedDepth = workbook(
      SHEET('<row r="1">' + '<a b="/>">'.repeat(100) + '</a>'.repeat(100) + '</row>'),
    );
    const cases: Array<[Buffer, string]> = [
      [bomb, 'part_too_large'],
      [dtd, 'malformed_xml'],
      [flood, 'too_complex'],
      [quotedDepth, 'too_complex'], // TD-109: a quoted "/>" no longer hides nesting depth
    ];
    for (const [file, code] of cases) {
      const outcome = await processWorkbookIsolated(fresh(file), 'S');
      expect(outcome, code).toMatchObject({ ok: false, status: 422, code });
    }
  });

  it('terminates a worker that passes the time limit and reports it as too complex', async () => {
    const started = Date.now();
    const outcome = await processWorkbookIsolated(fresh(largeLegitimate()), 'S', {
      timeoutMs: 50,
    });
    expect(outcome).toMatchObject({ ok: false, status: 422, code: 'too_complex' });
    expect(outcome.ok ? '' : outcome.message).toMatch(/too long/);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The next upload is processed normally afterwards.
    expect((await processWorkbookIsolated(fresh(fictionalSchedule(1)), '')).ok).toBe(true);
  });

  it('ends a worker that exceeds its heap limit without affecting the server', async () => {
    const outcome = await processWorkbookIsolated(fresh(largeLegitimate()), 'S', {
      resourceLimits: { maxOldGenerationSizeMb: 4, maxYoungGenerationSizeMb: 1 },
    });
    expect(outcome).toMatchObject({ ok: false, status: 422, code: 'too_complex' });
    expect(outcome.ok ? '' : outcome.message).toMatch(/memory/);
    expect((await processWorkbookIsolated(fresh(fictionalSchedule(2)), '')).ok).toBe(true);
  });

  it('keeps the server thread responsive while a large workbook is processed', async () => {
    const file = largeLegitimate();
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    const outcome = await processWorkbookIsolated(fresh(file), 'S');
    histogram.disable();
    expect(outcome.ok).toBe(false); // the sheet has no schedule header; reading it is the cost
    expect(outcome.ok ? '' : outcome.code).not.toBe('too_complex');
    // In-process, the same read blocks the event loop for its whole duration (~0.5-1 s measured).
    expect(histogram.max / 1e6).toBeLessThan(200);
  });

  it('admits one upload at a time with a short queue, and refuses the rest at once', async () => {
    expect(workbookSlotState()).toEqual({ active: 0, queued: 0 });
    const first = await acquireWorkbookSlot();
    const second = acquireWorkbookSlot();
    const third = acquireWorkbookSlot();
    expect(workbookSlotState()).toEqual({ active: 1, queued: 2 });
    await expect(acquireWorkbookSlot()).rejects.toBeInstanceOf(WorkbookBusyError);
    first();
    first(); // releasing twice is harmless
    const secondRelease = await second;
    expect(workbookSlotState()).toEqual({ active: 1, queued: 1 });
    secondRelease();
    (await third)();
    expect(workbookSlotState()).toEqual({ active: 0, queued: 0 });
  });

  it('refuses a stalled body at the deadline even when cancelling the stream never settles', async () => {
    // A real Next.js request stream: no more data, and cancel() never resolves while the client keeps
    // the socket open (twelfth review). Awaiting the cancel held the read slot for ~300 s.
    (WORKBOOK_ISOLATION as { bodyReadDeadlineMs: number }).bodyReadDeadlineMs = 200;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel: () => new Promise<void>(() => undefined),
    });
    const started = Date.now();
    await expect(readBodyWithin(stalled, 1024)).resolves.toEqual({ ok: false, reason: 'too_slow' });
    expect(Date.now() - started).toBeLessThan(1_000);
    const growing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(600));
      },
      cancel: () => new Promise<void>(() => undefined),
    });
    await expect(readBodyWithin(growing, 1024)).resolves.toEqual({
      ok: false,
      reason: 'too_large',
    });
  });

  it('refuses an upload that waits too long for a slot', async () => {
    (WORKBOOK_ISOLATION as { queueWaitMs: number }).queueWaitMs = 30;
    const held = await acquireWorkbookSlot();
    await expect(acquireWorkbookSlot()).rejects.toBeInstanceOf(WorkbookBusyError);
    expect(workbookSlotState()).toEqual({ active: 1, queued: 0 });
    held();
    expect(workbookSlotState()).toEqual({ active: 0, queued: 0 });
  });
});
