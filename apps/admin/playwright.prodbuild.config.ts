import { defineConfig } from '@playwright/test';
import base from './playwright.config';
import { DEV_ONLY_SPECS } from './e2e/lanes';

// Browser suite against a PRODUCTION build (2026-11-19). Same local Supabase, same blanked third-party keys and same
// test-only flags as playwright.config.ts; only the server differs: `next start` serves a prebuilt bundle, so there is
// no on-demand compilation and far less memory use than `next dev`.
//
// Build first, with local-only public values baked in:
//   NEXT_PUBLIC_DEMO_MODE= ALLOW_DEMO_MODE= NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
//   NEXT_PUBLIC_APP_URL=http://127.0.0.1:3100 npx next build
// then: npx playwright test -c playwright.prodbuild.config.ts
// Specs that need development behaviour (e2e/lanes.ts) run separately with:
//   npx playwright test -c playwright.devonly.config.ts
const server = Array.isArray(base.webServer) ? base.webServer[0] : base.webServer;
if (!server) throw new Error('playwright.config.ts has no webServer');

export default defineConfig({
  ...base,
  testIgnore: ['**/*.prod.spec.ts', ...DEV_ONLY_SPECS],
  webServer: {
    ...server,
    command: 'npx next start -p 3100 -H 127.0.0.1',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // The workbook import is restricted by default on a production build (lib/rentalScheduleImport/rollout.ts);
    // this lane exercises it, so it runs with the import enabled unless the caller says otherwise.
    env: {
      ...(server.env ?? {}),
      NODE_ENV: 'production',
      RENTAL_SCHEDULE_IMPORT_MODE: process.env.RENTAL_SCHEDULE_IMPORT_MODE ?? 'enabled',
    },
  },
});
