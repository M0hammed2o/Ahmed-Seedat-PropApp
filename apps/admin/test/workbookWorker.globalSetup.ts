// Vitest global setup (TD-107): rental-schedule uploads are processed in a worker thread, and a bare
// worker thread cannot load the TypeScript sources Vitest runs. Bundle the worker entry once, with the
// esbuild that Vitest's own toolchain (Vite) already installs, and point the isolation runner at it.
// workbookIsolation.ts honours RENTAL_SCHEDULE_WORKER_URL only under Vitest; the Next.js build bundles
// the worker itself in production.
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export default async function setup() {
  const fromHere = createRequire(import.meta.url);
  const fromVitest = createRequire(fromHere.resolve('vitest/package.json'));
  const esbuild = createRequire(fromVitest.resolve('vite/package.json'))('esbuild') as {
    build(options: Record<string, unknown>): Promise<unknown>;
  };
  const dir = mkdtempSync(join(tmpdir(), 'rental-schedule-worker-'));
  const outfile = join(dir, 'workbookWorker.mjs');
  await esbuild.build({
    entryPoints: [
      fileURLToPath(new URL('../lib/rentalScheduleImport/workbookWorker.ts', import.meta.url)),
    ],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'silent',
  });
  process.env.RENTAL_SCHEDULE_WORKER_URL = pathToFileURL(outfile).href;
  return () => rmSync(dir, { recursive: true, force: true });
}
