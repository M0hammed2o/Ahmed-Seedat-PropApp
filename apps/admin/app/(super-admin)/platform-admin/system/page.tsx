import { notFound } from 'next/navigation';
import { HealthStatusIndicator } from '@/components/ui/HealthStatusIndicator';
import { PageHeader } from '@/components/ui/PageHeader';
import { getAdminSessionWithoutMfaCheck } from '@/lib/auth';
import { ADMIN_DEMO_MODE } from '@/lib/demoMode';
import { DEMO_FEATURE_FLAGS, DEMO_SYSTEM_HEALTH } from '@/lib/demo/adminMockData';
import { describeDocumentIntelligenceStatus } from '@/lib/providers/documentIntelligence';
import { getPayFastConfig } from '@/lib/providers/payfast';
import { getServiceRoleClient } from '@/lib/supabase/server';

interface ErrorGroup {
  fingerprint: string;
  source: string;
  name: string;
  message: string;
  route: string | null;
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
}

/** Phase 0 error tracking (migration 190): the 20 most recently seen error groups. Service role only
 * (the table has no client policies); this page is already behind the platform-admin AAL2 gate. */
async function loadRecentErrors(): Promise<ErrorGroup[] | null> {
  if (ADMIN_DEMO_MODE) return [];
  const { data, error } = await getServiceRoleClient()
    .from('app_error_events')
    .select('fingerprint, source, name, message, route, occurrences, first_seen_at, last_seen_at')
    .order('last_seen_at', { ascending: false })
    .limit(20);
  return error ? null : ((data ?? []) as ErrorGroup[]);
}

