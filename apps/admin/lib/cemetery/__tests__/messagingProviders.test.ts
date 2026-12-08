import { describe, expect, it, vi } from 'vitest';

// The platform e-mail provider is replaced so no e-mail can leave the test.
const emailSends = vi.hoisted(
  () => [] as { toAddress: string; subject: string; bodyText: string }[],
);
vi.mock('@/lib/providers/email', () => ({
  getEmailProvider: () => ({
    providerName: 'fake',
    send: async (input: { toAddress: string; subject: string; bodyText: string }) => {
      emailSends.push(input);
      return { providerMessageId: 'email-1', status: 'queued' };
    },
  }),
}));

import { messagingMode, senderFor, type ChannelSettings } from '@/lib/cemetery/messaging/providers';

// Fictional, test-only values. Never real credentials.
const SMS_SECRET = 'fictional-client-id:fictional-api-secret';
const WA_TOKEN = 'fictional-whatsapp-token';
const TEST_NUMBER = '+27820000001';
const OTHER_NUMBER = '+27820000999';

const settings: ChannelSettings = {
  org_id: '00000000-0000-0000-0000-0000000000aa',
  organisation: 'Fictional Memorial Park',
  sms_provider: 'smsportal',
  sms_sender_id: 'FICTIONAL',
  sms_secret_ref: 'CEMETERY_MSG_SMS',
  whatsapp_provider: 'meta_cloud',
  whatsapp_phone_number_id: '1234567890',
  whatsapp_secret_ref: 'CEMETERY_MSG_WA',
};

function env(extra: Record<string, string> = {}) {
  return {
    CEMETERY_MSG_SMS: SMS_SECRET,
    CEMETERY_MSG_WA: WA_TOKEN,
    CEMETERY_TEST_RECIPIENTS: `${TEST_NUMBER}, tester@example.test`,
    ...extra,
  };
}

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const smsOk = {
  statusCode: 200,
  sendResponse: { eventId: 0, cost: 1, errorReport: { faults: [] } },
  errors: [],
};

describe('cemetery messaging modes', () => {
  it('is off unless the server enables provider-test or live mode', () => {
    expect(messagingMode({})).toBe('off');
    expect(messagingMode({ CEMETERY_MESSAGING_PROVIDER_TEST: 'true' })).toBe('provider_test');
    expect(
      messagingMode({ CEMETERY_MESSAGING_LIVE: 'true', CEMETERY_MESSAGING_PROVIDER_TEST: 'true' }),
    ).toBe('live');
  });

  it('off: a real provider is refused and never contacted; mock still works', async () => {
    const f = fakeFetch(200, smsOk);
    const r = await senderFor('sms', settings, { env: env(), fetch: f.impl }).send({
      to: TEST_NUMBER,
      body: 'hi',
    });
    expect(r.ok).toBe(false);
    expect(f.calls).toHaveLength(0);
    const m = await senderFor('sms', { sms_provider: 'mock' }, { env: env() }).send({
      to: TEST_NUMBER,
      body: 'hi',
    });
    expect(m.ok).toBe(true);
  });
});

