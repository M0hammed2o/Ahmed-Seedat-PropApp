import 'server-only';
import crypto from 'crypto';
import type {
  InboundWhatsAppEvent,
  SendWhatsAppFreeformInput,
  SendWhatsAppFreeformResult,
  SendWhatsAppTemplateInput,
  SendWhatsAppTemplateResult,
  WhatsAppMediaDownload,
  WhatsAppProvider,
  WhatsAppStatusCallback,
  WhatsAppWebhookEventKind,
} from '@propvault/types';

/** Largest inbound media item the server will download (images and PDFs from tenants). */
export const MAX_WHATSAPP_MEDIA_BYTES = 5 * 1024 * 1024;

/**
 * A provider send failure that says whether retrying can help (2026-11-22, outbox).
 * permanent = the request itself is wrong (HTTP 4xx other than 408/429: bad number, template not
 * found, outside the 24-hour window, parameter mismatch). Retrying sends the same bad request.
 * Transient = network error, timeout, 408/429, 5xx. The outbox retries those with backoff.
 */
export class WhatsAppSendError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
    readonly httpStatus: number | null = null,
    readonly providerCode: string | null = null,
  ) {
    super(message);
    this.name = 'WhatsAppSendError';
  }
}

export function isPermanentHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

async function metaSendError(response: Response, label: string): Promise<WhatsAppSendError> {
  const text = await response.text().catch(() => '');
  let code: string | null = null;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: number | string } };
    if (parsed.error?.code !== undefined) code = String(parsed.error.code);
  } catch {
    // not JSON
  }
  return new WhatsAppSendError(
    `${label} (${response.status}): ${text || response.statusText}`,
    isPermanentHttpStatus(response.status),
    response.status,
    code,
  );
}

const MOCK_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

// Mock-first WhatsAppProvider (WHATSAPP.md §5) -- no real BSP/Meta account exists
// (external-service blocker). Deterministic, synchronous responses only -- WHATSAPP.md §5
// describes the mock as also "simulating the queued->sent->delivered lifecycle on a timer," which
// is deliberately NOT implemented here: no webhook handler or scheduled job consumes it yet (both
// need a real provider account to be worth building against), so a timer with no consumer would
// be speculative scaffolding. sendTemplateMessage() returning a real, usable providerMessageId is
// what actually unblocks building the dispatcher/resolution logic against this interface; the
// lifecycle-simulation half is deferred until something needs to demo it.
export class MockWhatsAppProvider implements WhatsAppProvider {
  async sendTemplateMessage(input: SendWhatsAppTemplateInput): Promise<SendWhatsAppTemplateResult> {
    console.warn('[MockWhatsAppProvider] would send template', {
      orgId: input.orgId,
      to: input.to,
      templateName: input.templateName,
    });
    return { providerMessageId: `mock-whatsapp-${crypto.randomUUID()}` };
  }

  async sendFreeformMessage(input: SendWhatsAppFreeformInput): Promise<SendWhatsAppFreeformResult> {
    console.warn('[MockWhatsAppProvider] would send freeform message', {
      orgId: input.orgId,
      to: input.to,
    });
    return { providerMessageId: `mock-whatsapp-freeform-${crypto.randomUUID()}` };
  }

  /** Mock media: a fixed 1x1 PNG, so the download-scan-store path can be exercised without Meta.
   * Refused in production builds, where a mock provider means WhatsApp is not configured. */
  async downloadMedia(mediaId: string): Promise<WhatsAppMediaDownload> {
    if (process.env.NODE_ENV === 'production') {
      throw new WhatsAppSendError('media download needs a configured WhatsApp provider', true);
    }
    void mediaId;
    return { bytes: Uint8Array.from(MOCK_PNG_BYTES), mimeType: 'image/png' };
  }

  verifyWebhookSignature(_rawBody: string, _signatureHeader: string): boolean {
    // No real webhook secret exists in mock mode, so outside production this "verifies" and the
    // rest of the pipeline (parseInboundEvent, resolution) can be exercised locally and in tests.
    //
    // In a PRODUCTION build it fails closed (audit 2026-11-21, docs/WHATSAPP_AI_AUDIT.md WA-01).
    // The mock is selected whenever any of the three WHATSAPP_* values is missing, and the webhook
    // route is public, so returning true there let anyone POST an unsigned, forged "inbound
    // message" or "status callback" that the dispatcher then recorded as authentic -- and, once a
    // two-way assistant reads inbound messages, acted on as a verified tenant. Production must
    // only ever trust Meta's real X-Hub-Signature-256.
    return process.env.NODE_ENV !== 'production';
  }

