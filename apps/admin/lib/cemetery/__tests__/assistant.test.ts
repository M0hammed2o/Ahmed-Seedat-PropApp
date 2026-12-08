import { describe, expect, it, vi } from 'vitest';
import {
  CATALOGUES,
  LANGUAGES,
  assistantReply,
  detectLanguage,
  routeIntent,
  type AssistantTools,
} from '@/lib/cemetery/messaging/assistant';

// The assistant must answer only from its tools and hand over when it cannot.

function tools(over: Partial<AssistantTools> = {}): AssistantTools {
  return {
    listPackages: vi.fn(async () => [{ code: 'STD', name: 'Standard burial', total: 3025 }]),
    availableSlots: vi.fn(async () => [
      { time: '09:00', remaining: 1 },
      { time: '11:00', remaining: 2 },
    ]),
    holderBalance: vi.fn(async () => ({ outstanding: 450, openInvoices: 1 })),
    holderGraves: vi.fn(async () => ['A-001']),
    quote: vi.fn(async (code: string) =>
      code === 'STD'
        ? {
            code: 'STD',
            name: 'Standard burial',
            total: 3025,
            lines: [
              { description: 'Grave opening', amount: 2645 },
              { description: 'Preparation', amount: 380 },
            ],
          }
        : null,
    ),
    maintenance: vi.fn(async () => ({
      standard: [{ cemetery: 'Example Park', monthly: 150 }],
      verified: false,
      charges: null,
    })),
    confirmCode: vi.fn(async (code: string) =>
      code === '123456'
        ? { verified: true, reason: 'verified' }
        : { verified: false, reason: 'wrong_code' },
    ),
    verify: vi.fn(async (ref: string) =>
      ref.toUpperCase() === 'A-001'
        ? { verified: true, reason: 'verified' }
        : { verified: false, reason: 'not_a_grave_you_hold' },
    ),
    requestBooking: vi.fn(async () => ({ reference: 'BK-000007', status: 'requested' })),
    submitEnquiry: vi.fn(async () => ({ reference: 'ENQ-000004' })),
    faqAnswer: vi.fn(async (topic: string) =>
      topic === 'opening_hours' ? 'Open daily 08:00-16:00.' : null,
    ),
    availability: vi.fn(async () => [{ cemetery: 'Example Park', section: 'A', available: 12 }]),
    handover: vi.fn(async () => undefined),
    ...over,
  };
}

describe('detectLanguage', () => {
  it('recognises common isiZulu words', () => {
    expect(detectLanguage('Sawubona, ngicela usizo')).toBe('zu');
    expect(detectLanguage('Hello, I need help')).toBe('en');
    expect(detectLanguage('PRICES', 'zu')).toBe('zu');
  });
});

