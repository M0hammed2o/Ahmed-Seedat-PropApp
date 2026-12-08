import 'server-only';
import { randomUUID } from 'node:crypto';
import { getEmailProvider } from '@/lib/providers/email';
import { META_GRAPH_API_VERSION } from '@/lib/providers/whatsapp';

// Message providers for the cemetery outbox (migration 197; provider adapters 2026-11-19).
//
// Three modes, chosen by server environment only (never by the database or a request):
//   * off (default)  -- only the MOCK provider sends (it delivers nothing). Any real provider is refused.
//   * provider_test  -- CEMETERY_MESSAGING_PROVIDER_TEST=true. Real provider APIs are called in their test
//                       environments, and only to approved test recipients (CEMETERY_TEST_RECIPIENTS):
//                         - SMSPortal: sendOptions.testMode=true -- validated by SMSPortal, nothing is delivered and
//                           no credits are used (docs.smsportal.com, BulkMessages v3).
//                         - Meta WhatsApp Cloud API: Meta has no dry-run flag; the test environment is a Meta test
//                           phone number and the allow-list. Messages DO reach the allow-listed handsets.
//                         - Email: the platform provider (Resend when configured, otherwise its mock).
//   * live           -- CEMETERY_MESSAGING_LIVE=true. Requires the owner's explicit approval; not set anywhere.
//
// Credentials are never stored in the database: settings hold only the NAME of a server secret (*_secret_ref,
// "CEMETERY_MSG_..."), read here from process.env. Secrets never appear in errors, logs or results.
// Clickatell and BulkSMS stay refused: their current API contracts have not been verified from official docs.

export type SendResult =
  { ok: true; providerMessageId: string } | { ok: false; error: string; retryable: boolean };

export interface MessageSender {
  readonly name: string;
  send(input: { to: string; body: string; subject?: string }): Promise<SendResult>;
}

export type MessagingMode = 'off' | 'provider_test' | 'live';

export interface ChannelSettings {
  org_id?: string | null;
  organisation?: string | null;
  sms_provider?: string | null;
  sms_sender_id?: string | null;
  sms_secret_ref?: string | null;
  whatsapp_provider?: string | null;
  whatsapp_phone_number_id?: string | null;
  whatsapp_secret_ref?: string | null;
}

export interface ProviderDeps {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
}

/** The columns callers select so senderFor has what it needs. */
export const CHANNEL_SETTINGS_COLUMNS =
  'sms_provider, sms_sender_id, sms_secret_ref, whatsapp_provider, whatsapp_phone_number_id, whatsapp_secret_ref';

const SECRET_REF = /^CEMETERY_MSG_[A-Z0-9_]{1,60}$/;
const SMSPORTAL_URL = 'https://rest.smsportal.com/v3/BulkMessages';
const TIMEOUT_MS = 10_000;

export const mockSender: MessageSender = {
  name: 'mock',
  async send() {
    return { ok: true, providerMessageId: `mock-${randomUUID()}` };
  },
};

function refuse(name: string, error: string): MessageSender {
  return {
    name,
    async send() {
      return { ok: false, retryable: false, error };
    },
  };
}

export function messagingMode(
  env: Record<string, string | undefined> = process.env,
): MessagingMode {
  if (env.CEMETERY_MESSAGING_LIVE === 'true') return 'live';
  if (env.CEMETERY_MESSAGING_PROVIDER_TEST === 'true') return 'provider_test';
  return 'off';
}

export function liveMessagingEnabled(): boolean {
  return messagingMode() === 'live';
}