describe('SMSPortal in provider-test mode', () => {
  const testEnv = env({ CEMETERY_MESSAGING_PROVIDER_TEST: 'true' });

  it('sends with testMode=true, Basic credentials and digits-only destination', async () => {
    const f = fakeFetch(200, smsOk);
    const sender = senderFor('sms', settings, { env: testEnv, fetch: f.impl });
    const r = await sender.send({ to: TEST_NUMBER, body: 'Fictional test message' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.providerMessageId).toMatch(/^smsportal-test-/);
    expect(sender.name).toBe('smsportal (test mode)');
    expect(f.calls[0]!.url).toBe('https://rest.smsportal.com/v3/BulkMessages');
    const headers = f.calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from(SMS_SECRET).toString('base64')}`);
    const body = JSON.parse(String(f.calls[0]!.init.body));
    expect(body).toEqual({
      messages: [{ destination: '27820000001', content: 'Fictional test message' }],
      sendOptions: { testMode: true, senderId: 'FICTIONAL' },
    });
  });

  it('refuses a recipient that is not an approved test number, without calling the provider', async () => {
    const f = fakeFetch(200, smsOk);
    const r = await senderFor('sms', settings, { env: testEnv, fetch: f.impl }).send({
      to: OTHER_NUMBER,
      body: 'x',
    });
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect(f.calls).toHaveLength(0);
  });

  it('maps provider errors: API errors and faults are final, 401 is final, 429/5xx and network errors retry', async () => {
    const send = async (status: number, body: unknown) =>
      senderFor('sms', settings, { env: testEnv, fetch: fakeFetch(status, body).impl }).send({
        to: TEST_NUMBER,
        body: 'x',
      });
    expect(
      await send(200, {
        ...smsOk,
        errors: [{ errorMessage: 'Invalid destination', errorCode: 1 }],
      }),
    ).toMatchObject({ ok: false, retryable: false });
    expect(
      await send(200, {
        ...smsOk,
        sendResponse: { errorReport: { faults: [{ destination: '27820000001' }] } },
      }),
    ).toMatchObject({ ok: false, retryable: false });
    expect(await send(401, '')).toMatchObject({ ok: false, retryable: false });
    expect(await send(429, '')).toMatchObject({ ok: false, retryable: true });
    expect(await send(503, '')).toMatchObject({ ok: false, retryable: true });
    const down = (async () => {
      throw new Error('network');
    }) as unknown as typeof fetch;
    expect(
      await senderFor('sms', settings, { env: testEnv, fetch: down }).send({
        to: TEST_NUMBER,
        body: 'x',
      }),
    ).toMatchObject({ ok: false, retryable: true });
  });

  it('never puts the credentials in an error', async () => {
    const r = await senderFor('sms', settings, {
      env: testEnv,
      fetch: fakeFetch(400, `bad request ${SMS_SECRET}`).impl,
    }).send({ to: TEST_NUMBER, body: 'x' });
    expect(r.ok).toBe(false);
    // Even when a provider echoes the credentials back, they are redacted before reaching an error.
    expect(JSON.stringify(r)).not.toContain(SMS_SECRET);
    expect(JSON.stringify(r)).not.toContain('fictional-api-secret');
    expect(JSON.stringify(r)).toContain('[redacted]');
  });

  it('refuses when the secret is missing or the reference is not a CEMETERY_MSG_ name', async () => {
    const f = fakeFetch(200, smsOk);
    const missing = await senderFor('sms', settings, {
      env: { CEMETERY_MESSAGING_PROVIDER_TEST: 'true', CEMETERY_TEST_RECIPIENTS: TEST_NUMBER },
      fetch: f.impl,
    }).send({ to: TEST_NUMBER, body: 'x' });
    expect(missing.ok).toBe(false);
    const badRef = await senderFor(
      'sms',
      { ...settings, sms_secret_ref: 'SUPABASE_SERVICE_ROLE_KEY' },
      { env: { ...testEnv, SUPABASE_SERVICE_ROLE_KEY: 'a:b' }, fetch: f.impl },
    ).send({ to: TEST_NUMBER, body: 'x' });
    expect(badRef.ok).toBe(false);
    expect(f.calls).toHaveLength(0);
  });

  it('live mode sends with testMode=false and no allow-list', async () => {
    const f = fakeFetch(200, {
      ...smsOk,
      sendResponse: { eventId: 42, errorReport: { faults: [] } },
    });
    const r = await senderFor('sms', settings, {
      env: env({ CEMETERY_MESSAGING_LIVE: 'true' }),
      fetch: f.impl,
    }).send({ to: OTHER_NUMBER, body: 'x' });
    expect(r).toEqual({ ok: true, providerMessageId: 'smsportal-42' });
    expect(JSON.parse(String(f.calls[0]!.init.body)).sendOptions.testMode).toBe(false);
  });
});

describe('Meta WhatsApp in provider-test mode', () => {
  const testEnv = env({ CEMETERY_MESSAGING_PROVIDER_TEST: 'true' });

  it('posts free text to the organisation phone-number id with the bearer token', async () => {
    const f = fakeFetch(200, { messages: [{ id: 'wamid.fictional' }] });
    const r = await senderFor('whatsapp', settings, { env: testEnv, fetch: f.impl }).send({
      to: TEST_NUMBER,
      body: 'Fictional',
    });
    expect(r).toEqual({ ok: true, providerMessageId: 'wamid.fictional' });
    expect(f.calls[0]!.url).toBe('https://graph.facebook.com/v21.0/1234567890/messages');
    expect((f.calls[0]!.init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${WA_TOKEN}`,
    );
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({
      messaging_product: 'whatsapp',
      to: '27820000001',
      type: 'text',
      text: { body: 'Fictional' },
    });
  });

  it('explains the 24-hour window refusal and does not retry it', async () => {
    const f = fakeFetch(400, { error: { code: 131047, message: 'Re-engagement message' } });
    const r = await senderFor('whatsapp', settings, { env: testEnv, fetch: f.impl }).send({
      to: TEST_NUMBER,
      body: 'x',
    });
    expect(r).toMatchObject({ ok: false, retryable: false });
    if (!r.ok) expect(r.error).toContain('24-hour');
  });

  it('only approved test numbers are contacted', async () => {
    const f = fakeFetch(200, { messages: [{ id: 'x' }] });
    const r = await senderFor('whatsapp', settings, { env: testEnv, fetch: f.impl }).send({
      to: OTHER_NUMBER,
      body: 'x',
    });
    expect(r.ok).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
});

describe('unverified providers and e-mail', () => {
  it('Clickatell and BulkSMS stay refused even in live mode', async () => {
    for (const p of ['clickatell', 'bulksms']) {
      const r = await senderFor(
        'sms',
        { ...settings, sms_provider: p },
        { env: env({ CEMETERY_MESSAGING_LIVE: 'true' }) },
      ).send({ to: TEST_NUMBER, body: 'x' });
      expect(r.ok).toBe(false);
    }
  });

  it('e-mail is mock when off, and allow-listed through the platform provider in provider-test mode', async () => {
    emailSends.length = 0;
    const off = await senderFor('email', settings, { env: env() }).send({
      to: 'tester@example.test',
      body: 'x',
    });
    expect(off.ok).toBe(true);
    expect(emailSends).toHaveLength(0);
    const testEnv = env({ CEMETERY_MESSAGING_PROVIDER_TEST: 'true' });
    const ok = await senderFor('email', settings, { env: testEnv }).send({
      to: 'Tester@Example.test',
      body: 'Body',
    });
    expect(ok.ok).toBe(true);
    expect(emailSends[0]).toMatchObject({
      toAddress: 'Tester@Example.test',
      subject: 'Message from Fictional Memorial Park',
    });
    const refused = await senderFor('email', settings, { env: testEnv }).send({
      to: 'someone@example.test',
      body: 'x',
    });
    expect(refused.ok).toBe(false);
    expect(emailSends).toHaveLength(1);
  });
});
