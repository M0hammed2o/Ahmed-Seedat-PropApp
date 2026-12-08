// Reviewed reply templates for the tenant WhatsApp assistant. Every variable is a value read from the database for the
// verified tenant (tools.ts) or a fixed portal link; no model output is ever placed in a reply.
import type { HandoverReason } from './intents';
import type {
  BalanceFacts,
  NextPaymentFacts,
  TicketFacts,
  UtilityFacts,
  ActiveLease,
  DocumentFacts,
} from './tools';

export function rand(amount: number): string {
  const [whole, cents] = Math.abs(amount).toFixed(2).split('.');
  return `${amount < 0 ? '-' : ''}R${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}.${cents}`;
}

export function day(iso: string | null): string {
  if (!iso) return 'unknown';
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return d.toLocaleDateString('en-ZA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

const STATUS_LABEL: Record<string, string> = {
  to_do: 'received, not yet started',
  in_progress: 'in progress',
  pending_approval: 'waiting for approval',
  completed: 'completed',
};

export function sign(org: string): string {
  return `\n\n— ${org} (automated assistant). Reply "person" to talk to someone.`;
}

export const replies = {
  // Numbered so a short reply works (conversation context maps the number, context.ts).
  menu: (org: string, name: string) =>
    `Hi ${name}. Reply with a number, or tell me in your own words:\n` +
    `1 My balance\n2 When rent is due\n3 Report a repair\n4 Check on a repair\n5 My lease\n6 My documents\n` +
    `7 Talk to a person\nI can also help with how to pay, inspections and utility statements.${sign(org)}`,

  askRepairDetails: (org: string) =>
    `Please tell me in a few words what needs fixing and where (for example "kitchen tap leaking"). ` +
    `If anyone is in danger, call emergency services first (112 from a cell phone, or 10177).${sign(org)}`,

  tenancyOptions: (options: { label: string }[]) =>
    `Your number is linked to more than one rental. Which one is this about? Reply with a number:\n` +
    options.map((o, i) => `${i + 1} ${o.label}`).join('\n') +
    `\n\nReply "switch" later to choose a different one.`,

  tenancySelected: (org: string, label: string) =>
    `Thanks, this chat is now about ${label}. How can I help?${sign(org)}`,

  languageSaved: (org: string, language: 'en' | 'zu', zuAvailable: boolean) =>
    (language === 'zu'
      ? zuAvailable
        ? 'Kulungile, sizokuphendula ngesiZulu.'
        : 'Thanks, your preference for isiZulu is saved. isiZulu replies are not available yet, so I will keep ' +
          'replying in English for now. You can still write to me in isiZulu.'
      : 'Thanks, I will reply in English.') + sign(org),

  balance: (org: string, b: BalanceFacts, link: string) =>
    (b.outstanding > 0
      ? `Your outstanding balance is ${rand(b.outstanding)} across ${b.unpaidInvoices} unpaid invoice${b.unpaidInvoices === 1 ? '' : 's'}` +
        (b.oldestUnpaidPeriod ? `, the oldest for ${day(b.oldestUnpaidPeriod)}` : '') +
        `. Details: ${link}`
      : `You have no outstanding balance on your issued invoices. Details: ${link}`) + sign(org),

  nextPayment: (org: string, n: NextPaymentFacts, link: string) =>
    (n.nextDueDate
      ? `Your next rent payment of ${rand(n.nextAmount ?? 0)} is due on ${day(n.nextDueDate)}.`
      : 'There is no upcoming rent payment on your account right now.') +
    (n.overdueCount > 0
      ? ` ${n.overdueCount} earlier payment${n.overdueCount === 1 ? ' is' : 's are'} still open.`
      : '') +
    ` Details: ${link}${sign(org)}`,

  paymentInfo: (org: string, link: string) =>
    `Please pay using the banking details and reference on your invoice. After paying, upload your proof of payment ` +
    `under "Report a payment" here so it can be matched: ${link}${sign(org)}`,

  paymentMade: (org: string, link: string) =>
    `Thank you. To have your payment matched, please upload the proof of payment under "Report a payment": ${link} ` +
    `Your balance updates once the payment is confirmed.${sign(org)}`,

  leaseInfo: (org: string, l: ActiveLease, link: string) =>
    `Your lease for ${[l.unitLabel, l.propertyName].filter(Boolean).join(', ') || 'your home'}: ` +
    `rent ${l.rentAmount == null ? 'not recorded' : `${rand(l.rentAmount)} per month`}, ` +
    `started ${day(l.startDate)}, ${l.endDate ? `ends ${day(l.endDate)}` : 'no end date recorded (month-to-month)'}. ` +
    `Full agreement: ${link}${sign(org)}`,

  noActiveLease: (org: string) =>
    `I can't find an active lease linked to your number, so I've passed your message to the office.${sign(org)}`,

  ticketCreated: (org: string, urgent: boolean) =>
    (urgent
      ? `I've logged this as an URGENT repair and alerted the office. If anyone is in danger, leave the area and call ` +
        `emergency services (112 from a cell phone, or 10177). `
      : `I've logged your repair request and the office has been notified. `) +
    `If you can, reply with a photo of the problem.${sign(org)}`,

  ticketDuplicate: (org: string, summary: string) =>
    `You already reported this in the last day ("${summary}"), so I've kept it as one request. You can reply with a ` +
    `photo, or ask for an update any time.${sign(org)}`,

  ticketProposed: (org: string) =>
    `Thank you. Your repair request has been sent to your property manager for approval; you'll hear back once it is ` +
    `approved. If you can, reply with a photo of the problem.${sign(org)}`,

  ticketStatus: (org: string, tickets: TicketFacts[], link: string) =>
    (tickets.length === 0
      ? 'You have no open repair requests.'
      : 'Your open repair requests:\n' +
        tickets
          .map(
            (t) =>
              `• ${t.summary} — ${STATUS_LABEL[t.status] ?? t.status} (reported ${day(t.createdAt)})`,
          )
          .join('\n')) + `\nDetails: ${link}${sign(org)}`,

  /** stored: the file is on the ticket; noted: a ticket exists but the file could not be stored
   * (staff can see the photo was sent and ask for it again); no_ticket: nothing to attach it to yet. */
  photoReceived: (org: string, outcome: 'stored' | 'noted' | 'no_ticket') =>
    (outcome === 'stored'
      ? `Thanks, I've added your photo to your repair request.`
      : outcome === 'noted'
        ? `Thanks. I couldn't save the photo automatically, so I've let the office know you sent one.`
        : `Thanks for the photo. Please also tell me in a few words what needs fixing so I can log the request.`) +
    sign(org),

  documents: (org: string, docs: DocumentFacts[], link: string) =>
    (docs.length === 0
      ? 'There are no documents shared with you yet.'
      : `Documents shared with you: ${docs.map((d) => d.name).join(', ')}.`) +
    ` You can open and download them here: ${link}${sign(org)}`,

  documentLinks: (org: string, links: { name: string; url: string }[]) =>
    `Here are your documents (each link works for 15 minutes):\n` +
    links.map((l) => `• ${l.name}: ${l.url}`).join('\n') +
    sign(org),

  inspection: (org: string, proposed: boolean) =>
    `I've asked your property manager to arrange an inspection${proposed ? ' (it needs their approval first)' : ''}. ` +
    `They will contact you to agree on a date and time.${sign(org)}`,

  // No web page lists tenant utility statements yet (the API serves the mobile app), so no link is given.
  utility: (org: string, u: UtilityFacts | null) =>
    (u
      ? `Your latest utility statement covers ${day(u.periodStart)} to ${day(u.periodEnd)}` +
        (u.total == null ? '.' : `, total ${rand(u.total)}.`) +
        ' If you need a copy or have a question about it, reply "person".'
      : 'There is no approved utility statement for you yet. Reply "person" if you were expecting one.') +
    sign(org),

  handover: (org: string, reason: HandoverReason, custom: string | null) =>
    (custom ??
      (reason === 'emergency'
        ? 'A person from the office has been alerted and will contact you.'
        : 'Thanks. A person from the office will reply to you here as soon as possible.')) +
    `\n\n— ${org}`,

  stopped: () =>
    'You will no longer receive automatic WhatsApp notices from this number. Reply START to turn them back on.',
  started: () => 'WhatsApp notices are back on. Reply STOP at any time to turn them off.',
};