  splitWebhookPayload(rawBody: unknown): unknown[] {
    return [rawBody];
  }

  // No real BSP payload shape exists in mock mode -- a status-callback mock payload always has a
  // `status` field (parseStatusCallback below), a message mock payload never does, so that field's
  // presence is what distinguishes them here, mirroring MockEmailProvider.parseWebhookEvent's own
  // convention of parsing a well-defined mock shape rather than blindly wrapping the input.
  classifyWebhookEvent(rawBody: unknown): WhatsAppWebhookEventKind {
    const payload = rawBody as { status?: string };
    return payload.status ? 'status_callback' : 'message';
  }

  parseInboundEvent(rawBody: unknown): InboundWhatsAppEvent {
    // Mock dialect: { from, body, providerMessageId } plus optional { messageType, media } so media
    // handling can be exercised in tests (2026-11-22).
    const payload = rawBody as {
      from?: string;
      body?: string;
      providerMessageId?: string;
      messageType?: string;
      media?: { id?: string; mimeType?: string; caption?: string };
    };
    return {
      kind: 'message',
      from: payload.from,
      body: payload.body,
      providerMessageId: payload.providerMessageId,
      ...(payload.media
        ? { media: payload.media, messageType: payload.messageType ?? 'image' }
        : payload.messageType
          ? { messageType: payload.messageType }
          : {}),
      rawPayload: rawBody,
    };
  }

  parseStatusCallback(rawBody: unknown): WhatsAppStatusCallback {
    const payload = rawBody as {
      providerMessageId?: string;
      status?: string;
      failureReason?: string;
    };
    return {
      providerMessageId: payload.providerMessageId ?? 'unknown',
      status: (payload.status as WhatsAppStatusCallback['status']) ?? 'sent',
      failureReason: payload.failureReason,
    };
  }
}

export interface MetaWhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  webhookSecret: string;
  templateLanguage: string;
  /** V1 communications productionisation (WORKLOG.md this date): a SEPARATE secret from
   * webhookSecret -- Meta's webhook setup has two distinct values: the app secret used for
   * X-Hub-Signature-256 HMAC over every POST (webhookSecret), and an arbitrary string Mohammed
   * himself chooses and enters into both this env var and the Meta App Dashboard's "Verify Token"
   * field, checked only during the one-time GET handshake when the callback URL is registered.
   * Optional here (unlike the other three) since the GET handshake is a one-time setup step, not
   * every-request traffic -- POST delivery (the real ongoing traffic) works without it. */
  webhookVerifyToken?: string;
}

export function getMetaWhatsAppConfig(): MetaWhatsAppConfig | null {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const webhookSecret = process.env.WHATSAPP_WEBHOOK_SECRET;
  if (!accessToken || !phoneNumberId || !webhookSecret) return null;
  // No documented per-org template-language convention exists (WHATSAPP.md is silent on this) --
  // defaults to en_US, the common case, but this is a real assumption: Meta template approval is
  // language-specific, and a mismatch here would make every send fail with a template-not-found
  // error from Meta, not a silent wrong-language send. Override via WHATSAPP_TEMPLATE_LANGUAGE if
  // the approved templates use a different locale code.
  return {
    accessToken,
    phoneNumberId,
    webhookSecret,
    templateLanguage: process.env.WHATSAPP_TEMPLATE_LANGUAGE ?? 'en_US',
    webhookVerifyToken: process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
  };
}

export const META_GRAPH_API_VERSION = 'v21.0';

