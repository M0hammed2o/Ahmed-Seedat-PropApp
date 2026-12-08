import { beforeEach, describe, expect, it, vi } from 'vitest';

// Outbox processor rules (migration 221), with a fake database and a mocked provider: STOP, the
// 24-hour window, template approval, transient vs permanent failures. The SQL side (claim lease,
// backoff, dead letter) is covered by supabase/tests/whatsapp_outbox_consent_221.test.sql.

const sendTemplate = vi.fn();
const sendFreeform = vi.fn();
let configured = true;
vi.mock('@/lib/providers/whatsapp', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@/lib/providers/whatsapp')),
  getWhatsAppProvider: () => ({
    sendTemplateMessage: sendTemplate,
    sendFreeformMessage: sendFreeform,
  }),
  isWhatsAppProviderConfigured: () => configured,
}));
let approved = true;
vi.mock('@/lib/whatsappTemplates', () => ({ isWhatsAppTemplateApproved: () => approved }));

import { processWhatsAppOutbox, customerServiceWindowOpen } from '../whatsappOutbox';
import { WhatsAppSendError, isPermanentHttpStatus } from '../providers/whatsapp';
import { redactedSendError } from '../whatsappDispatch';

interface Row {
  id: string;
  org_id: string;
  to_number: string;
  template_name: string | null;
  message_kind: 'template' | 'text';
  payload: Record<string, unknown> | null;
  attempt_count: number;
}

function fakeDb(opts: { rows: Row[]; blocked?: string[]; lastInboundAt?: string | null }) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const client = {
    calls,
    rpc: (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'whatsapp_claim_outbox') return Promise.resolve({ data: opts.rows, error: null });
      if (fn === 'whatsapp_record_send_result') {
        const status = args.p_ok ? 'sent' : args.p_permanent ? 'failed' : 'queued';
        return Promise.resolve({ data: { status }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from: (table: string) => {
      if (table === 'whatsapp_channel_blocks') {
        return {
          select: () => ({
            eq: (_c: string, v: string) => ({
              limit: () =>
                Promise.resolve({
                  data: (opts.blocked ?? []).includes(v) ? [{ phone_e164: v }] : [],
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'whatsapp_messages') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: () =>
                    Promise.resolve({
                      data: opts.lastInboundAt ? [{ created_at: opts.lastInboundAt }] : [],
                      error: null,
                    }),
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  return client;
}

const template: Row = {
  id: 'm1',
  org_id: 'o1',
  to_number: '+27820000001',
  template_name: 'rent_overdue_notice',
  message_kind: 'template',
  payload: { variables: { a: '1' } },
  attempt_count: 2,
};
const text: Row = {
  ...template,
  id: 'm2',
  template_name: null,
  message_kind: 'text',
  payload: { body: 'Hi' },
};

beforeEach(() => {
  vi.clearAllMocks();
  configured = true;
  approved = true;
});

describe('processWhatsAppOutbox', () => {
  it('sends a due template and records it as sent', async () => {
    sendTemplate.mockResolvedValue({ providerMessageId: 'wamid.1' });
    const db = fakeDb({ rows: [template] });
    const out = await processWhatsAppOutbox(db as never);
    expect(out).toMatchObject({ claimed: 1, sent: 1, retrying: 0, deadLettered: 0 });
    expect(db.calls.find((c) => c.fn === 'whatsapp_record_send_result')?.args).toMatchObject({
      p_message_id: 'm1',
      p_ok: true,
      p_provider_message_id: 'wamid.1',
    });
  });

  it('cancels a message whose number sent STOP after it was queued', async () => {
    const db = fakeDb({ rows: [template], blocked: ['+27820000001'] });
    const out = await processWhatsAppOutbox(db as never);
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(out.cancelled).toEqual({ opted_out: 1 });
    expect(db.calls.find((c) => c.fn === 'whatsapp_cancel_queued')?.args).toMatchObject({
      p_reason: 'opted_out',
    });
  });

  it('never sends a free-text reply outside the 24-hour window', async () => {
    const db = fakeDb({
      rows: [text],
      lastInboundAt: new Date(Date.now() - 25 * 3_600_000).toISOString(),
    });
    const out = await processWhatsAppOutbox(db as never);
    expect(sendFreeform).not.toHaveBeenCalled();
    expect(out.cancelled).toEqual({ window_closed: 1 });
  });

  it('sends a free-text reply inside the window', async () => {
    sendFreeform.mockResolvedValue({ providerMessageId: 'wamid.2' });
    const db = fakeDb({
      rows: [text],
      lastInboundAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    expect((await processWhatsAppOutbox(db as never)).sent).toBe(1);
  });

  it('cancels a template that is no longer approved when a real provider is configured', async () => {
    approved = false;
    const db = fakeDb({ rows: [template] });
    const out = await processWhatsAppOutbox(db as never);
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(out.cancelled).toEqual({ template_not_approved: 1 });
  });

  it('schedules a retry for a transient failure and dead-letters a permanent one', async () => {
    sendTemplate.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    sendTemplate.mockRejectedValueOnce(new WhatsAppSendError('bad number', true, 400, '131026'));
    const db = fakeDb({ rows: [template, { ...template, id: 'm3' }] });
    const out = await processWhatsAppOutbox(db as never);
    expect(out).toMatchObject({ retrying: 1, deadLettered: 1 });
    const settles = db.calls.filter((c) => c.fn === 'whatsapp_record_send_result');
    expect(settles[0]?.args).toMatchObject({ p_ok: false, p_permanent: false });
    expect(settles[1]?.args).toMatchObject({
      p_ok: false,
      p_permanent: true,
      p_error: 'permanent http_400 code_131026',
    });
  });

  it('treats an unknown inbound history as a closed window (fail closed)', async () => {
    const db = fakeDb({ rows: [], lastInboundAt: null });
    expect(await customerServiceWindowOpen(db as never, '+27820000001')).toBe(false);
  });
});

describe('send error classification', () => {
  it('treats 4xx (except 408/429) as permanent and everything else as transient', () => {
    expect(isPermanentHttpStatus(400)).toBe(true);
    expect(isPermanentHttpStatus(404)).toBe(true);
    expect(isPermanentHttpStatus(429)).toBe(false);
    expect(isPermanentHttpStatus(408)).toBe(false);
    expect(isPermanentHttpStatus(503)).toBe(false);
  });

  it('stores only a redacted class of error', () => {
    expect(redactedSendError(new Error('token abc123 rejected'))).toBe(
      'transient network_or_unknown',
    );
    expect(redactedSendError(new WhatsAppSendError('secret', false, 503, null))).toBe(
      'transient http_503',
    );
  });
});
