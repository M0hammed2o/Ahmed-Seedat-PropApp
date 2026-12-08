// Worker-thread entry for rental-schedule uploads (TD-107). Runs processWorkbook() on the uploaded
// bytes inside its own V8 isolate with its own heap limit, posts the plain-data outcome back once and
// exits. The server process never builds the workbook's structures itself, and a workbook that runs
// out of memory or time takes down only this worker.

import { parentPort, workerData } from 'node:worker_threads';
import { processWorkbook, type WorkbookOutcome } from './processWorkbook';

const { bytes, sheet } = workerData as { bytes: Uint8Array; sheet: string };
let outcome: WorkbookOutcome;
try {
  outcome = processWorkbook(bytes, sheet);
} catch (error) {
  // Never echo an unexpected error's text: it could quote workbook content. Only its class name is
  // passed back, for the server log.
  outcome = {
    ok: false,
    status: 500,
    code: 'import_failed',
    message: 'This workbook could not be read.',
    diagnostic: error instanceof Error ? error.name : typeof error,
  };
}
parentPort!.postMessage(outcome);