export default async function SystemPage() {
  // Identity/AAL2 already enforced by the (super-admin) layout's own gate -- this only reads the
  // session data for display, via the same React `cache()`-deduped resolution the layout used, so
  // this never performs an independent auth decision of its own (see lib/auth.ts's
  // resolveAdminGate() comment for the real bug a page-level requireRole() throw used to cause).
  // notFound() is used, not thrown, purely because the layout guarantees this is non-null by the
  // time this page renders -- this branch is unreachable in practice.
  const session = await getAdminSessionWithoutMfaCheck();
  if (!session) notFound();

  // Final pre-UAT engineering pass (WORKLOG.md this date): real, not hardcoded -- so Mohammed can
  // confirm "DOCUMENT OCR PROVIDER: google-document-ai" is actually active in production without
  // seeing credentials or reading server logs. `providerName` is non-secret identity metadata every
  // DocumentIntelligenceProvider implementation exposes; never a credential value.
  // Never reports the mock as a connected provider, and in production says outright that
  // extraction is refused when Google is missing (describeDocumentIntelligenceStatus()). Shared with
  // the Overview page so the two cannot disagree again.
  const ocrStatus = describeDocumentIntelligenceStatus();

  // PayFast production-connection pass (WORKLOG.md this date): presence-only, matching the OCR
  // row above -- getPayFastConfig() returns null unless all three real credentials are set, never
  // exposes their values. `detail` shows only the non-secret mode ('sandbox'/'live'), specifically
  // so an accidental sandbox-credentials-in-production misconfiguration is visible at a glance.
  const payFastConfig = getPayFastConfig();
  const recentErrors = await loadRecentErrors();

  return (
    <div>
      <PageHeader
        title="System"
        subtitle={`Signed in as ${session.displayName} (${session.role.replace('_', ' ')}).`}
        actions={
          ADMIN_DEMO_MODE ? (
            <span className="rounded-full border border-light-accent px-3 py-1 text-xs font-semibold text-light-accent dark:border-dark-accent dark:text-dark-accent">
              Demo data
            </span>
          ) : undefined
        }
      />

      <div className="mt-6 rounded-lg border border-light-border bg-light-surfaceRaised px-4 dark:border-dark-border dark:bg-dark-surfaceRaised">
        <h2 className="pt-4 text-sm font-medium text-light-textPrimary dark:text-dark-textPrimary">
          Integrations
        </h2>
        <div className="mt-2">
          <HealthStatusIndicator label="Supabase" status="connected" />
          <HealthStatusIndicator
            label="RevenueCat webhook"
            status={ADMIN_DEMO_MODE ? DEMO_SYSTEM_HEALTH.revenueCatWebhook : 'not_connected'}
          />
          <HealthStatusIndicator
            label="Document intelligence provider"
            status={
              ADMIN_DEMO_MODE
                ? DEMO_SYSTEM_HEALTH.ocrProvider
                : ocrStatus.connected
                  ? 'connected'
                  : 'not_connected'
            }
            detail={ADMIN_DEMO_MODE ? undefined : ocrStatus.detail}
          />
          <HealthStatusIndicator
            label="PayFast"
            status={
              ADMIN_DEMO_MODE
                ? DEMO_SYSTEM_HEALTH.payfast
                : payFastConfig
                  ? 'connected'
                  : 'not_connected'
            }
            detail={ADMIN_DEMO_MODE ? undefined : payFastConfig?.mode}
          />
          <HealthStatusIndicator
            label="Push notification service"
            status={ADMIN_DEMO_MODE ? DEMO_SYSTEM_HEALTH.notificationService : 'not_connected'}
          />
        </div>
      </div>

      <div className="mt-6 rounded-lg border border-light-border bg-light-surfaceRaised px-4 pb-4 dark:border-dark-border dark:bg-dark-surfaceRaised">
        <h2 className="pt-4 text-sm font-medium text-light-textPrimary dark:text-dark-textPrimary">
          Recent server errors
        </h2>
        <p className="mt-1 text-xs text-light-textMuted dark:text-dark-textMuted">
          Grouped by cause, redacted (no tokens, e-mail addresses, numbers or record ids). Uptime:
          GET /api/health.
        </p>
        {recentErrors === null ? (
          <p className="py-3 text-sm text-light-textMuted dark:text-dark-textMuted">
            Could not load error groups.
          </p>
        ) : recentErrors.length === 0 ? (
          <p className="py-3 text-sm text-light-textMuted dark:text-dark-textMuted">
            No server errors recorded.
          </p>
        ) : (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-light-textMuted dark:text-dark-textMuted">
                <tr>
                  <th className="py-2 pr-3 font-medium">Last seen (UTC)</th>
                  <th className="py-2 pr-3 font-medium">Where</th>
                  <th className="py-2 pr-3 font-medium">Error</th>
                  <th className="py-2 text-right font-medium">Count</th>
                </tr>
              </thead>
              <tbody className="text-light-textPrimary dark:text-dark-textPrimary">
                {recentErrors.map((e) => (
                  <tr
                    key={e.fingerprint}
                    className="border-t border-light-border align-top dark:border-dark-border"
                  >
                    <td className="py-2 pr-3 whitespace-nowrap">
                      {e.last_seen_at.slice(0, 16).replace('T', ' ')}
                    </td>
                    <td className="py-2 pr-3">
                      {e.source} · {e.route ?? '—'}
                    </td>
                    <td className="py-2 pr-3">
                      <span className="font-medium">{e.name}</span>: {e.message}
                    </td>
                    <td className="py-2 text-right">{e.occurrences}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="mt-6 rounded-lg border border-light-border bg-light-surfaceRaised px-4 dark:border-dark-border dark:bg-dark-surfaceRaised">
        <h2 className="pt-4 text-sm font-medium text-light-textPrimary dark:text-dark-textPrimary">
          Feature flags
        </h2>
        <div className="mt-2 pb-4">
          {ADMIN_DEMO_MODE ? (
            DEMO_FEATURE_FLAGS.map((flag, i) => (
              <div
                key={flag.key}
                className={`flex items-center justify-between py-3 ${i === DEMO_FEATURE_FLAGS.length - 1 ? '' : 'border-b border-light-border dark:border-dark-border'}`}
              >
                <div>
                  <p className="text-sm text-light-textPrimary dark:text-dark-textPrimary">
                    {flag.label}
                  </p>
                  <p className="text-xs text-light-textMuted dark:text-dark-textMuted">
                    {flag.description}
                  </p>
                </div>
                <span
                  className={`rounded-full px-3 py-1 text-xs font-semibold ${
                    flag.enabled
                      ? 'bg-light-statusPaid/10 text-light-statusPaid dark:bg-dark-statusPaid/10 dark:text-dark-statusPaid'
                      : 'bg-light-border/60 text-light-textMuted dark:bg-dark-border/60 dark:text-dark-textMuted'
                  }`}
                >
                  {flag.enabled ? 'Enabled' : 'Disabled'}
                </span>
              </div>
            ))
          ) : (
            // Platform Admin honesty pass (WORKLOG.md this date): this section used to render
            // DEMO_FEATURE_FLAGS unconditionally, including in real production -- fabricated
            // toggle states with no backend behind them at all. There is no feature_flags table;
            // packages/config's FeatureFlags remain static, code-level defaults (DEPLOYMENT.md
            // §7), not a runtime-readable/writable store. Stated plainly rather than hidden, so a
            // real absence reads as "not built yet," not as a blank space that looks broken.
            <p className="py-3 text-sm text-light-textMuted dark:text-dark-textMuted">
              Not configured — no feature-flag backend exists yet. Flags are currently static
              code-level defaults, not runtime-toggleable from here.
            </p>
          )}
        </div>
      </div>

      <p className="mt-8 text-xs text-light-textMuted dark:text-dark-textMuted">
        The admin audit log viewer, configurable plan limits editor, and maintenance banner are
        designed (DATABASE.md, ADMIN_DASHBOARD.md) but not yet backed by a mutating UI — see
        TODO.md.
      </p>
    </div>
  );
}
