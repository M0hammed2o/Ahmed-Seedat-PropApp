import { NextResponse, type NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { dispatchEmail } from '@/lib/emailDispatch';
import { jsonError, parseJson, requireUser, serverError } from '@/lib/smartUtility/http';
import { accountAccess, isUuid } from '@/lib/municipal/access';
import { disputeEditSchema, disputeTransitionSchema } from '@/lib/municipal/schemas';

type RouteParams = { params: Promise<{ disputeId: string }> };

async function visibleDispute(supabase: SupabaseClient, id: string) {
  if (!isUuid(id)) return null;
  const { data } = await supabase.from('municipal_disputes').select('*').eq('id', id).maybeSingle();
  return data;
}

/** GET — the dispute, its lifecycle events and the authorised municipal recipients. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { disputeId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const d = await visibleDispute(auth.supabase, disputeId);
  if (!d) return jsonError(404, 'not_found', 'Dispute not found.');
  const access = await accountAccess(auth.supabase, d.account_id, { write: false });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const [{ data: events }, { data: recipients }] = await Promise.all([
    auth.supabase
      .from('municipal_dispute_events')
      .select('from_status, to_status, details, actor_user_id, created_at')
      .eq('dispute_id', disputeId)
      .order('created_at'),
    auth.supabase
      .from('municipal_submission_recipients')
      .select('id, email, label, recipient_type, authorised_at, active')
      .eq('property_id', d.property_id)
      .eq('active', true)
      .not('authorised_at', 'is', null),
  ]);
  return NextResponse.json({
    dispute: d,
    events: events ?? [],
    recipients: recipients ?? [],
    canManage: access.canWrite,
  });
}

/** PATCH {subject, body} — edit a DRAFT (any edit after approval needs approval again). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { disputeId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, disputeEditSchema);
  if ('response' in parsed) return parsed.response;
  const d = await visibleDispute(auth.supabase, disputeId);
  if (!d) return jsonError(404, 'not_found', 'Dispute not found.');
  const access = await accountAccess(auth.supabase, d.account_id, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  if (d.status !== 'draft')
    return jsonError(409, 'not_draft', 'Only a draft can be edited. Withdraw the approval first.');
  const { error } = await auth.supabase
    .from('municipal_disputes')
    .update({ subject: parsed.data.subject, body: parsed.data.body })
    .eq('id', disputeId);
  if (error)
    return serverError(
      'dispute_update_failed',
      'Could not save the draft.',
      'municipal_disputes.update',
      error,
    );
  return NextResponse.json({ ok: true });
}

/**
 * POST {to, ...} — move the dispute through its lifecycle. The database enforces who may approve,
 * that the approved text is what gets submitted, and that acknowledgements and outcomes carry a
 * municipal reference or document. Submission by e-mail sends the APPROVED text to the property's
 * authorised municipal recipients only; 'manual'/'portal' records a submission made elsewhere.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { disputeId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, disputeTransitionSchema);
  if ('response' in parsed) return parsed.response;
  const d = await visibleDispute(auth.supabase, disputeId);
  if (!d) return jsonError(404, 'not_found', 'Dispute not found.');
  const access = await accountAccess(auth.supabase, d.account_id, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const t = parsed.data;
  const details: Record<string, unknown> = {};
  if (t.channel) details.channel = t.channel;
  if (t.reference) details.reference = t.reference;
  if (t.documentId) details.document_id = t.documentId;
  if (t.note) details.note = t.note;
  if (t.agreedCreditAmount) details.agreed_credit_amount = t.agreedCreditAmount;

  let sendResults: { to: string; sent: boolean; deliveryConfigured: boolean }[] = [];
  if (t.to === 'submitted') {
    if (d.status !== 'approved' || d.approved_body_sha256 !== d.body_sha256)
      return jsonError(
        409,
        'not_approved',
        'The dispute must be approved (in its current wording) before it is submitted.',
      );
    if (t.channel === 'email') {
      const { data: recipients } = await auth.supabase
        .from('municipal_submission_recipients')
        .select('email')
        .eq('property_id', d.property_id)
        .eq('active', true)
        .not('authorised_at', 'is', null);
      const to = (recipients ?? []).map((r) => r.email as string);
      if (to.length === 0)
        return jsonError(
          409,
          'no_recipients',
          'Add and authorise the municipality’s e-mail address (Municipal submissions → Recipients) first, or record a manual submission.',
        );
      const svc = getServiceRoleClient();
      const { data: acc } = await svc
        .from('municipal_accounts')
        .select('account_holder')
        .eq('id', d.account_id)
        .single();
      // One message: first authorised recipient in To, the rest in CC. Idempotent per dispute
      // (dispatchEmail never sends the same template twice for one related entity).
      const r = await dispatchEmail(svc, {
        orgId: d.org_id,
        toAddress: to[0]!,
        cc: to.slice(1),
        templateName: 'municipal_dispute',
        templateVars: {
          subject: d.subject,
          bodyText: d.body,
          preparedFor:
            (acc as { account_holder: string | null } | null)?.account_holder ??
            'the account holder',
        },
        relatedEntityType: 'municipal_dispute',
        relatedEntityId: d.id,
        actorUserId: auth.user.id,
      });
      sendResults = [
        {
          to: to.join(', '),
          sent: r.sent || r.reason === 'already_sent',
          deliveryConfigured: r.deliveryConfigured,
        },
      ];
      if (!sendResults.some((r) => r.sent))
        return jsonError(
          502,
          'send_failed',
          'The e-mail could not be sent. Nothing was recorded as submitted.',
        );
      details.to = to;
      details.delivery = sendResults;
    }
  }
  const { data, error } = await auth.supabase.rpc('municipal_dispute_transition', {
    p_dispute_id: disputeId,
    p_to: t.to,
    p_details: details,
  });
  if (error) {
    if (error.code === '42501') return jsonError(403, 'forbidden', error.message);
    if (error.code === '23514' || error.code === '22023')
      return jsonError(409, 'not_allowed', error.message);
    return serverError(
      'dispute_transition_failed',
      'Could not update the dispute.',
      `municipal_dispute.${t.to}`,
      error,
    );
  }
  return NextResponse.json({ ok: true, dispute: data, delivery: sendResults });
}
