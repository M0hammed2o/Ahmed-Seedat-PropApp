import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

// Error tracking (TD-82, Cemetery V2 audit finding 11; Phase 0, migration 190). Vendor-free and R0:
// every uncaught server error (instrumentation.ts onRequestError) and every explicitly captured
// failure (billing webhook, daily jobs) is
//   1. written to the server log as ONE structured JSON line (Render keeps these), and
//   2. grouped in app_error_events by fingerprint -- one row per distinct problem with a count and
//      first/last seen -- readable only by the service role (Platform Admin -> System).
// An optional e-mail alert goes to ERROR_ALERT_EMAIL for a new problem, or one that has not been
// alerted for 24 hours (requires Resend to be configured). Nothing here ever throws: error capture
// must not turn into a second failure.
//
// Redaction happens BEFORE anything leaves the process: tokens, keys, e-mail addresses, phone/ID
// numbers and record ids are replaced, query strings are never recorded, and only the route
// PATTERN is kept (/api/v1/cemetery/sites/[id], not the id).

export type ErrorSource = 'request' | 'job' | 'webhook';

export interface ErrorContext {
  source: ErrorSource;
  /** Route pattern or job name. Concrete paths are reduced to a pattern by routePattern(). */
  route?: string | null;
  method?: string | null;
  /** Next.js error digest, when there is one (correlates with the digest shown to the user). */
  digest?: string | null;
}

const REDACTIONS: [RegExp, string][] = [
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[jwt]'],
  [/\b(?:sb_secret|sb_publishable|sk_live|sk_test|rk_live|re)_[A-Za-z0-9_-]{8,}/g, '[secret]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [
    /\b(password|passphrase|token|secret|api[_-]?key|authorization|signature)=[^&\s"']+/gi,
    '$1=[redacted]',
  ],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]'],
  // Phone numbers, SA ID numbers, account numbers: any run of 7+ digits (spaces/dashes allowed).
  [/\+?\d(?:[\s-]?\d){6,}/g, '[number]'],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  return out;
}

/** A concrete path reduced to a pattern: ids and numbers become placeholders, the query string goes. */
export function routePattern(path: string | null | undefined): string | null {
  if (!path) return null;
  const withoutQuery = path.split('?')[0] ?? '';
  return withoutQuery
    .split('/')
    .map((segment) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)
        ? '[id]'
        : /^\d+$/.test(segment)
          ? '[n]'
          : segment,
    )
    .join('/')
    .slice(0, 300);
}

/** Same problem -> same fingerprint, whatever the ids, amounts or timestamps in the message. */
export function fingerprintError(input: {
  source: ErrorSource;
  route: string | null;
  name: string;
  message: string;
}): string {
  const normalised = redact(input.message)
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return createHash('sha256')
    .update(`${input.source}|${input.route ?? ''}|${input.name}|${normalised}`)
    .digest('hex')
    .slice(0, 32);
}

function describe(err: unknown): { name: string; message: string; stack: string | null } {
  if (err instanceof Error) {
    return {
      name: err.name || 'Error',
      message: err.message || '(no message)',
      stack: err.stack ?? null,
    };
  }
  return {
    name: 'NonError',
    message: typeof err === 'string' ? err : JSON.stringify(err),
    stack: null,
  };
}

const ALERT_INTERVAL_MS = 24 * 3_600_000;

export async function captureServerError(
  err: unknown,
  context: ErrorContext,
  deps: { client?: SupabaseClient | null } = {},
): Promise<void> {
  try {
    const { name, message, stack } = describe(err);
    const route = routePattern(context.route);
    const safeMessage = redact(message).slice(0, 500);
    const safeStack = stack ? redact(stack).slice(0, 4000) : null;
    const fingerprint = fingerprintError({ source: context.source, route, name, message });

    console.error(
      JSON.stringify({
        level: 'error',
        event: 'app_error',
        fingerprint,
        source: context.source,
        route,
        method: context.method ?? null,
        digest: context.digest ?? null,
        name,
        message: safeMessage,
      }),
    );

    const client = deps.client === undefined ? await defaultClient() : deps.client;
    if (!client) return;

    const { data, error } = await client.rpc('record_app_error', {
      p_fingerprint: fingerprint,
      p_source: context.source,
      p_name: name.slice(0, 120),
      p_message: safeMessage,
      p_route: route,
      p_method: context.method ?? null,
      p_digest: context.digest ?? null,
      p_stack: safeStack,
    });
    if (error) {
      console.error('[errorTracking] could not record the error', error.message);
      return;
    }
    const recorded = (Array.isArray(data) ? data[0] : data) as
      { occurrences: number; is_new: boolean; last_alerted_at: string | null } | undefined;
    const due =
      recorded &&
      (recorded.is_new ||
        !recorded.last_alerted_at ||
        Date.now() - Date.parse(recorded.last_alerted_at) > ALERT_INTERVAL_MS);
    if (due) await sendAlert(client, { fingerprint, context, route, name, safeMessage, recorded });
  } catch (captureFailure) {
    console.error('[errorTracking] capture failed', captureFailure);
  }
}

async function defaultClient(): Promise<SupabaseClient | null> {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const { getServiceRoleClient } = await import('@/lib/supabase/server');
  return getServiceRoleClient();
}

async function sendAlert(
  client: SupabaseClient,
  alert: {
    fingerprint: string;
    context: ErrorContext;
    route: string | null;
    name: string;
    safeMessage: string;
    recorded: { occurrences: number; is_new: boolean };
  },
): Promise<void> {
  const to = process.env.ERROR_ALERT_EMAIL;
  if (!to) return;
  const { getEmailProvider, isEmailProviderConfigured } = await import('@/lib/providers/email');
  if (!isEmailProviderConfigured()) return;
  const headline = alert.recorded.is_new ? 'New server error' : 'Server error still occurring';
  await getEmailProvider().send({
    orgId: 'platform',
    toAddress: to,
    templateName: 'platform_error_alert',
    templateVars: {},
    subject: `[Proplyst] ${headline}: ${alert.name} (${alert.context.source})`,
    bodyText: [
      `${headline}.`,
      '',
      `Source: ${alert.context.source}`,
      `Route / job: ${alert.route ?? '-'}`,
      `Error: ${alert.name}: ${alert.safeMessage}`,
      `Occurrences so far: ${alert.recorded.occurrences}`,
      `Fingerprint: ${alert.fingerprint}`,
      '',
      'Details: Platform Admin -> System -> Recent server errors.',
    ].join('\n'),
  });
  await client.rpc('mark_app_error_alerted', { p_fingerprint: alert.fingerprint });
}
