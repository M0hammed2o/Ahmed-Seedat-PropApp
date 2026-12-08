import { NextResponse, type NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError, parseJson, requireUser, serverError } from '@/lib/smartUtility/http';
import { accountAccess, isUuid } from '@/lib/municipal/access';
import { runMunicipalReconciliation } from '@/lib/municipal/reconcile';
import { statementActionSchema, statementFieldsSchema } from '@/lib/municipal/schemas';

type RouteParams = { params: Promise<{ statementId: string }> };

async function visibleStatement(supabase: SupabaseClient, id: string) {
  if (!isUuid(id)) return null;
  const { data } = await supabase
    .from('municipal_statements')
    .select(
      'id, account_id, org_id, property_id, source, document_id, statement_date, period_start, period_end, due_date, opening_balance, closing_balance, amount_due, credit_brought_forward, credit_carried_forward, status, extraction_confidence, extraction, review_issues, review_note, supersedes_id, superseded_by_id, confirmed_by, confirmed_at, created_at',
    )
    .eq('id', id)
    .maybeSingle();
  return data;
}

/** GET — statement, its lines and what the extraction saw (for review). */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { statementId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const st = await visibleStatement(auth.supabase, statementId);
  if (!st) return jsonError(404, 'not_found', 'Statement not found.');
  const access = await accountAccess(auth.supabase, st.account_id, { write: false });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const { data: lines, error } = await auth.supabase
    .from('municipal_statement_lines')
    .select(
      'id, line_no, line_type, service, description, amount, tariff_code, quantity, unit, rate, meter_number, meter_multiplier, reading_previous, reading_current, reading_type, line_date, reference, evidence, confidence',
    )
    .eq('statement_id', statementId)
    .order('line_no');
  if (error)
    return serverError(
      'statement_lines_failed',
      'Could not load the statement lines.',
      'municipal_statement_lines.list',
      error,
    );
  return NextResponse.json({ statement: st, lines, canManage: access.canWrite });
}

/** PATCH — correct a statement that is still awaiting review (fields; `lines` replaces all lines). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { statementId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, statementFieldsSchema);
  if ('response' in parsed) return parsed.response;
  const st = await visibleStatement(auth.supabase, statementId);
  if (!st) return jsonError(404, 'not_found', 'Statement not found.');
  const access = await accountAccess(auth.supabase, st.account_id, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  if (st.status !== 'needs_review')
    return jsonError(
      409,
      'statement_locked',
      'A confirmed statement cannot be changed. Upload the corrected statement as a new version.',
    );
  const d = parsed.data;
  const map: Record<string, string> = {
    statementDate: 'statement_date',
    periodStart: 'period_start',
    periodEnd: 'period_end',
    dueDate: 'due_date',
    openingBalance: 'opening_balance',
    closingBalance: 'closing_balance',
    amountDue: 'amount_due',
    creditBroughtForward: 'credit_brought_forward',
    creditCarriedForward: 'credit_carried_forward',
  };
  const patch: Record<string, unknown> = {};
  for (const [k, col] of Object.entries(map))
    if (k in d) patch[col] = (d as Record<string, unknown>)[k] ?? null;
  if (Object.keys(patch).length) {
    const { error } = await auth.supabase
      .from('municipal_statements')
      .update(patch)
      .eq('id', statementId);
    if (error)
      return serverError(
        'statement_update_failed',
        'Could not update the statement.',
        'municipal_statements.update',
        error,
      );
  }
  if (d.lines) {
    const { error: delErr } = await auth.supabase
      .from('municipal_statement_lines')
      .delete()
      .eq('statement_id', statementId);
    if (delErr)
      return serverError(
        'statement_lines_failed',
        'Could not replace the lines.',
        'municipal_statement_lines.delete',
        delErr,
      );
    if (d.lines.length) {
      const { error: insErr } = await auth.supabase.from('municipal_statement_lines').insert(
        d.lines.map((l, i) => ({
          statement_id: statementId,
          org_id: st.org_id,
          property_id: st.property_id,
          line_no: i + 1,
          line_type: l.lineType,
          service: l.service,
          description: l.description,
          amount: l.amount,
          tariff_code: l.tariffCode ?? null,
          quantity: l.quantity ?? null,
          unit: l.unit ?? null,
          rate: l.rate ?? null,
          meter_number: l.meterNumber ?? null,
          meter_multiplier: l.meterMultiplier ?? null,
          reading_previous: l.readingPrevious ?? null,
          reading_current: l.readingCurrent ?? null,
          reading_type: l.readingType ?? null,
          line_date: l.lineDate ?? null,
          reference: l.reference ?? null,
          confidence: 1,
        })),
      );
      if (insErr)
        return serverError(
          'statement_lines_failed',
          'Could not save the lines.',
          'municipal_statement_lines.insert',
          insErr,
        );
    }
  }
  return NextResponse.json({ ok: true });
}

/** POST {action:'confirm'|'reject', note} — the database checks permission and required fields. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { statementId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, statementActionSchema);
  if ('response' in parsed) return parsed.response;
  const st = await visibleStatement(auth.supabase, statementId);
  if (!st) return jsonError(404, 'not_found', 'Statement not found.');
  const access = await accountAccess(auth.supabase, st.account_id, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const { action, note } = parsed.data;
  const { error } = await auth.supabase.rpc(
    action === 'confirm' ? 'municipal_statement_confirm' : 'municipal_statement_reject',
    {
      p_statement_id: statementId,
      p_note: note ?? null,
    },
  );
  if (error) {
    if (error.code === '42501')
      return jsonError(403, 'forbidden', 'You do not have permission to review this statement.');
    if (error.code === '23514') return jsonError(409, 'not_allowed', error.message);
    return serverError(
      'statement_action_failed',
      'Could not update the statement.',
      `municipal_statement_${action}`,
      error,
    );
  }
  let reconciliation = null;
  if (action === 'confirm') {
    try {
      reconciliation = await runMunicipalReconciliation(getServiceRoleClient(), st.account_id, {
        actorUserId: auth.user.id,
      });
    } catch (err) {
      console.error('[municipal-statements] reconciliation after confirm failed', {
        statementId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return NextResponse.json({ ok: true, reconciliation });
}
