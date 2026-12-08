import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockWhatsAppProvider, MetaWhatsAppProvider } from '../whatsapp';

// Audit 2026-11-21 (docs/WHATSAPP_AI_AUDIT.md): WA-01 (mock signature check failed OPEN in a
// production build), WA-02 (only the first message/status of a batched Meta delivery was ever
// processed), and inbound media / quick-reply / timestamp parsing. Pure unit tests: no network, no DB.

const meta = new MetaWhatsAppProvider({
  accessToken: 'unit-test-token-never-sent',
  phoneNumberId: '000000000000000',
  webhookSecret: 'unit-test-secret',
  templateLanguage: 'en_US',
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('WA-01: MockWhatsAppProvider signature check', () => {
  it('fails closed in a production build (an unsigned forged payload is never trusted)', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(new MockWhatsAppProvider().verifyWebhookSignature('{}', '')).toBe(false);
    expect(new MockWhatsAppProvider().verifyWebhookSignature('{}', 'sha256=anything')).toBe(false);
  });

  it('still passes outside production so local and test pipelines can run', () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(new MockWhatsAppProvider().verifyWebhookSignature('{}', '')).toBe(true);
  });
});

describe('WA-02: MetaWhatsAppProvider.splitWebhookPayload', () => {
  const batched = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA-1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '111' },
              statuses: [
                { id: 'wamid.A', status: 'sent', timestamp: '1763700000' },
                { id: 'wamid.A', status: 'delivered', timestamp: '1763700005' },
              ],
            },
          },
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: '111' },
              messages: [
                { id: 'wamid.M1', from: '27820000001', type: 'text', text: { body: 'one' } },
                { id: 'wamid.M2', from: '27820000001', type: 'text', text: { body: 'two' } },
              ],
            },
          },
        ],
      },
      {
        id: 'WABA-1',
        changes: [
          {
            field: 'messages',
            value: { statuses: [{ id: 'wamid.B', status: 'read', timestamp: '1763700010' }] },
          },
        ],
      },
    ],
  };

  it('yields one single-event payload per status and per message, across entries and changes', () => {
    const parts = meta.splitWebhookPayload(batched);
    expect(parts).toHaveLength(5);
    expect(parts.map((p) => meta.classifyWebhookEvent(p))).toEqual([
      'status_callback',
      'status_callback',
      'message',
      'message',
      'status_callback',
    ]);
    expect(
      parts.map((p) => {
        const kind = meta.classifyWebhookEvent(p);
        return kind === 'message'
          ? meta.parseInboundEvent(p).providerMessageId
          : `${meta.parseStatusCallback(p).providerMessageId}:${meta.parseStatusCallback(p).status}`;
      }),
    ).toEqual(['wamid.A:sent', 'wamid.A:delivered', 'wamid.M1', 'wamid.M2', 'wamid.B:read']);
  });

  it('keeps the value metadata (phone_number_id) on every split part', () => {
    const parts = meta.splitWebhookPayload(batched) as {
      entry: { changes: { value: { metadata?: { phone_number_id: string } } }[] }[];
    }[];
    expect(parts[0]!.entry[0]!.changes[0]!.value.metadata?.phone_number_id).toBe('111');
    expect(parts[2]!.entry[0]!.changes[0]!.value.metadata?.phone_number_id).toBe('111');
  });

  it('returns an unrecognised payload once, so it is still acknowledged as unknown', () => {
    const templateUpdate = {
      entry: [
        { changes: [{ field: 'message_template_status_update', value: { event: 'APPROVED' } }] },
      ],
    };
    const parts = meta.splitWebhookPayload(templateUpdate);
    expect(parts).toEqual([templateUpdate]);
    expect(meta.classifyWebhookEvent(parts[0])).toBe('unknown');
  });

  it('copes with an empty or malformed body without throwing', () => {
    expect(meta.splitWebhookPayload({})).toHaveLength(1);
    expect(meta.splitWebhookPayload(null)).toEqual([null]);
  });

  it('MockWhatsAppProvider never splits', () => {
    const body = { from: '+27820000001', body: 'hi' };
    expect(new MockWhatsAppProvider().splitWebhookPayload(body)).toEqual([body]);
  });
});

describe('MetaWhatsAppProvider.parseInboundEvent: media, buttons, timestamps', () => {
  const wrap = (message: object) => ({
    entry: [{ changes: [{ value: { messages: [message] } }] }],
  });

  it('a photo is stored with a readable body and its media handle, never as an empty message', () => {
    const event = meta.parseInboundEvent(
      wrap({
        id: 'wamid.P',
        from: '27820000001',
        timestamp: '1763700000',
        type: 'image',
        image: { id: 'MEDIA-1', mime_type: 'image/jpeg', caption: 'Leak under the sink' },
      }),
    );
    expect(event.body).toBe('[image] Leak under the sink');
    expect(event.messageType).toBe('image');
    expect(event.media).toEqual({
      id: 'MEDIA-1',
      mimeType: 'image/jpeg',
      caption: 'Leak under the sink',
      filename: undefined,
    });
    expect(event.providerTimestamp).toBe(new Date(1763700000 * 1000).toISOString());
  });

  it('a document keeps its file name', () => {
    const event = meta.parseInboundEvent(
      wrap({
        id: 'wamid.D',
        from: '27820000001',
        type: 'document',
        document: { id: 'MEDIA-2', filename: 'pop.pdf', mime_type: 'application/pdf' },
      }),
    );
    expect(event.body).toBe('[document: pop.pdf]');
  });

  it('a tapped template quick-reply and an interactive reply become their visible text', () => {
    expect(
      meta.parseInboundEvent(
        wrap({
          id: 'w1',
          from: '1',
          type: 'button',
          button: { text: 'Talk to a person', payload: 'HUMAN' },
        }),
      ).body,
    ).toBe('Talk to a person');
    expect(
      meta.parseInboundEvent(
        wrap({
          id: 'w2',
          from: '1',
          type: 'interactive',
          interactive: { button_reply: { title: 'Yes' } },
        }),
      ).body,
    ).toBe('Yes');
  });

  it('an unmodelled type is labelled rather than dropped', () => {
    expect(
      meta.parseInboundEvent(wrap({ id: 'w3', from: '1', type: 'location', location: {} })).body,
    ).toBe('[location]');
  });

  it('a plain text message is unchanged', () => {
    const event = meta.parseInboundEvent(
      wrap({ id: 'w4', from: '27820000001', text: { body: 'hello' } }),
    );
    expect(event.body).toBe('hello');
    expect(event.from).toBe('+27820000001');
    expect(event.messageType).toBe('text');
  });
});

describe('MetaWhatsAppProvider.parseStatusCallback: provider time and error code', () => {
  it('reports the provider timestamp and the Meta error code of a failed status', () => {
    const cb = meta.parseStatusCallback({
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [
                  {
                    id: 'wamid.F',
                    status: 'failed',
                    timestamp: '1763700100',
                    errors: [{ code: 131047, title: 'Re-engagement message' }],
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(cb.failureCode).toBe('131047');
    expect(cb.failureReason).toBe('Re-engagement message');
    expect(cb.providerTimestamp).toBe(new Date(1763700100 * 1000).toISOString());
  });
});
