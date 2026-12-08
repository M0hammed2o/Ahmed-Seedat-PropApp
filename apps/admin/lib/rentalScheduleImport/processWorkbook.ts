// Everything an upload costs in CPU and memory, as one pure, synchronous function: read the archive,
// choose the worksheet, parse and reconcile it, and build the staging payload. It touches no database,
// network or file system, so it can run in the isolated worker (workbookWorker.ts) and its result --
// plain JSON-cloneable data -- is all that crosses back to the server (TD-107).

import { XlsxReadError, readXlsx } from './xlsxReader';
import { ScheduleParseError, parseRentalSchedule } from './parser';
import { buildStagingPayload } from './staging';

export type StagingPayload = ReturnType<typeof buildStagingPayload>;

export type WorkbookOutcome =
  | { ok: true; sheetName: string; title: string | null; payload: StagingPayload }
  | {
      ok: false;
      /** HTTP status the route answers with. */
      status: 422 | 500 | 503;
      code: string;
      message: string;
      details?: Record<string, unknown>;
      /** Server-log only: why the worker failed (an error class or code, never workbook content). */
      diagnostic?: string;
    };

export function processWorkbook(bytes: Uint8Array, requestedSheet: string): WorkbookOutcome {
  let workbook;
  try {
    // One read of the archive and structure; the chooser picks the sheet before any worksheet is parsed
    // (fourth review), so other sheets cost nothing.
    workbook = readXlsx(bytes, {
      sheet: (list) => {
        if (requestedSheet) return list.find((s) => s.name === requestedSheet)?.name;
        const visible = list.filter((s) => s.state === 'visible');
        return visible.length === 1 ? visible[0]!.name : undefined;
      },
    });
  } catch (e) {
    if (e instanceof XlsxReadError)
      return { ok: false, status: 422, code: e.code, message: e.message };
    throw e;
  }
  const sheet = workbook.sheets.find((s) => s.parsed);
  if (!sheet) {
    return {
      ok: false,
      status: 422,
      code: 'sheet_required',
      message: 'Choose which worksheet holds the rental schedule.',
      details: { sheets: workbook.sheets.map((s) => ({ name: s.name, state: s.state })) },
    };
  }

  let parsed;
  try {
    parsed = parseRentalSchedule(sheet);
  } catch (e) {
    if (e instanceof ScheduleParseError)
      return { ok: false, status: 422, code: e.code, message: e.message };
    throw e;
  }

  const payload = buildStagingPayload(parsed);
  if (workbook.externalLinks > 0) {
    payload.issues.push({
      code: 'external_links_ignored',
      severity: 'warning',
      row: null,
      field: null,
      message: `The workbook links to ${workbook.externalLinks} other workbook(s). Those links were not opened; values that came from them are taken as cached in this file.`,
    });
  }
  return { ok: true, sheetName: sheet.name, title: parsed.title, payload };
}