// Real Meta WhatsApp Cloud API integration (Stage 5, commercial-launch execution plan, WORKLOG.md
// this date), direct (no BSP middleman), per Mohammed's vendor decision this date.
//
// No real Meta Business/WhatsApp Business Platform account exists in this environment
// (external-service blocker, same class of gap as PayFast/Resend -- TECHNICAL_DEBT_REGISTER.md
// TD-36/37/38) -- sendTemplateMessage has never completed a live round trip. The signature-check
// primitive (verifyWebhookSignature) is ordinary HMAC-SHA256 with no external round trip needed,
// so it's exercised by real unit tests below despite that; sendTemplateMessage necessarily cannot
// be, the same limitation as every other real provider added this session.
//
// V1 communications productionisation (WORKLOG.md this date): closes TD-38's inbound half --
// POST /api/v1/webhooks/whatsapp (whatsappDispatch.ts's processWhatsAppWebhookEvent) now calls
// classifyWebhookEvent/parseStatusCallback/parseInboundEvent/verifyWebhookSignature for real,
// covering signature verification and delivery-status tracking end to end. WHATSAPP.md §1.2's
// resolution branching (0/1/2+ matches) is wired too, via resolve_whatsapp_sender(). Correction
// (audit 2026-11-21): verified_phone_numbers DOES have a populate path -- migration 106's
// confirm_phone_verification() OTP flow -- so a verified tenant's inbound message resolves today.
// The conversational round trip (auto-replying, disambiguation) is still not built here; see
// docs/WHATSAPP_AI_AUDIT.md for the planned two-way assistant.
export class MetaWhatsAppProvider implements WhatsAppProvider {
  constructor(private readonly config: MetaWhatsAppConfig) {}

