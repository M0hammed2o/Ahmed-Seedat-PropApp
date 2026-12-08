import { NextResponse, type NextRequest } from 'next/server';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getServiceRoleClient } from '@/lib/supabase/server';
import {
  ingestStatementFile,
  isTransientIngestFailure,
  MAX_STATEMENT_BYTES,
} from '@/lib/municipal/ingest';
import { checkSender, inboundOutcome, type SenderAuthResults } from '@/lib/municipal/inbound';
import { isOversizedUpload } from '@/lib/uploadLimits';

// Inbound statement e-mail (migrations 223 + 224). Provider-neutral: an inbound-mail service (or a
// mailbox forwarder) POSTs JSON here. NOT CONFIGURED BY DEFAULT: without
// MUNICIPAL_INBOUND_WEBHOOK_SECRET every request is refused.
//
// Authentication, both required:
//   1. header `x-proplyst-signature: sha256=<hex HMAC-SHA256 of the raw body>` using the secret;
//   2. the recipient address carries the per-account token: statements+<token>@<inbound domain>.
// Sender verification (lib/municipal/inbound.ts): the relay's SPF/DKIM/DMARC verdicts and the
// account's verified sender domains decide whether the message reaches review at all.
// Idempotent on the provider message id; a temporary failure answers 503 so the relay retries, and a
// retry re-processes only that message (attachments are idempotent on their content hash).
// Every statement lands as 'needs_review'.
//
// Body: { messageId, from, to: string | string[], subject?,
//         authentication?: { spf?, dkim?, dmarc? },
//         attachments: [{ filename, contentType, contentBase64 }] }

const MAX_ATTACHMENTS = 5;

function verify(raw: string, header: string | null, secret: string) {
  if (!header?.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  const given = Buffer.from(header.slice(7), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function POST(request: NextRequest) {
  const secret = process.env.MUNICIPAL_INBOUND_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: { code: 'not_configured' } }, { status: 503 });
  // TD-116: Next delivers at most 10 MiB of the body through proxy.ts; a larger one would arrive truncated and
  // fail the signature check as if forged. Refuse it plainly instead, before reading it.
  if (isOversizedUpload(request))
    return NextResponse.json({ error: { code: 'too_large' } }, { status: 413 });
  const raw = await request.text();
  if (raw.length > 40 * 1024 * 1024)
    return NextResponse.json({ error: { code: 'too_large' } }, { status: 413 });
  if (!verify(raw, request.headers.get('x-proplyst-signature'), secret))
    return NextResponse.json({ error: { code: 'bad_signature' } }, { status: 401 });
  let body: {
    messageId?: string;
    from?: string;
    to?: string | string[];
    subject?: string;
    authentication?: SenderAuthResults;
    attachments?: { filename?: string; contentType?: string; contentBase64?: string }[];
  };
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: { code: 'invalid_json' } }, { status: 400 });
  }
  const messageId = String(body.messageId ?? '').slice(0, 300);
  if (messageId.length < 3)
    return NextResponse.json({ error: { code: 'message_id_required' } }, { status: 400 });
  const recipients = (Array.isArray(body.to) ? body.to : [body.to ?? '']).map(String);
  const token = recipients
    .map((a) => /\+([a-f0-9]{32})@/i.exec(a)?.[1]?.toLowerCase())
    .find((t): t is string => Boolean(t));
  // Unknown token: same answer as a bad one, and nothing stored.
  if (!token) return NextResponse.json({ error: { code: 'unknown_recipient' } }, { status: 404 });

  const svc = getServiceRoleClient();
  const { data: account } = await svc
    .from('municipal_accounts')
    .select('id, org_id, property_id, account_number, services, active, statement_sender_domains')
    .eq('inbound_token', token)
    .maybeSingle();
  if (!account || !account.active)
    return NextResponse.json({ error: { code: 'unknown_recipient' } }, { status: 404 });

  const { data: seen } = await svc
    .from('municipal_inbound_messages')
    .select('id, account_id, status, statement_ids, attempts')
    .eq('provider_message_id', messageId)
    .maybeSingle();
  // Done (or refused for good): answer the same way every time. Only a temporary failure is retried,
  // and only for the account it was first delivered to.
  if (seen && (seen.status !== 'failed' || seen.account_id !== account.id))
    return NextResponse.json({
      ok: true,
      duplicate: true,
      status: seen.status,
      statementIds: seen.statement_ids,
    });
  const attempts = ((seen?.attempts as number | undefined) ?? 0) + 1;

  const sender = checkSender(
    body.from,
    (account.statement_sender_domains as string[] | null) ?? [],
    body.authentication,
  );
  const files = (body.attachments ?? []).slice(0, MAX_ATTACHMENTS);
  const statementIds: string[] = [...((seen?.statement_ids as string[] | undefined) ?? [])];
  const problems: string[] = [];
  let transientFailures = 0;
  if (!sender.accept) {
    problems.push(sender.reason ?? 'sender refused');
  } else {
    for (const f of files) {
      const b64 = String(f.contentBase64 ?? '');
      if (b64.length > (MAX_STATEMENT_BYTES * 4) / 3 + 8) {
        problems.push(`${f.filename ?? 'attachment'}: too large`);
        continue;
      }
      const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
      const out = await ingestStatementFile(
        svc,
        account,
        {
          bytes,
          mimeType: String(f.contentType ?? ''),
          filename: String(f.filename ?? 'statement'),
        },
        {
          source: 'email',
          sourceRef: messageId,
          actorUserId: null,
          reviewNotes: sender.reviewNotes,
        },
      );
      if (out.ok) {
        if (!statementIds.includes(out.statementId)) statementIds.push(out.statementId);
      } else {
        if (isTransientIngestFailure(out.reason)) transientFailures++;
        problems.push(`${f.filename ?? 'attachment'}: ${out.reason}`);
      }
    }
  }
  const outcome = sender.accept
    ? inboundOutcome({
        attachments: files.length,
        imported: statementIds.length,
        transientFailures,
        attempts,
      })
    : { status: 'rejected' as const, httpStatus: 200, retry: false };
  const row = {
    org_id: account.org_id,
    property_id: account.property_id,
    account_id: account.id,
    provider_message_id: messageId,
    from_address: body.from ? String(body.from).slice(0, 320) : null,
    subject: body.subject ? String(body.subject).slice(0, 300) : null,
    status: outcome.status,
    statement_ids: statementIds,
    detail: problems.length ? problems.join('; ').slice(0, 500) : null,
    attempts,
    last_attempt_at: new Date().toISOString(),
    sender_domain: sender.domain,
    sender_verified: sender.verified,
  };
  const { error: logErr } = seen
    ? await svc.from('municipal_inbound_messages').update(row).eq('id', seen.id)
    : await svc.from('municipal_inbound_messages').insert(row);
  if (logErr) {
    // A concurrent delivery of the same message recorded it first, or the log is unavailable: ask the
    // relay to retry; the retry is answered from the log (statements are idempotent on hash).
    console.error('[municipal/inbound] could not record message', { message: logErr.message });
    return NextResponse.json({ error: { code: 'retry' } }, { status: 503 });
  }
  return NextResponse.json(
    { ok: outcome.status !== 'failed', status: outcome.status, statementIds, retry: outcome.retry },
    { status: outcome.httpStatus },
  );
}