describe('assistantReply', () => {
  it('shows the menu for anything it does not understand', async () => {
    const r = await assistantReply({ text: 'hello', language: 'en', tools: tools() });
    expect(r.text).toMatch(/PRICES/);
    expect(r.handedOver).toBe(false);
  });

  it('quotes packages only from the price-book tool', async () => {
    const t = tools();
    const r = await assistantReply({ text: 'prices', language: 'en', tools: t });
    expect(t.listPackages).toHaveBeenCalled();
    expect(r.text).toBe('Current packages: STD: Standard burial R3,025.00.');
  });

  it('says nothing is published when there is no active price book (never invents a price)', async () => {
    const r = await assistantReply({
      text: 'PRICES',
      language: 'en',
      tools: tools({ listPackages: async () => [] }),
    });
    expect(r.text).toMatch(/No current price list/);
    expect(r.text).not.toMatch(/R\d/);
  });

  it('lists free times from the availability tool, and none when there are none', async () => {
    expect(
      (await assistantReply({ text: 'DATES 2026-12-04', language: 'en', tools: tools() })).text,
    ).toBe('Free burial times on 2026-12-04: 09:00, 11:00.');
    expect(
      (
        await assistantReply({
          text: 'DATES 2026-12-04',
          language: 'en',
          tools: tools({ availableSlots: async () => [] }),
        })
      ).text,
    ).toMatch(/no free burial times/);
  });

  it('shares balances and graves only with a verified holder', async () => {
    expect(
      (await assistantReply({ text: 'balance', language: 'en', tools: tools() })).text,
    ).toMatch(/R450.00/);
    const anon = tools({ holderBalance: async () => null, holderGraves: async () => null });
    expect((await assistantReply({ text: 'balance', language: 'en', tools: anon })).text).toMatch(
      /send VERIFY followed by a grave reference/i,
    );
    expect((await assistantReply({ text: 'graves', language: 'en', tools: anon })).text).toMatch(
      /send VERIFY followed by a grave reference/i,
    );
  });

  it('turns a well-formed BOOK message into a booking request and reports its real status', async () => {
    const t = tools();
    const r = await assistantReply({
      text: 'BOOK 2026-12-04 9:00 John Dube',
      language: 'en',
      tools: t,
    });
    expect(t.requestBooking).toHaveBeenCalledWith({
      date: '2026-12-04',
      time: '09:00',
      deceasedName: 'John Dube',
    });
    expect(r.text).toBe('Request received (BK-000007). Staff will confirm it.');
    const refused = await assistantReply({
      text: 'BOOK 2026-12-04 09:00 John Dube',
      language: 'en',
      tools: tools({ requestBooking: async () => ({ error: 'that time is fully booked' }) }),
    });
    expect(refused.text).toBe('We could not accept the request: that time is fully booked');
  });

  it('a burial booked by message is only ever reported as a request, whatever status comes back', async () => {
    const r = await assistantReply({
      text: 'BOOK 2026-12-04 09:00 John Dube',
      language: 'en',
      tools: tools({
        requestBooking: async () => ({ reference: 'BK-000008', status: 'confirmed' }),
      }),
    });
    expect(r.text).toBe('Request received (BK-000008). Staff will confirm it.');
    expect(r.text).not.toMatch(/Confirmed/);
  });

  it('quotes a package line by line from the price tool, and refuses unknown codes', async () => {
    const t = tools();
    const r = await assistantReply({ text: 'quote std', language: 'en', tools: t });
    expect(t.quote).toHaveBeenCalledWith('STD');
    expect(r.text).toContain('Grave opening R2,645.00; Preparation R380.00. Total R3,025.00.');
    expect(r.text).toContain('formal quotation');
    expect((await assistantReply({ text: 'QUOTE GOLD', language: 'en', tools: t })).text).toMatch(
      /no package GOLD/,
    );
    expect((await assistantReply({ text: 'QUOTE', language: 'en', tools: t })).text).toMatch(
      /QUOTE STD/,
    );
  });

  it('explains maintenance from the published amount, and own charges only when verified', async () => {
    const unverified = await assistantReply({
      text: 'maintenance',
      language: 'en',
      tools: tools(),
    });
    expect(unverified.text).toContain('R150.00 a month (Example Park)');
    expect(unverified.text).toContain('Send VERIFY');
    const verified = await assistantReply({
      text: 'MAINTENANCE',
      language: 'en',
      tools: tools({
        maintenance: async () => ({
          standard: [],
          verified: true,
          charges: [
            { plot: 'A-001', status: 'active', amount: 150, frequency: 'monthly', youPay: true },
          ],
        }),
      }),
    });
    expect(verified.text).toContain('has not been published yet');
    expect(verified.text).toContain('Your charges: A-001 R150.00 monthly.');
  });

  it('verifies with a grave reference and explains failures without revealing records', async () => {
    const t = tools();
    expect((await assistantReply({ text: 'VERIFY a-001', language: 'en', tools: t })).text).toMatch(
      /verified for the next 30 minutes/,
    );
    expect(t.verify).toHaveBeenCalledWith('a-001');
    expect((await assistantReply({ text: 'VERIFY B-9', language: 'en', tools: t })).text).toMatch(
      /could not verify you/,
    );
    expect(
      (
        await assistantReply({
          text: 'verify A-001',
          language: 'en',
          tools: tools({ verify: async () => ({ verified: false, reason: 'locked' }) }),
        })
      ).text,
    ).toMatch(/Too many attempts/);
  });

  it('gives one identical reply for an unknown number and a wrong grave (no number enumeration)', async () => {
    const unknown = await assistantReply({
      text: 'VERIFY A-001',
      language: 'en',
      tools: tools({ verify: async () => ({ verified: false, reason: 'no_customer_record' }) }),
    });
    const wrong = await assistantReply({
      text: 'VERIFY A-002',
      language: 'en',
      tools: tools({ verify: async () => ({ verified: false, reason: 'not_a_grave_you_hold' }) }),
    });
    expect(unknown.text).toBe(wrong.text);
  });

  it('asks for the SMS code after the grave check, and verifies only with the right code', async () => {
    const t = tools({ verify: async () => ({ verified: false, reason: 'code_sent' }) });
    expect((await assistantReply({ text: 'VERIFY A-001', language: 'en', tools: t })).text).toMatch(
      /sent a 6-digit code by SMS/,
    );
    expect((await assistantReply({ text: '654321', language: 'en', tools: t })).text).toMatch(
      /not correct/,
    );
    expect((await assistantReply({ text: ' 123456 ', language: 'en', tools: t })).text).toMatch(
      /verified for the next 30 minutes/,
    );
    const failed = await assistantReply({
      text: 'VERIFY A-001',
      language: 'en',
      tools: tools({ verify: async () => ({ verified: false, reason: 'code_not_sent' }) }),
    });
    expect(failed.handedOver).toBe(true);
  });

  it('turns ENQUIRY text into a staff enquiry with its reference', async () => {
    const t = tools();
    const r = await assistantReply({
      text: 'ENQUIRY I would like two graves together',
      language: 'en',
      tools: t,
    });
    expect(t.submitEnquiry).toHaveBeenCalledWith('I would like two graves together');
    expect(r.text).toContain('ENQ-000004');
    expect((await assistantReply({ text: 'enquiry', language: 'en', tools: t })).text).toMatch(
      /Send ENQUIRY followed by your question/,
    );
  });

  it('uses an intent chosen elsewhere (e.g. by a model) but still answers from the tools', async () => {
    const t = tools();
    const r = await assistantReply({
      text: 'how much is a normal funeral?',
      language: 'en',
      tools: t,
      intent: { kind: 'prices' },
    });
    expect(t.listPackages).toHaveBeenCalled();
    expect(r.text).toBe('Current packages: STD: Standard burial R3,025.00.');
    expect(r.intent).toBe('prices');
  });

  it('has a complete catalogue for every supported language', () => {
    const keys = Object.keys(CATALOGUES.en).sort();
    for (const lang of LANGUAGES) expect(Object.keys(CATALOGUES[lang]).sort()).toEqual(keys);
  });

  it('answers an approved topic verbatim, and hands over when there is no approved answer', async () => {
    const t = tools();
    const r = await assistantReply({
      text: 'when are you open',
      language: 'en',
      tools: t,
      intent: { kind: 'faq', topic: 'opening_hours' },
    });
    expect(r.text).toBe('Open daily 08:00-16:00.');
    expect(r.handedOver).toBe(false);
    const none = await assistantReply({
      text: 'do you sell policies',
      language: 'en',
      tools: t,
      intent: { kind: 'faq', topic: 'funeral_policies' },
    });
    expect(none.handedOver).toBe(true);
    expect(t.handover).toHaveBeenCalledWith('other');
  });

  it('gives plot availability as counts, never promising a specific plot', async () => {
    const r = await assistantReply({
      text: 'any graves available?',
      language: 'en',
      tools: tools(),
    });
    expect(r.intent).toBe('plots');
    expect(r.text).toContain('Example Park section A: 12');
    expect(r.text).toContain('only yours once staff confirm');
  });

  it('hands bereavement, refunds, transfers and legal matters to a person with the right words', async () => {
    const t = tools();
    const grief = await assistantReply({
      text: 'My mother passed away this morning',
      language: 'en',
      tools: t,
    });
    expect(grief).toMatchObject({ handedOver: true, intent: 'handover' });
    expect(grief.text).toMatch(/sorry for your loss/);
    expect(t.handover).toHaveBeenCalledWith('bereavement');
    for (const [text, reason] of [
      ['I want a refund', 'refund'],
      ['Transfer the grave into my name', 'transfer'],
      ['I will take you to court', 'legal'],
    ] as const) {
      const r = await assistantReply({ text, language: 'en', tools: t });
      expect(r.handedOver).toBe(true);
      expect(t.handover).toHaveBeenCalledWith(reason);
    }
  });

  it('hands over to staff on request', async () => {
    const t = tools();
    const r = await assistantReply({ text: 'staff please', language: 'en', tools: t });
    expect(t.handover).toHaveBeenCalled();
    expect(r.handedOver).toBe(true);
  });

  it('answers in isiZulu when the customer writes in isiZulu', async () => {
    const r = await assistantReply({ text: 'Sawubona', language: 'en', tools: tools() });
    expect(r.language).toBe('zu');
    expect(r.text).toMatch(/^Sawubona/);
  });
});

describe('routeIntent', () => {
  it('maps menu numbers and keywords to intents', () => {
    expect(routeIntent('6 std')).toEqual({ kind: 'quote', code: 'STD' });
    expect(routeIntent('7')).toEqual({ kind: 'maintenance' });
    expect(routeIntent('VERIFY K-001')).toEqual({ kind: 'verify', reference: 'K-001' });
    expect(routeIntent('8 Please call me')).toEqual({ kind: 'enquiry', message: 'Please call me' });
    expect(routeIntent('BOOK 2026-12-04 9:00 Jo Dube')).toEqual({
      kind: 'book',
      date: '2026-12-04',
      time: '09:00',
      name: 'Jo Dube',
    });
    expect(routeIntent('what?')).toEqual({ kind: 'menu' });
  });
});
