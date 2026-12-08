import { defineConfig } from '@playwright/test';
import base from './playwright.config';
import { DEV_ONLY_SPECS } from './e2e/lanes';

// The few browser specs that need a development server (e2e/lanes.ts explains why each one is listed).
// A cold `next dev` start took over 120 s on the slow test volume, so this lane allows 10 minutes to start.
const server = Array.isArray(base.webServer) ? base.webServer[0] : base.webServer;

export default defineConfig({
  ...base,
  testMatch: DEV_ONLY_SPECS.length ? DEV_ONLY_SPECS : ['__no_dev_only_specs__'],
  webServer: server ? { ...server, timeout: 600_000 } : undefined,
});
