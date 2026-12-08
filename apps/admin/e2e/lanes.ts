// Which browser specs need a DEVELOPMENT server (2026-11-19). Everything else runs against a production build
// (playwright.prodbuild.config.ts), which is far lighter on memory than `next dev` and has no on-demand compilation.
//
// A spec belongs here only when it exercises behaviour a production build deliberately refuses, so the refusal is
// correct and must not be weakened:
//   - mock payment gateway / mock OCR / local smart-utility endpoints (refused when NODE_ENV=production);
//   - cemetery portal test codes and test payments (refused in production);
//   - X-Forwarded-For client-IP handling (production trusts only the CDN header; its own spec is *.prod.spec.ts).
// Keep this list evidence-based: add a spec only with the production refusal it hits.
//
// Evidence: full suite against a production build on 2026-11-19 (73 passed, 19 failed). Each failure below hit a
// deliberate production refusal; whole files are listed because Playwright lanes select by file.
//   uploads -- production scans uploads only with Cloudmersive and refuses every upload without it (fail closed;
//              lib/providers/malwareScan.ts). The development lane scans with a real local ClamAV instead.
//   client IP -- production trusts only CF-Connecting-IP, so per-test X-Forwarded-For isolation (and the sign-in
//              rate-limit buckets it gives each test) only exists in development (lib/clientIp.ts).
//   portal test codes / test payments -- refused in production (lib/cemetery/publicServer.ts).
export const DEV_ONLY_SPECS: string[] = [
  '**/applicant-and-lease-prep.spec.ts', // uploads (applicant document, lease template)
  '**/auth-security.spec.ts', // client IP: per-test sign-in rate-limit isolation
  '**/cemetery-product-demo.spec.ts', // uploads, portal test codes, test payments
  '**/client-ip-security.spec.ts', // client IP: tests the development-mode behaviour itself
  '**/property-compliance-workflow.spec.ts', // uploads (compliance documents, levy statement)
  '**/property-lease-workflow.spec.ts', // uploads (lease document)
  '**/property-workflow-ui.spec.ts', // uploads (property photo)
  '**/utilities-readiness.spec.ts', // uploads (meter-reading photo evidence)
  '**/v1-closeout-ownership-accounting-referral.spec.ts', // uploads (expense evidence)
  '**/v1-closeout-tenancy-flows.spec.ts', // uploads (applicant document)
];
