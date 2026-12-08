// Resource isolation for rental-schedule uploads (TD-107).
//
// Every upload is read and parsed in a worker thread (workbookWorker.ts), never on the server's own
// thread, so:
//   - its JavaScript heap is capped by the worker's own V8 limits; running out of memory ends the
//     worker (ERR_WORKER_OUT_OF_MEMORY), not the server process;
//   - a wall-clock timeout terminates the worker mid-parse, which a synchronous parse on the main
//     thread could never do;
//   - the server's event loop keeps serving other requests while a workbook is processed;
//   - uploads pass two bounded stages. Reading the request body: at most maxBodyReads at once per
//     server process, one per user, each with a deadline (eleventh review F2: a client that never
//     finished its body held the only worker slot). Processing: at most maxConcurrent workers with a
//     short queue, entered only once the whole body has arrived. Anything beyond is refused (503).
// Heap limits do not cover memory outside the V8 heap (Buffers, zlib), so they are paired with the
// reader's own byte budgets: at most 5 MB uploaded, 8 MB inflated per part and 32 MB per workbook
// (zipReader.ts), and a node budget whose cost the compact XML tree keeps to tens of MB (liteXml.ts).
// Nothing is staged until the worker has returned a complete result, so a rejected, crashed or
// timed-out upload leaves no data behind.

import { Worker, type WorkerOptions } from 'node:worker_threads';
import type { WorkbookOutcome } from './processWorkbook';

export const WORKBOOK_ISOLATION = {
  /** Workers processing uploads at once, per server process. */
  maxConcurrent: 1,
  /** Uploads allowed to wait for a worker; any more are refused immediately. */
  maxQueued: 2,
  /** How long an upload may wait for a worker before it is refused. */
  queueWaitMs: 20_000,
  /** Request bodies being received at once, per server process (each at most ~5 MB). */
  maxBodyReads: 4,
  /** Time allowed to receive a whole request body; a slower upload is refused (408). */
  bodyReadDeadlineMs: 30_000,
  /** Wall-clock limit for one workbook; the worker is terminated when it passes. The slowest
   *  legitimate workbook measured takes about 1 s and the worst hostile shape about 3.5 s
   *  (2026-12-07). */
  timeoutMs: 15_000,
  /** V8 limits for the worker. Measured peaks (2026-12-07): about 50 MB of heap for a 2,000-row
   *  formula sheet, under 100 MB of process growth for the worst hostile shape. */
  resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
} as const;

export class WorkbookBusyError extends Error {
  constructor() {
    super('Another workbook is being read');
    this.name = 'WorkbookBusyError';
  }
}

// ---- Admission: counting semaphores with a bounded FIFO queue. Limits are read on every call so
// tests can tune WORKBOOK_ISOLATION.
function createAdmission(
  limits: () => { maxConcurrent: number; maxQueued: number; queueWaitMs: number },
) {
  let active = 0;
  const waiting: Array<{ grant: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  const release = () => {
    const next = waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.grant(); // the slot passes straight to the next waiter; `active` is unchanged
    } else {
      active = Math.max(0, active - 1);
    }
  };
  const acquire = (): Promise<() => void> => {
    let released = false;
    const once = () => {
      if (released) return;
      released = true;
      release();
    };
    const { maxConcurrent, maxQueued, queueWaitMs } = limits();
    if (active < maxConcurrent) {
      active++;
      return Promise.resolve(once);
    }
    if (waiting.length >= maxQueued) return Promise.reject(new WorkbookBusyError());
    return new Promise((resolve, reject) => {
      const entry = {
        grant: () => resolve(once),
        timer: setTimeout(() => {
          const at = waiting.indexOf(entry);
          if (at !== -1) waiting.splice(at, 1);
          reject(new WorkbookBusyError());
        }, queueWaitMs),
      };
      waiting.push(entry);
    });
  };
  return { acquire, state: () => ({ active, queued: waiting.length }) };
}

const workerGate = createAdmission(() => ({
  maxConcurrent: WORKBOOK_ISOLATION.maxConcurrent,
  maxQueued: WORKBOOK_ISOLATION.maxQueued,
  queueWaitMs: WORKBOOK_ISOLATION.queueWaitMs,
}));
const bodyGate = createAdmission(() => ({
  maxConcurrent: WORKBOOK_ISOLATION.maxBodyReads,
  maxQueued: 0,
  queueWaitMs: 0,
}));
const uploadingUsers = new Set<string>();

/** Reserves a worker slot. Resolves with a release function (safe to call more than once), or
 *  rejects with WorkbookBusyError when the queue is full or the wait passes queueWaitMs. */
export const acquireWorkbookSlot = workerGate.acquire;
/** Current worker admission state, for tests and diagnostics. */
export const workbookSlotState = workerGate.state;

/** Reserves the right to receive one upload body for this user: one at a time per user, at most
 *  maxBodyReads at once overall. Resolves with a release function, or rejects with WorkbookBusyError. */
export async function acquireUploadReadSlot(userId: string): Promise<() => void> {
  if (uploadingUsers.has(userId)) throw new WorkbookBusyError();
  uploadingUsers.add(userId);
  let releaseGate: () => void;
  try {
    releaseGate = await bodyGate.acquire();
  } catch (e) {
    uploadingUsers.delete(userId);
    throw e;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    uploadingUsers.delete(userId);
    releaseGate();
  };
}
/** Current body-read admission state, for tests and diagnostics. */
export function uploadReadSlotState(): { active: number; users: number } {
  return { active: bodyGate.state().active, users: uploadingUsers.size };
}

