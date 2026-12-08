import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError, requireUser, serverError } from '@/lib/smartUtility/http';
import { accountAccess } from '@/lib/municipal/access';
import { ReconcileBusyError, runMunicipalReconciliation } from '@/lib/municipal/reconcile';

type RouteParams = { params: Promise<{ accountId: string }> };

/** POST — re-run the deterministic reconciliation for one account (idempotent). */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  const { accountId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const access = await accountAccess(auth.supabase, accountId, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  try {
    const summary = await runMunicipalReconciliation(getServiceRoleClient(), accountId, {
      actorUserId: auth.user.id,
    });
    return NextResponse.json(summary);
  } catch (error) {
    if (error instanceof ReconcileBusyError)
      return jsonError(
        409,
        'reconcile_running',
        'A reconciliation of this account is already running. Try again in a moment.',
      );
    return serverError(
      'reconcile_failed',
      'The reconciliation could not be completed.',
      'municipal.reconcile',
      error,
    );
  }
}
