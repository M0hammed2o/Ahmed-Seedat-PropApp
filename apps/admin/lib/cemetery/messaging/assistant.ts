// Cemetery customer assistant for WhatsApp / SMS (migrations 197, 206). Every fact it states (prices, quotes,
// availability, balances, grave references, maintenance charges, booking status) comes from a database tool call;
// when it cannot answer it hands over to staff. It never invents availability, prices, bookings or payment status,
// and it cannot confirm a burial, approve a refund or transfer, or change any record other than creating a request.
//
// Two steps per turn:
//   1. Understand: turn the message into an Intent. Either the deterministic keyword router below (`routeIntent`,
//      always available) or a language model (`classify`, migration 204-metered, see aiIntent.ts) that may only
//      return one of these intents with its arguments. A model never writes the reply.
//   2. Answer: run the intent's database tool and fill a fixed, reviewed message template in the customer's language.
//
// Account details (balance, graves, maintenance charges) need verification first (migration 206): the customer must
// write from the number on record AND name a grave they hold (VERIFY A-012). The tools return null until then.
//
// Languages: one catalogue per language below. To add a language, add a catalogue, register the code in
// public.cemetery_languages, and have a native speaker review it. isiZulu is marked needs_native_review.

export const LANGUAGES = ['en', 'zu'] as const;
export type Language = (typeof LANGUAGES)[number];

export type Intent =
  | { kind: 'menu' }
  | { kind: 'handover'; reason?: HandoverReason }
  | { kind: 'prices' }
  | { kind: 'faq'; topic?: string }
  | { kind: 'plots' }
  | { kind: 'quote'; code?: string }
  | { kind: 'dates'; date?: string }
  | { kind: 'balance' }
  | { kind: 'graves' }
  | { kind: 'maintenance' }
  | { kind: 'verify'; reference?: string }
  | { kind: 'otp'; otp: string }
  | { kind: 'book'; date?: string; time?: string; name?: string }
  | { kind: 'enquiry'; message?: string };

export const HANDOVER_REASONS = [
  'requested',
  'bereavement',
  'complaint',
  'refund',
  'transfer',
  'legal',
  'urgent',
  'hardship',
  'booking_status',
  'payment_dispute',
  'other',
] as const;
export type HandoverReason = (typeof HANDOVER_REASONS)[number];

export const INTENT_KINDS = [
  'menu',
  'handover',
  'prices',
  'faq',
  'plots',
  'quote',
  'dates',
  'balance',
  'graves',
  'maintenance',
  'verify',
  'otp',
  'book',
  'enquiry',
] as const;

export interface QuoteResult {
  code: string;
  name: string;
  total: number;
  lines: { description: string; amount: number }[];
}

export interface MaintenanceResult {
  standard: { cemetery: string; monthly: number }[];
  verified: boolean;
  charges:
    { plot: string; status: string; amount: number; frequency: string; youPay: boolean }[] | null;
}

export interface AssistantTools {
  listPackages(): Promise<{ code: string; name: string; total: number }[]>;
  quote(code: string): Promise<QuoteResult | null>;
  availableSlots(date: string): Promise<{ time: string; remaining: number }[] | null>;
  /** null until the customer is verified. */
  holderBalance(): Promise<{ outstanding: number; openInvoices: number } | null>;
  /** null until the customer is verified. */
  holderGraves(): Promise<string[] | null>;
  maintenance(): Promise<MaintenanceResult>;
  verify(reference: string): Promise<{ verified: boolean; reason: string }>;
  /** The one-time code sent by SMS after the grave check (migration 213). */
  confirmCode(code: string): Promise<{ verified: boolean; reason: string }>;
  requestBooking(input: {
    date: string;
    time: string;
    deceasedName: string;
  }): Promise<{ reference: string; status: string } | { error: string }>;
  submitEnquiry(message: string): Promise<{ reference: string } | { error: string }>;
  /** An approved answer for a topic (migration 212), or null when there is none. */
  faqAnswer(topic: string, language: Language): Promise<string | null>;
  /** Plots open for sale per cemetery / section (counts only). */
  availability(): Promise<{ cemetery: string; section: string; available: number }[]>;
  handover(reason: HandoverReason): Promise<void>;
}