  async sendTemplateMessage(input: SendWhatsAppTemplateInput): Promise<SendWhatsAppTemplateResult> {
    const url = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${this.config.phoneNumberId}/messages`;

    // Meta template parameters are POSITIONAL ({{1}}, {{2}}, ...), not named -- relies on the
    // caller (whatsappDispatch.ts) having built `variables` with keys in the same order the
    // approved template's placeholders expect. JS preserves string-key insertion order, so this
    // holds as long as the caller does; there is no way for this provider to verify that from a
    // plain Record<string, string>, a real gap disclosed here rather than silently assumed safe.
    const parameters = Object.values(input.variables).map((value) => ({
      type: 'text',
      text: value,
    }));

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: input.to.replace(/^\+/, ''), // Meta expects digits only, no leading '+'
        type: 'template',
        template: {
          name: input.templateName,
          language: { code: this.config.templateLanguage },
          components: parameters.length > 0 ? [{ type: 'body', parameters }] : undefined,
        },
      }),
    });

    if (!response.ok) {
      throw await metaSendError(response, 'Meta WhatsApp send failed');
    }

    const json = (await response.json()) as { messages?: { id: string }[] };
    const messageId = json.messages?.[0]?.id;
    if (!messageId) {
      throw new Error(
        'Meta WhatsApp send returned 2xx but no message id -- unexpected response shape',
      );
    }

    return { providerMessageId: messageId };
  }

  // Phase H, WhatsApp V1 completion pass: freeform (non-template) send -- Meta's `type: 'text'`
  // message, only deliverable within the 24-hour customer-service window after the recipient's
  // last inbound message (Meta's own documented HSM/session-message rule, WHATSAPP.md §3). Same
  // endpoint/auth as sendTemplateMessage above, deliberately not deduplicated into a shared
  // private helper -- the two request bodies differ enough (template vs. text, positional
  // parameters vs. a plain body string) that sharing would add an if-branch for marginal benefit.
  // No caller in this codebase invokes this yet -- see this method's own interface-level doc
  // comment (packages/types/src/whatsapp.ts) for why.
  async sendFreeformMessage(input: SendWhatsAppFreeformInput): Promise<SendWhatsAppFreeformResult> {
    const url = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${this.config.phoneNumberId}/messages`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: input.to.replace(/^\+/, ''),
        type: 'text',
        text: { body: input.body },
      }),
    });

    if (!response.ok) {
      throw await metaSendError(response, 'Meta WhatsApp freeform send failed');
    }

    const json = (await response.json()) as { messages?: { id: string }[] };
    const messageId = json.messages?.[0]?.id;
    if (!messageId) {
      throw new Error(
        'Meta WhatsApp freeform send returned 2xx but no message id -- unexpected response shape',
      );
    }

    return { providerMessageId: messageId };
  }

  /** Meta media download: GET /{media-id} returns a short-lived URL, which is fetched with the same
   * bearer token. Size is checked before and after the download. */
  async downloadMedia(mediaId: string): Promise<WhatsAppMediaDownload> {
    if (!/^[0-9A-Za-z_-]{1,128}$/.test(mediaId)) {
      throw new WhatsAppSendError('invalid media id', true);
    }
    const auth = { Authorization: `Bearer ${this.config.accessToken}` };
    const meta = await fetch(`https://graph.facebook.com/${META_GRAPH_API_VERSION}/${mediaId}`, {
      headers: auth,
    });
    if (!meta.ok) throw await metaSendError(meta, 'Meta media lookup failed');
    const info = (await meta.json()) as { url?: string; mime_type?: string; file_size?: number };
    if (!info.url || !info.mime_type) {
      throw new WhatsAppSendError('Meta media lookup returned no url', false);
    }
    if (typeof info.file_size === 'number' && info.file_size > MAX_WHATSAPP_MEDIA_BYTES) {
      throw new WhatsAppSendError('media too large', true);
    }
    const url = new URL(info.url);
    // The bearer token is sent with this request, so only Meta's own media hosts are accepted.
    if (
      url.protocol !== 'https:' ||
      !/(^|\.)(fbsbx\.com|facebook\.com|whatsapp\.net)$/.test(url.hostname)
    ) {
      throw new WhatsAppSendError('media url is not a Meta media host', true);
    }
    const file = await fetch(url, { headers: auth });
    if (!file.ok) throw await metaSendError(file, 'Meta media download failed');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > MAX_WHATSAPP_MEDIA_BYTES) {
      throw new WhatsAppSendError('media too large', true);
    }
    return { bytes, mimeType: info.mime_type };
  }

  // WHATSAPP.md §4: X-Hub-Signature-256, HMAC-SHA256 over the raw payload, keyed by the app
  // secret (WHATSAPP_WEBHOOK_SECRET). Synchronous -- unlike PayFast's ITN, Meta's signature is a
  // pure local HMAC comparison with no server-to-server confirmation step, matching this
  // interface method's own non-async signature.
  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean {
    if (!signatureHeader) return false;
    const expected = `sha256=${crypto.createHmac('sha256', this.config.webhookSecret).update(rawBody).digest('hex')}`;
    const expectedBuffer = Buffer.from(expected);
    const receivedBuffer = Buffer.from(signatureHeader);
    if (expectedBuffer.length !== receivedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
  }

  // Real Meta shape: entry[].changes[].value.{messages,statuses} -- whichever key is present (and
  // non-empty) tells the route which of the two parse methods below to call, without the route
  // itself needing to know this BSP-specific structure.
  classifyWebhookEvent(rawBody: unknown): WhatsAppWebhookEventKind {
    const value = extractChangeValue(rawBody);
    if (value?.messages && value.messages.length > 0) return 'message';
    if (value?.statuses && value.statuses.length > 0) return 'status_callback';
    return 'unknown';
  }

  // Meta's webhook payload nests both inbound messages and status callbacks under the identical
  // entry[].changes[].value shape, distinguished by which key is present -- this method only
  // handles the `messages` case; parseStatusCallback below handles `statuses`. Called by
  // processWhatsAppWebhookEvent once per item that splitWebhookPayload() produces. Verified against
  // Meta's documented schema and Meta-shaped test payloads only -- never against a live delivery.
  parseInboundEvent(rawBody: unknown): InboundWhatsAppEvent {
    const value = extractChangeValue(rawBody);
    const message = value?.messages?.[0];
    if (!message) {
      throw new Error(
        'Meta WhatsApp webhook payload has no entry[].changes[].value.messages[0] -- not an inbound message event',
      );
    }
    const type = message.type ?? (message.text ? 'text' : undefined);
    const mediaPart =
      type && MEDIA_TYPES.has(type)
        ? ((message as unknown as Record<string, unknown>)[type] as MetaMediaPart | undefined)
        : undefined;
    return {
      kind: 'message',
      from: message.from ? `+${message.from}` : undefined,
      body: inboundBodyText(message, type, mediaPart),
      providerMessageId: message.id,
      messageType: type,
      media: mediaPart
        ? {
            id: mediaPart.id,
            mimeType: mediaPart.mime_type,
            caption: mediaPart.caption,
            filename: mediaPart.filename,
          }
        : undefined,
      providerTimestamp: unixToIso(message.timestamp),
      rawPayload: rawBody,
    };
  }

  parseStatusCallback(rawBody: unknown): WhatsAppStatusCallback {
    const value = extractChangeValue(rawBody);
    const status = value?.statuses?.[0];
    if (!status) {
      throw new Error(
        'Meta WhatsApp webhook payload has no entry[].changes[].value.statuses[0] -- not a status callback event',
      );
    }
    const error = status.errors?.[0];
    return {
      providerMessageId: status.id,
      status: status.status as WhatsAppStatusCallback['status'],
      failureReason: error?.title ?? error?.message,
      failureCode: error?.code != null ? String(error.code) : undefined,
      providerTimestamp: unixToIso(status.timestamp),
    };
  }

  // Meta batches: one POST can carry several entries, each with several changes, each with several
  // messages and/or statuses (a sent+delivered pair, or a burst of inbound messages, routinely
  // arrive in one delivery). Before 2026-11-21 only entry[0].changes[0]'s FIRST item was ever
  // processed and the rest were acknowledged with 200 and lost (docs/WHATSAPP_AI_AUDIT.md WA-02).
  // Each split payload keeps Meta's own envelope (entry/changes/value plus the value's metadata and
  // contacts) around exactly ONE message or status, so classifyWebhookEvent and the parse methods
  // above stay single-event and unchanged.
  splitWebhookPayload(rawBody: unknown): unknown[] {
    const payload = rawBody as {
      object?: string;
      entry?: { id?: string; changes?: { field?: string; value?: MetaWebhookChangeValue }[] }[];
    } | null;
    const out: unknown[] = [];
    for (const entry of payload?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        const value = change?.value;
        if (!value) continue;
        const { messages, statuses, ...rest } = value;
        const wrap = (inner: Partial<MetaWebhookChangeValue>) => ({
          object: payload?.object,
          entry: [
            { id: entry.id, changes: [{ field: change.field, value: { ...rest, ...inner } }] },
          ],
        });
        for (const m of messages ?? []) out.push(wrap({ messages: [m] }));
        for (const st of statuses ?? []) out.push(wrap({ statuses: [st] }));
      }
    }
    // Nothing recognisable (e.g. a template-status or account_update field): hand back the
    // original once so the caller still classifies it as 'unknown' and acknowledges it.
    return out.length > 0 ? out : [rawBody];
  }
}

