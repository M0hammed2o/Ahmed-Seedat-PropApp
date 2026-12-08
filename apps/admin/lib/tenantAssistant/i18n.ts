// Language support for the tenant assistant (2026-11-22): English and isiZulu.
//
// Two separate concerns:
// 1. UNDERSTANDING: isiZulu keywords route to the same intents as English ones. This is safe to use
//    immediately: a missed keyword falls back to the numbered menu, and emergencies and requests for
//    a person are checked first, in both languages.
// 2. REPLYING: a per-language reply catalogue. The English catalogue (replies.ts) is the reviewed
//    source. The isiZulu catalogue below is a DRAFT written without a first-language speaker's
//    review, so ZULU_REPLIES_REVIEWED is false and isiZulu replies are not sent yet: a tenant who
//    chooses isiZulu has the preference saved and is told replies stay in English for now. Set it to
//    true only after a first-language isiZulu speaker has reviewed every string (and the keyword
//    lists) -- see docs/PILOT_ROLLOUT_PLAN.md.

export type AssistantLanguage = 'en' | 'zu';

export const ZULU_REPLIES_REVIEWED = false;

/** The language replies are actually written in, given the tenant's preference. */
export function replyLanguage(preferred: AssistantLanguage | null | undefined): AssistantLanguage {
  return preferred === 'zu' && ZULU_REPLIES_REVIEWED ? 'zu' : 'en';
}

function norm(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** "isiZulu" / "Zulu" / "English" as a whole message switches the reply-language preference. */
export function languageCommand(text: string): AssistantLanguage | null {
  const t = norm(text).replace(/[.!]+$/, '');
  if (['isizulu', 'zulu', 'ngesizulu', 'zulu please', 'isizulu sicela'].includes(t)) return 'zu';
  if (['english', 'english please', 'ngesingisi', 'isingisi'].includes(t)) return 'en';
  return null;
}

// isiZulu keyword groups (DRAFT, needs first-language review). Substring match on lower-cased text.
export const ZU_KEYWORDS = {
  emergency: ['umlilo', 'kuyasha', 'iyasha', 'igesi iyavuza', 'ingozi', 'usizo oluphuthumayo'],
  person: ['umuntu', 'ngifuna ukukhuluma nomuntu', 'khuluma nomuntu'],
  legal: ['ummeli', 'inkantolo', 'ukuxoshwa', 'ngixoshwa'],
  balance: ['ngikweleta malini', 'ngikweleta', 'isikweletu', 'ibhalansi', 'imali engiyikweletayo'],
  nextPayment: ['ngikhokha nini', 'irenti ikhokhwa nini', 'irenti nini', 'usuku lokukhokha'],
  paymentMade: ['ngikhokhile', 'sengikhokhile', 'ngiyikhokhile'],
  paymentInfo: ['ngikhokha kanjani', 'ngizokhokha kanjani', 'imininingwane yasebhange'],
  maintenanceStatus: ['isicelo sami', 'kuphi ukulungiswa', 'nini bezolungisa'],
  maintenanceReport: [
    'kuyavuza',
    'kuvuza',
    'ayavuza',
    'iyavuza',
    'kuphukile',
    'kwaphuka',
    'iphukile',
    'akusebenzi',
    'alisebenzi',
    'ayisebenzi',
    'lungisa',
    'ukulungiswa',
  ],
  lease: ['isivumelwano', 'inkontileka'],
  documents: ['amaphepha', 'imibhalo', 'idokhumenti'],
  inspection: ['ukuhlola', 'hlola indlu'],
  utility: ['ibhili likagesi', 'ibhili lamanzi', 'imitha', 'ugesi wami'],
  greeting: ['sawubona', 'sanibonani', 'yebo', 'unjani'],
} as const;

export function hasZulu(text: string, group: keyof typeof ZU_KEYWORDS): boolean {
  const t = norm(text);
  return ZU_KEYWORDS[group].some((w) => t.includes(w));
}

/** True when the message contains isiZulu words the assistant recognises. */
export function looksLikeZulu(text: string): boolean {
  return (Object.keys(ZU_KEYWORDS) as (keyof typeof ZU_KEYWORDS)[]).some((g) => hasZulu(text, g));
}

/** DRAFT isiZulu reply strings, keyed like replies.ts. Not sent while ZULU_REPLIES_REVIEWED is false. */
export const ZU_DRAFT = {
  signature: (org: string) =>
    `\n\n— ${org} (umsizi ozenzakalelayo). Phendula "umuntu" ukuze ukhulume nomuntu.`,
  menu: (name: string) =>
    `Sawubona ${name}. Phendula ngenombolo:\n1 Ibhalansi yami\n2 Irenti ikhokhwa nini\n3 Bika okudinga ukulungiswa\n` +
    `4 Isimo sokulungiswa\n5 Isivumelwano sami\n6 Amaphepha ami\n7 Khuluma nomuntu`,
  balanceOwing: (amount: string, count: number) =>
    `Ibhalansi yakho engakakhokhwa ingu-${amount} kuma-invoyisi angu-${count} angakakhokhwa.`,
  balanceNone: () => 'Awunayo imali engakakhokhwa kuma-invoyisi akho.',
  askRepairDetails: () =>
    'Ngicela ungitshele ngamagama ambalwa ukuthi yini edinga ukulungiswa, futhi ikuphi.',
  handover: () => 'Siyabonga. Umuntu ovela ehhovisi uzokuphendula lapha ngokushesha okukhulu.',
} as const;