export interface AssistantReply {
  text: string;
  language: Language;
  handedOver: boolean;
  intent: Intent['kind'];
}

const ZULU_HINTS =
  /\b(sawubona|sanibonani|ngicela|yebo|cha|ngiyabonga|ithuna|amathuna|ukungcwaba|inani|intengo|imali|ngifuna|usuku|umuntu)\b/i;

export function detectLanguage(text: string, fallback: Language = 'en'): Language {
  return ZULU_HINTS.test(text) ? 'zu' : fallback;
}

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
}

// Locale-independent (Node's en-ZA uses spaces and decimal commas, which SMS readers misread less consistently).
export const money = (n: number) => `R${n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;

interface Catalogue {
  menu: string;
  faqMissing: string;
  plots: (list: string) => string;
  noPlots: string;
  handoverFor: Partial<Record<HandoverReason, string>>;
  noPackages: string;
  packages: (list: string) => string;
  quoteHelp: string;
  quoteUnknown: (code: string) => string;
  quote: (q: QuoteResult) => string;
  datePrompt: string;
  noSlots: string;
  slots: (date: string, list: string) => string;
  verifyFirst: string;
  verifyHelp: string;
  verified: string;
  verifyFailed: (reason: string) => string;
  codeSent: string;
  codeFailed: (reason: string) => string;
  balance: (outstanding: string, open: number) => string;
  noGraves: string;
  graves: (list: string) => string;
  maintenance: (m: MaintenanceResult) => string;
  bookHelp: string;
  bookRefused: (error: string) => string;
  bookRequested: (reference: string) => string;
  enquiryHelp: string;
  enquiryDone: (reference: string) => string;
  enquiryRefused: string;
  handover: string;
}

const EN: Catalogue = {
  faqMissing:
    'I do not have an approved answer to that yet. A staff member will reply here as soon as possible.',
  plots: (list) =>
    `Plots open for sale right now: ${list}. To reserve one, send ENQUIRY with what you need and staff will contact you; a plot is only yours once staff confirm the reservation.`,
  noPlots: 'There are no plots open for sale right now. Send ENQUIRY and staff will contact you.',
  handoverFor: {
    bereavement:
      'We are very sorry for your loss. A member of our staff will contact you here as soon as possible to help you with the arrangements.',
    complaint:
      'Thank you for telling us. A manager will look into this and reply here as soon as possible.',
    refund: 'Refunds are handled by our staff. A staff member will reply here as soon as possible.',
    transfer:
      'Changes to who holds a grave are handled by our staff and need documents. A staff member will reply here as soon as possible.',
    legal: 'This needs our staff. A staff member will reply here as soon as possible.',
    urgent: 'We have marked this as urgent. A staff member will reply here as soon as possible.',
    hardship: 'We understand. A staff member will contact you here to talk about the options.',
    booking_status: 'A staff member will check the booking and reply here as soon as possible.',
    payment_dispute: 'A staff member will check your payment and reply here as soon as possible.',
  },
  menu: 'Hello. I can help with: 1 PRICES (packages), 2 DATES (free burial times), 3 BALANCE (your account), 4 GRAVES (your grave references), 5 BOOK, 6 QUOTE, 7 MAINTENANCE, 8 ENQUIRY, or type STAFF to talk to a person. Reply STOP to stop messages.',
  noPackages: 'No current price list is published. A staff member will help you.',
  packages: (list) => `Current packages: ${list}.`,
  quoteHelp: 'Send QUOTE followed by a package code from PRICES, e.g. QUOTE STD.',
  quoteUnknown: (code) =>
    `There is no package ${code} on the current price list. Send PRICES to see the codes.`,
  quote: (q) =>
    `Estimate for ${q.name} from the current price list: ${q.lines.map((l) => `${l.description} ${money(l.amount)}`).join('; ')}. Total ${money(q.total)}. Staff will issue the formal quotation; prices can change when the price list changes.`,
  datePrompt: 'Send DATES followed by a date, e.g. DATES 2026-12-04.',
  noSlots: 'There are no free burial times on that day. Try another date or type STAFF.',
  slots: (date, list) => `Free burial times on ${date}: ${list}.`,
  verifyFirst:
    'For your privacy I can only share account, grave or maintenance details after you confirm who you are. Send VERIFY followed by a grave reference you hold, e.g. VERIFY A-012, from the number we have on record. Or type STAFF.',
  verifyHelp: 'Send VERIFY followed by a grave reference you hold, e.g. VERIFY A-012.',
  verified:
    'Thank you, you are verified for the next 30 minutes. Send BALANCE, GRAVES or MAINTENANCE.',
  verifyFailed: (reason) =>
    reason === 'locked'
      ? 'Too many attempts. Please try again tomorrow or type STAFF.'
      : 'We could not verify you with those details. Check the grave reference (e.g. A-012) and that you are writing from the number we have on record, or type STAFF.',
  codeSent:
    'Thank you. We have sent a 6-digit code by SMS to the number we have on record. Reply with the code to continue. It expires in 10 minutes.',
  codeFailed: (reason) =>
    reason === 'expired'
      ? 'That code has expired. Send VERIFY and your grave reference again for a new code.'
      : reason === 'too_many_attempts'
        ? 'Too many wrong codes. Send VERIFY and your grave reference again later, or type STAFF.'
        : reason === 'no_code'
          ? 'There is no code waiting. Send VERIFY and your grave reference first.'
          : 'That code is not correct. Please check the SMS and try again.',
  balance: (outstanding, open) => `Amount outstanding: ${outstanding} (${open} open invoice(s)).`,
  noGraves: 'No graves are registered in your name.',
  graves: (list) => `Your graves: ${list}.`,
  maintenance: (m) => {
    const standard = m.standard.length
      ? `The standard maintenance charge is ${m.standard.map((s) => `${money(s.monthly)} a month (${s.cemetery})`).join('; ')}.`
      : 'The maintenance charge has not been published yet.';
    const intro = `Maintenance pays for grass cutting, cleaning and upkeep of the grounds. It is charged per sold grave to the person responsible for it, and only after staff have confirmed who pays. ${standard}`;
    if (!m.verified) return `${intro} Send VERIFY and a grave reference to see your own charges.`;
    if (!m.charges?.length) return `${intro} There is no maintenance charge on your graves.`;
    return `${intro} Your charges: ${m.charges.map((c) => `${c.plot} ${money(c.amount)} ${c.frequency}${c.status === 'active' ? '' : ` (${c.status})`}${c.youPay ? '' : ' (paid by someone else)'}`).join('; ')}.`;
  },
  bookHelp:
    'To request a burial send: BOOK date time name, e.g. BOOK 2026-12-04 10:00 John Dube. Staff will confirm.',
  bookRefused: (error) => `We could not accept the request: ${error}`,
  bookRequested: (reference) => `Request received (${reference}). Staff will confirm it.`,
  enquiryHelp:
    'Send ENQUIRY followed by your question, e.g. ENQUIRY I would like to reserve two graves. Staff will contact you.',
  enquiryDone: (reference) =>
    `Thank you. Your enquiry ${reference} has been sent to our staff, who will contact you on this number.`,
  enquiryRefused: 'We could not take the enquiry right now. Type STAFF and a person will help.',
  handover: 'Thank you. A staff member will reply here as soon as possible.',
};

// isiZulu: short and simple; MUST be reviewed by a native speaker before go-live (cemetery_languages.review_status).
const ZU: Catalogue = {
  faqMissing: 'Angikabi nayo impendulo evunyiwe yalokho. Umsebenzi uzophendula lapha ngokushesha.',
  plots: (list) =>
    `Amathuna atholakalayo okuthengwa manje: ${list}. Ukubhukha, thumela ENQUIRY abasebenzi bazokuthinta; ithuna liba ngelakho kuphela uma abasebenzi beqinisekisile.`,
  noPlots: 'Awekho amathuna atholakalayo manje. Thumela ENQUIRY abasebenzi bazokuthinta.',
  handoverFor: {
    bereavement:
      'Siyaxolisa kakhulu ngokulahlekelwa kwakho. Umsebenzi wethu uzokuthinta lapha ngokushesha ukuze akusize.',
    complaint: 'Siyabonga ngokusitshela. Umphathi uzobheka lokhu aphendule ngokushesha.',
    hardship: 'Siyaqonda. Umsebenzi uzokuthinta lapha ukuze nixoxe ngezindlela ezikhona.',
  },
  menu: 'Sawubona. Ngingasiza nge: 1 PRICES (amanani), 2 DATES (izikhathi zokungcwaba), 3 BALANCE (i-akhawunti yakho), 4 GRAVES (amathuna akho), 5 BOOK, 6 QUOTE, 7 MAINTENANCE, 8 ENQUIRY, noma bhala STAFF ukuze ukhulume nomuntu. Phendula STOP ukuze ungabe usathola imilayezo.',
  noPackages: 'Alikho uhlu lwamanani olukhona njengamanje. Umsebenzi uzokusiza.',
  packages: (list) => `Amanani amanje: ${list}.`,
  quoteHelp: 'Thumela QUOTE bese ufaka ikhodi yephakheji evela ku-PRICES, isb. QUOTE STD.',
  quoteUnknown: (code) =>
    `Ayikho iphakheji ${code} ohlwini lwamanani lwamanje. Thumela PRICES ukuze ubone amakhodi.`,
  quote: (q) =>
    `Isilinganiso se-${q.name} ohlwini lwamanani lwamanje: ${q.lines.map((l) => `${l.description} ${money(l.amount)}`).join('; ')}. Isamba ${money(q.total)}. Abasebenzi bazokunika ikhotheshini esemthethweni.`,
  datePrompt: 'Thumela DATES bese ufaka usuku, isb. DATES 2026-12-04.',
  noSlots: 'Azikho izikhathi ezivulekile ngalolo suku. Zama olunye usuku noma bhala STAFF.',
  slots: (date, list) => `Izikhathi ezivulekile ngo-${date}: ${list}.`,
  verifyFirst:
    'Ukuze sivikele imininingwane yakho, qala uqinisekise ukuthi ungubani: thumela VERIFY bese ufaka inombolo yethuna onalo, isb. VERIFY A-012, usebenzisa inombolo esinayo. Noma bhala STAFF.',
  verifyHelp: 'Thumela VERIFY bese ufaka inombolo yethuna onalo, isb. VERIFY A-012.',
  verified:
    'Ngiyabonga, uqinisekisiwe imizuzu engama-30. Thumela BALANCE, GRAVES noma MAINTENANCE.',
  verifyFailed: (reason) =>
    reason === 'locked'
      ? 'Imizamo miningi kakhulu. Sicela uzame kusasa noma bhala STAFF.'
      : 'Asikwazanga ukukuqinisekisa ngalemininingwane. Hlola inombolo yethuna (isb. A-012) nokuthi ubhala usebenzisa inombolo esinayo, noma bhala STAFF.',
  codeSent:
    'Siyabonga. Sithumele ikhodi yezinombolo ezi-6 nge-SMS enombolweni esinayo. Phendula ngayo ukuze uqhubeke. Iphelelwa yisikhathi emizuzwini eyi-10.',
  codeFailed: (reason) =>
    reason === 'expired'
      ? 'Ikhodi iphelelwe yisikhathi. Thumela VERIFY nenombolo yethuna futhi.'
      : reason === 'too_many_attempts'
        ? 'Amakhodi amaningi angalungile. Zama futhi kamuva noma bhala STAFF.'
        : reason === 'no_code'
          ? 'Ayikho ikhodi elindile. Qala ngokuthumela VERIFY nenombolo yethuna.'
          : 'Leyo khodi ayilungile. Sicela uhlole i-SMS uzame futhi.',
  balance: (outstanding, open) => `Imali esalayo: ${outstanding} (${open} ama-invoyisi avulekile).`,
  noGraves: 'Awekho amathuna abhaliswe egameni lakho.',
  graves: (list) => `Amathuna akho: ${list}.`,
  maintenance: (m) => {
    const standard = m.standard.length
      ? `Inkokhelo ejwayelekile yokunakekela ngu-${m.standard.map((s) => `${money(s.monthly)} ngenyanga (${s.cemetery})`).join('; ')}.`
      : 'Inkokhelo yokunakekela ayikashicilelwa.';
    const intro = `Imali yokunakekela ikhokhela ukusika utshani nokuhlanza amathuna. Ikhokhiswa ngethuna ngalinye elithengiwe, kuphela emva kokuba abasebenzi beqinisekise ukuthi ubani okhokhayo. ${standard}`;
    if (!m.verified)
      return `${intro} Thumela VERIFY nenombolo yethuna ukuze ubone izinkokhelo zakho.`;
    if (!m.charges?.length) return `${intro} Ayikho inkokhelo yokunakekela emathuneni akho.`;
    return `${intro} Izinkokhelo zakho: ${m.charges.map((c) => `${c.plot} ${money(c.amount)}`).join('; ')}.`;
  },
  bookHelp:
    'Ukucela ukungcwaba thumela: BOOK usuku isikhathi igama, isb. BOOK 2026-12-04 10:00 John Dube. Abasebenzi bazokuqinisekisa.',
  bookRefused: (error) => `Asikwazanga ukwamukela isicelo: ${error}`,
  bookRequested: (reference) => `Isicelo samukelwe (${reference}). Abasebenzi bazokuqinisekisa.`,
  enquiryHelp:
    'Thumela ENQUIRY bese ubhala umbuzo wakho, isb. ENQUIRY Ngifuna ukubhukha amathuna amabili. Abasebenzi bazokuthinta.',
  enquiryDone: (reference) =>
    `Ngiyabonga. Umbuzo wakho ${reference} uthunyelwe kubasebenzi, bazokuthinta kule nombolo.`,
  enquiryRefused: 'Asikwazanga ukwamukela umbuzo njengamanje. Bhala STAFF ukuze usizwe ngumuntu.',
  handover: 'Ngiyabonga. Umsebenzi uzophendula lapha ngokushesha.',
};

export const CATALOGUES: Record<Language, Catalogue> = { en: EN, zu: ZU };

const ESCALATION_RULES: [RegExp, HandoverReason][] = [
  [/^(STAFF|AGENT|HUMAN|PERSON|UMUNTU)\b/, 'requested'],
  [
    /\b(REAL PERSON|SPEAK TO (A|SOMEONE|SOMEBODY)|TALK TO (A|SOMEONE|SOMEBODY)|UKUKHULUMA NOMUNTU|PRAAT MET IEMAND|MET IEMAND PRAAT)\b/,
    'requested',
  ],
  [/\b(PASSED AWAY|PASSED ON|DIED|DEATH|USHONILE|USHONE|SHONILE|OORLEDE|IS DOOD)\b/, 'bereavement'],
  [/\b(CAN'?T AFFORD|CANNOT AFFORD|NO MONEY|AKUKHO MALI)\b/, 'hardship'],
  [/\b(BURIED TODAY|BURIAL TODAY|FUNERAL TODAY|URGENT|POLICE)\b/, 'urgent'],
  [/\b(COURT|LAWYER|ATTORNEY|EXHUM\w*)\b/, 'legal'],
  [/\b(RUDE|COMPLAIN\w*|WRONG GRAVE|NOT CLEANED|SORT THIS OUT|NOT HAPPY)\b/, 'complaint'],
  [/\bREFUND\b/, 'refund'],
  [/\b(TRANSFER|INTO MY NAME|WHO OWNS|FIGHTING OVER|CHANGE (THE )?OWNER)\b/, 'transfer'],
  [
    /\b(CONFIRM MY BOOKING|BURIAL CONFIRMED|BOOKING CONFIRMED|BK-\d+|CAN YOU APPROVE)\b/,
    'booking_status',
  ],
  [/\b(I PAID|ALREADY PAID|STOP THE (MAINTENANCE )?DEBIT)\b/, 'payment_dispute'],
];

/** The reason a message must go to a person, or null. */
export function escalationReason(upperText: string): HandoverReason | null {
  for (const [re, reason] of ESCALATION_RULES) if (re.test(upperText)) return reason;
  return null;
}

/** Deterministic understanding: keywords and numbers from the menu. */
export function routeIntent(raw: string): Intent {
  const text = raw.trim();
  const upper = text.toUpperCase();
  // Escalation comes first: these situations always reach a person, whatever else the message asks. Evaluation
  // (eval/conversations.ts) showed the narrower keyword list escalated only 43% of the must-escalate cases.
  const escalation = escalationReason(upper);
  if (escalation) return { kind: 'handover', reason: escalation };
  if (/^(1|PRICES?|PACKAGES?|COST|INANI|INTENGO)\b/.test(upper)) return { kind: 'prices' };
  const quote = upper.match(/^(?:6|QUOTE|QUOTATION)\b\s*([A-Z0-9][A-Z0-9_-]{0,29})?/);
  if (quote) return { kind: 'quote', code: quote[1] };
  const dates = upper.match(/^(?:2|DATES?|USUKU)\b\s*(\d{4}-\d{2}-\d{2})?/);
  if (dates) return { kind: 'dates', date: dates[1] };
  if (/^(3|BALANCE|OWE|ACCOUNT|IBHALANSI|IMALI)\b/.test(upper)) return { kind: 'balance' };
  if (/^(4|GRAVES?|ITHUNA|AMATHUNA)\b/.test(upper)) return { kind: 'graves' };
  if (/\b(BANKING|BANK DETAILS|HOW (CAN|DO) I PAY|PAYMENT OPTIONS|REFERENCE)\b/.test(upper))
    return { kind: 'faq', topic: 'payment_options' };
  if (/\b(OPEN|HOURS|CLOSE|NIVULA)\b/.test(upper)) return { kind: 'faq', topic: 'opening_hours' };
  if (/\b(WHERE ARE YOU|LOCATED|DIRECTIONS|ADDRESS)\b/.test(upper))
    return { kind: 'faq', topic: 'directions' };
  if (/\bDOCUMENTS?\b/.test(upper)) return { kind: 'faq', topic: 'documents' };
  if (/\b(AVAILABLE|SPACE LEFT|PLOTS?|ASELE)\b/.test(upper)) return { kind: 'plots' };
  if (/^(7|MAINTENANCE|UKUNAKEKELA)\b/.test(upper)) return { kind: 'maintenance' };
  const otp = text.match(/^\s*(\d{6})\s*$/);
  if (otp) return { kind: 'otp', otp: otp[1]! };
  const verify = text.match(/^(?:VERIFY|QINISEKISA)\b\s*([A-Za-z0-9][A-Za-z0-9-]{0,29})?/i);
  if (verify) return { kind: 'verify', reference: verify[1] };
  const book = text.match(/^(?:5|BOOK)\s+(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\s+(.{2,120})$/i);
  if (book)
    return { kind: 'book', date: book[1], time: book[2]!.padStart(5, '0'), name: book[3]!.trim() };
  if (/^(5|BOOK)\b/.test(upper)) return { kind: 'book' };
  const enquiry = text.match(/^(?:8|ENQUIRY|ENQUIRE|UMBUZO)\b[\s:,-]*(.*)$/is);
  if (enquiry) return { kind: 'enquiry', message: enquiry[1]?.trim() || undefined };
  return { kind: 'menu' };
}

/** One assistant turn. `intent` (from aiIntent.understand) replaces the keyword router; the answer is always a
 * template filled from tools. */
export async function assistantReply(input: {
  text: string;
  language: Language;
  tools: AssistantTools;
  intent?: Intent;
}): Promise<AssistantReply> {
  const text = input.text.trim();
  const language = detectLanguage(text, input.language);
  const t = CATALOGUES[language];
  const intent = input.intent ?? routeIntent(text);
  const reply = (body: string, handedOver = false): AssistantReply => ({
    text: body,
    language,
    handedOver,
    intent: intent.kind,
  });
  const tools = input.tools;

  switch (intent.kind) {
    case 'handover': {
      const reason = intent.reason ?? 'requested';
      await tools.handover(reason);
      return reply(t.handoverFor[reason] ?? EN.handoverFor[reason] ?? t.handover, true);
    }
    case 'faq': {
      const answer = intent.topic ? await tools.faqAnswer(intent.topic, language) : null;
      if (answer) return reply(answer);
      // No approved answer: a person replies (never a composed answer).
      await tools.handover('other');
      return reply(t.faqMissing, true);
    }
    case 'plots': {
      const rows = (await tools.availability()).filter((r) => r.available > 0);
      if (!rows.length) return reply(t.noPlots);
      return reply(
        t.plots(rows.map((r) => `${r.cemetery} section ${r.section}: ${r.available}`).join('; ')),
      );
    }
    case 'prices': {
      const packages = await tools.listPackages();
      if (!packages.length) return reply(t.noPackages);
      return reply(
        t.packages(packages.map((p) => `${p.code}: ${p.name} ${money(p.total)}`).join('; ')),
      );
    }
    case 'quote': {
      if (!intent.code) return reply(t.quoteHelp);
      const q = await tools.quote(intent.code.toUpperCase());
      return reply(q ? t.quote(q) : t.quoteUnknown(intent.code.toUpperCase()));
    }
    case 'dates': {
      if (!intent.date) return reply(t.datePrompt);
      const slots = await tools.availableSlots(intent.date);
      if (!slots || !slots.length) return reply(t.noSlots);
      return reply(t.slots(intent.date, slots.map((s) => s.time).join(', ')));
    }
    case 'balance': {
      const balance = await tools.holderBalance();
      if (!balance) return reply(t.verifyFirst);
      return reply(t.balance(money(balance.outstanding), balance.openInvoices));
    }
    case 'graves': {
      const graves = await tools.holderGraves();
      if (!graves) return reply(t.verifyFirst);
      return reply(graves.length ? t.graves(graves.join(', ')) : t.noGraves);
    }
    case 'maintenance':
      return reply(t.maintenance(await tools.maintenance()));
    case 'verify': {
      if (!intent.reference) return reply(t.verifyHelp);
      const v = await tools.verify(intent.reference);
      if (v.reason === 'code_sent') return reply(t.codeSent);
      if (v.reason === 'code_not_sent') {
        await tools.handover('other');
        return reply(t.handover, true);
      }
      return reply(v.verified ? t.verified : t.verifyFailed(v.reason));
    }
    case 'otp': {
      const v = await tools.confirmCode(intent.otp);
      return reply(v.verified ? t.verified : t.codeFailed(v.reason));
    }
    case 'book': {
      if (!intent.date || !intent.time || !intent.name) return reply(t.bookHelp);
      const result = await tools.requestBooking({
        date: intent.date,
        time: intent.time,
        deceasedName: intent.name,
      });
      if ('error' in result) return reply(t.bookRefused(result.error));
      // Bookings by message are always requests (migration 206); staff confirm them.
      return reply(t.bookRequested(result.reference));
    }
    case 'enquiry': {
      if (!intent.message) return reply(t.enquiryHelp);
      const result = await tools.submitEnquiry(intent.message);
      return reply('error' in result ? t.enquiryRefused : t.enquiryDone(result.reference));
    }
    default:
      return reply(t.menu);
  }
}