/** Approved test recipients: E.164 numbers and/or e-mail addresses, comma separated. */
export function testRecipients(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(
    (env.CEMETERY_TEST_RECIPIENTS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

function readSecret(ref: string | null | undefined, env: Record<string, string | undefined>) {
  if (!ref || !SECRET_REF.test(ref)) return null;
  const v = env[ref];
  return v && v.trim() ? v.trim() : null;
}

function short(text: string) {
  return text.replace(/\s+/g, ' ').slice(0, 200);
}

/** Removes a secret (and its Base64 form) from provider text before it can reach an error or the database. */
function redact(text: string, secret: string) {
  let out = text;
  for (const v of [secret, Buffer.from(secret, 'utf8').toString('base64')]) {
    if (v) out = out.split(v).join('[redacted]');
  }
  return out;
}

function httpFailure(provider: string, status: number, detail: string): SendResult {
  if (status === 401 || status === 403)
    return {
      ok: false,
      retryable: false,
      error: `${provider} rejected the credentials (HTTP ${status}).`,
    };
  if (status === 429 || status >= 500)
    return {
      ok: false,
      retryable: true,
      error: `${provider} is unavailable (HTTP ${status}). ${short(detail)}`,
    };
  return {
    ok: false,
    retryable: false,
    error: `${provider} refused the message (HTTP ${status}). ${short(detail)}`,
  };
}

/** SMSPortal BulkMessages v3 (Basic auth with "ClientID:APISecret"). Destination digits without "+". */
export function smsPortalSender(
  credentials: string,
  opts: { testMode: boolean; senderId?: string | null; fetchImpl?: typeof fetch },
): MessageSender {
  const name = opts.testMode ? 'smsportal (test mode)' : 'smsportal';
  return {
    name,
    async send({ to, body }) {
      const sendOptions: Record<string, unknown> = { testMode: opts.testMode };
      if (opts.senderId) sendOptions.senderId = opts.senderId;
      let res: Response;
      try {
        res = await (opts.fetchImpl ?? fetch)(SMSPORTAL_URL, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            messages: [{ destination: to.replace(/^\+/, ''), content: body }],
            sendOptions,
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        return { ok: false, retryable: true, error: 'SMSPortal could not be reached.' };
      }
      const text = redact(await res.text().catch(() => ''), credentials);
      if (!res.ok) return httpFailure('SMSPortal', res.status, text);
      let json: {
        sendResponse?: { eventId?: number; errorReport?: { faults?: unknown[] } };
        errors?: { errorMessage?: string; errorCode?: string | number }[];
      };
      try {
        json = JSON.parse(text);
      } catch {
        return { ok: false, retryable: false, error: 'SMSPortal returned an unexpected response.' };
      }
      if (json.errors?.length) {
        const e: { errorMessage?: string; errorCode?: string | number } = json.errors[0] ?? {};
        return {
          ok: false,
          retryable: false,
          error: `SMSPortal refused the message: ${short(String(e.errorMessage ?? e.errorCode ?? 'error'))}`,
        };
      }
      const faults = json.sendResponse?.errorReport?.faults ?? [];
      if (faults.length) {
        return {
          ok: false,
          retryable: false,
          error: `SMSPortal reported a fault: ${short(JSON.stringify(faults[0]))}`,
        };
      }
      const eventId = json.sendResponse?.eventId;
      return {
        ok: true,
        providerMessageId: opts.testMode
          ? `smsportal-test-${randomUUID()}`
          : `smsportal-${eventId ?? randomUUID()}`,
      };
    },
  };
}

/** Meta WhatsApp Cloud API free-form text for the organisation's own phone number. Free-form text is accepted only
 * inside the 24-hour customer-service window; outside it Meta refuses (an approved template is needed). */
export function metaWhatsAppSender(
  accessToken: string,
  phoneNumberId: string,
  opts: { testMode: boolean; fetchImpl?: typeof fetch },
): MessageSender {
  const name = opts.testMode ? 'meta_cloud (test number)' : 'meta_cloud';
  return {
    name,
    async send({ to, body }) {
      let res: Response;
      try {
        res = await (opts.fetchImpl ?? fetch)(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${phoneNumberId}/messages`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              to: to.replace(/^\+/, ''),
              type: 'text',
              text: { body },
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          },
        );
      } catch {
        return { ok: false, retryable: true, error: 'WhatsApp (Meta) could not be reached.' };
      }
      const text = redact(await res.text().catch(() => ''), accessToken);
      if (!res.ok) {
        let code: number | undefined;
        try {
          code = (JSON.parse(text) as { error?: { code?: number } }).error?.code;
        } catch {
          code = undefined;
        }
        if (code === 131047)
          return {
            ok: false,
            retryable: false,
            error:
              'WhatsApp refused free text outside the 24-hour window; an approved template is needed.',
          };
        return httpFailure('WhatsApp (Meta)', res.status, text);
      }
      try {
        const id = (JSON.parse(text) as { messages?: { id?: string }[] }).messages?.[0]?.id;
        if (id) return { ok: true, providerMessageId: id };
      } catch {
        // fall through
      }
      return { ok: false, retryable: false, error: 'WhatsApp (Meta) returned no message id.' };
    },
  };
}

function emailSender(
  orgId: string | null | undefined,
  organisation: string | null | undefined,
): MessageSender {
  return {
    name: 'email',
    async send({ to, body, subject }) {
      if (!orgId) return { ok: false, retryable: false, error: 'E-mail needs the organisation.' };
      try {
        const r = await getEmailProvider().send({
          orgId,
          toAddress: to,
          templateName: 'cemetery_message',
          templateVars: {},
          subject:
            subject ??
            (organisation ? `Message from ${organisation}` : 'Message from the memorial park'),
          bodyText: body,
        });
        return { ok: true, providerMessageId: r.providerMessageId };
      } catch (e) {
        return {
          ok: false,
          retryable: true,
          error: `E-mail failed: ${short(e instanceof Error ? e.message : 'error')}`,
        };
      }
    },
  };
}

/** Wraps a sender so that, in provider-test mode, only approved test recipients are contacted. */
function allowListed(sender: MessageSender, allowed: Set<string>): MessageSender {
  return {
    name: sender.name,
    async send(input) {
      if (!allowed.has(input.to.trim().toLowerCase()))
        return {
          ok: false,
          retryable: false,
          error: 'Provider test mode: this recipient is not an approved test number or address.',
        };
      return sender.send(input);
    },
  };
}

/** The sender for a channel and the organisation's settings. A bare provider name is accepted for older callers. */
export function senderFor(
  channel: string,
  settings: ChannelSettings | string | null | undefined,
  deps: ProviderDeps = {},
): MessageSender {
  const env = deps.env ?? process.env;
  const s: ChannelSettings =
    typeof settings === 'string' || settings == null
      ? channel === 'whatsapp'
        ? { whatsapp_provider: settings ?? 'mock' }
        : { sms_provider: settings ?? 'mock' }
      : settings;
  const mode = messagingMode(env);
  const provider =
    channel === 'whatsapp'
      ? (s.whatsapp_provider ?? 'mock')
      : channel === 'sms'
        ? (s.sms_provider ?? 'mock')
        : null;

  if (channel === 'email') {
    if (mode === 'off') return mockSender;
    const sender = emailSender(s.org_id, s.organisation);
    return mode === 'provider_test' ? allowListed(sender, testRecipients(env)) : sender;
  }
  if (provider === 'mock' || provider === null) return mockSender;
  if (mode === 'off')
    return refuse(provider, `${provider} sending is switched off (no provider test or live mode).`);

  let sender: MessageSender;
  if (channel === 'sms' && provider === 'smsportal') {
    const credentials = readSecret(s.sms_secret_ref, env);
    if (!credentials || !credentials.includes(':'))
      return refuse(
        provider,
        'SMSPortal credentials are not configured (server secret named in the settings).',
      );
    sender = smsPortalSender(credentials, {
      testMode: mode === 'provider_test',
      senderId: s.sms_sender_id,
      fetchImpl: deps.fetch,
    });
  } else if (channel === 'whatsapp' && provider === 'meta_cloud') {
    const token = readSecret(s.whatsapp_secret_ref, env);
    if (!token || !s.whatsapp_phone_number_id)
      return refuse(
        provider,
        'WhatsApp needs the phone-number id and the access-token secret in the settings.',
      );
    sender = metaWhatsAppSender(token, s.whatsapp_phone_number_id, {
      testMode: mode === 'provider_test',
      fetchImpl: deps.fetch,
    });
  } else {
    return refuse(
      provider,
      `${provider} for ${channel} is not available: its current API has not been verified.`,
    );
  }
  return mode === 'provider_test' ? allowListed(sender, testRecipients(env)) : sender;
}