/**
 * Receives a request body of at most `limit` bytes within WORKBOOK_ISOLATION.bodyReadDeadlineMs.
 * Never buffers more than `limit` bytes; cancels the stream on refusal.
 *
 * The cancel is fired and NOT awaited (twelfth review): on a real Next.js request stream,
 * `reader.cancel()` does not settle while the client keeps the socket open and sends nothing, so
 * awaiting it held the read slot until Node's own 300 s request timeout.
 */
export async function readBodyWithin(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<
  | { ok: true; bytes: Buffer<ArrayBuffer> }
  | { ok: false; reason: 'too_large' | 'too_slow' | 'missing' }
> {
  const reader = body?.getReader();
  if (!reader) return { ok: false, reason: 'missing' };
  const deadline = Date.now() + WORKBOOK_ISOLATION.bodyReadDeadlineMs;
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const remaining = deadline - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), Math.max(0, remaining));
      }),
    ]);
    clearTimeout(timer);
    if (next === 'timeout') {
      void reader.cancel().catch(() => undefined); // never awaited: see the note above readBodyWithin
      return { ok: false, reason: 'too_slow' };
    }
    if (next.done) break;
    received += next.value.byteLength;
    if (received > limit) {
      void reader.cancel().catch(() => undefined); // never awaited: see the note above readBodyWithin
      return { ok: false, reason: 'too_large' };
    }
    chunks.push(next.value);
  }
  const bytes = Buffer.concat(chunks);
  chunks.length = 0;
  return { ok: true, bytes };
}

// ---- The worker itself.
function spawnWorker(options: WorkerOptions): Worker {
  // Tests run TypeScript sources that a bare worker thread cannot load, so the test setup bundles the
  // worker and points here. Honoured only under Vitest; production always uses the bundled entry.
  // NODE_ENV is inlined as 'production' by the Next.js build, so this branch is removed from it.
  const override =
    process.env.NODE_ENV === 'test' && process.env.VITEST
      ? process.env.RENTAL_SCHEDULE_WORKER_URL
      : undefined;
  if (override) return new Worker(/* turbopackIgnore: true */ new URL(override), options);
  // Both arguments must stay literal for the Next.js (Turbopack) build to compile the worker as its own
  // chunk: the URL as `new URL('./…', import.meta.url)` and the options as an object literal. A computed
  // URL made the bundler try to bundle the whole project; an options VARIABLE made it copy the raw .ts
  // file, which then fails at runtime (both observed 2026-12-07). Guarded by workbookIsolation.test.ts.
  return new Worker(new URL('./workbookWorker.ts', import.meta.url), { ...options });
}

const TOO_COMPLEX = (message: string): WorkbookOutcome => ({
  ok: false,
  status: 422,
  code: 'too_complex',
  message,
});

/**
 * Processes one upload in a fresh worker. The bytes are transferred, not copied: the caller's buffer
 * is detached afterwards. Always resolves; it never throws for anything the workbook does.
 */
export function processWorkbookIsolated(
  bytes: Uint8Array,
  requestedSheet: string,
  options: {
    timeoutMs?: number;
    resourceLimits?: { maxOldGenerationSizeMb?: number; maxYoungGenerationSizeMb?: number };
  } = {},
): Promise<WorkbookOutcome> {
  // Transfer only a buffer this view owns outright; otherwise copy into one first.
  const owned =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes
      : new Uint8Array(bytes);
  return new Promise<WorkbookOutcome>((resolve) => {
    let settled = false;
    let worker: Worker;
    const finish = (outcome: WorkbookOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeAllListeners();
      worker.on('error', () => undefined); // a late error after termination must not go unhandled
      void worker.terminate().catch(() => undefined);
      resolve(outcome);
    };
    try {
      worker = spawnWorker({
        workerData: { bytes: owned, sheet: requestedSheet },
        transferList: [owned.buffer as ArrayBuffer],
        resourceLimits: { ...WORKBOOK_ISOLATION.resourceLimits, ...options.resourceLimits },
        // The worker needs no configuration: never copy the server's environment (keys) into it.
        env: {},
        stdout: true,
        stderr: true,
      });
    } catch {
      resolve({
        ok: false,
        status: 503,
        code: 'import_unavailable',
        message: 'Workbook imports are unavailable right now. Try again later.',
      });
      return;
    }
    const timer = setTimeout(
      () => finish(TOO_COMPLEX('The workbook took too long to read.')),
      options.timeoutMs ?? WORKBOOK_ISOLATION.timeoutMs,
    );
    worker.once('message', (outcome: WorkbookOutcome) => finish(outcome));
    worker.once('error', (error: Error & { code?: string }) =>
      finish(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? TOO_COMPLEX('The workbook needs more memory than an import may use.')
          : {
              ok: false,
              status: 500,
              code: 'import_failed',
              message: 'This workbook could not be read.',
              diagnostic: `worker error ${error.code ?? error.name}`,
            },
      ),
    );
    worker.once('exit', (exitCode) =>
      finish({
        ok: false,
        status: 500,
        code: 'import_failed',
        message: 'This workbook could not be read.',
        diagnostic: `worker exited (${exitCode}) without a result`,
      }),
    );
  });
}