const MEDIA_TYPES = new Set(['image', 'document', 'audio', 'video', 'sticker']);

interface MetaMediaPart {
  id?: string;
  mime_type?: string;
  caption?: string;
  filename?: string;
}

interface MetaInboundMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string; payload?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
}

/** Human-readable body for any inbound message type, so a photo of a leak or a tapped quick-reply
 * button is never stored as an empty message. The full original payload is kept in
 * whatsapp_webhook_events.payload regardless. Downloading the media itself needs Meta's
 * authenticated media endpoint and malware scanning, and is not done here. */
function inboundBodyText(
  message: MetaInboundMessage,
  type: string | undefined,
  media: MetaMediaPart | undefined,
): string | undefined {
  if (message.text?.body) return message.text.body;
  if (type === 'button') return message.button?.text ?? message.button?.payload;
  if (type === 'interactive') {
    return message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title;
  }
  if (media) {
    const label = media.filename ? `[${type}: ${media.filename}]` : `[${type}]`;
    return media.caption ? `${label} ${media.caption}` : label;
  }
  if (type) return `[${type}]`;
  return undefined;
}

/** Meta timestamps are unix seconds, sent as strings. */
function unixToIso(ts: string | number | undefined): string | undefined {
  if (ts == null) return undefined;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n * 1000).toISOString();
}

interface MetaWebhookChangeValue {
  messages?: MetaInboundMessage[];
  statuses?: {
    id: string;
    status: string;
    timestamp?: string;
    errors?: { code?: number | string; title?: string; message?: string }[];
  }[];
  [key: string]: unknown;
}

function extractChangeValue(rawBody: unknown): MetaWebhookChangeValue | undefined {
  const payload = rawBody as { entry?: { changes?: { value?: MetaWebhookChangeValue }[] }[] };
  return payload.entry?.[0]?.changes?.[0]?.value;
}

export function getWhatsAppProvider(): WhatsAppProvider {
  const metaConfig = getMetaWhatsAppConfig();
  if (metaConfig) {
    return new MetaWhatsAppProvider(metaConfig);
  }
  return new MockWhatsAppProvider();
}

// Overnight platform pass (WORKLOG.md this date): mirrors isEmailProviderConfigured() (email.ts)
// for the same reason -- dispatchWhatsApp() needs a way to tell a caller/UI "this was mocked, no
// real message left the server" that can't drift out of sync with getWhatsAppProvider()'s own
// fallback logic.
export function isWhatsAppProviderConfigured(): boolean {
  return getMetaWhatsAppConfig() !== null;
}
