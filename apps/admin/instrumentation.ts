import type { Instrumentation } from 'next';

// Next.js instrumentation hook (Phase 0 error tracking, TD-82). onRequestError receives every
// uncaught error from route handlers, server components, server actions and the proxy, and hands
// it to lib/errorTracking.ts (structured log line + grouped, redacted app_error_events row). Node
// runtime only: the tracker uses node:crypto and the service-role client.

export function register() {}

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { captureServerError } = await import('./lib/errorTracking');
  await captureServerError(err, {
    source: 'request',
    // The route pattern (/api/v1/cemetery/sites/[id]) when Next.js knows it; otherwise the path,
    // which captureServerError reduces to a pattern and strips of its query string.
    route: context.routePath || request.path,
    method: request.method,
    digest: (err as { digest?: string } | null)?.digest ?? null,
  });
};
