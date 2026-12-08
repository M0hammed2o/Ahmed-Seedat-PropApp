// Inbound statement e-mail rules (migrations 223 + 224). Pure: no I/O, so every rule is unit-tested.

/** Attempts after which a message that keeps failing for temporary reasons stops being retried. */
export const MAX_INBOUND_ATTEMPTS = 5;

export interface SenderAuthResults {
  spf?: string;
  dkim?: string;
  dmarc?: string;
}

export interface SenderCheck {
  /** Refuse the message outright: nothing is scanned, stored or parsed. */
  accept: boolean;
  /** The sender is on the account's verified list AND passed authentication. */
  verified: boolean;
  domain: string | null;
  /** Shown to the reviewer on every statement from this message. */
  reviewNotes: string[];
  reason?: string;
}

/** The bare address from `"Name" <a@b.c>` or `a@b.c`, lower-cased; null when none can be found. */
export function senderAddress(from: string | null | undefined): string | null {
  if (!from) return null;
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(from)?.[1];
  const bare = angle ?? /([^\s<>"']+@[^\s<>"']+)/.exec(from)?.[1];
  return bare ? bare.toLowerCase().replace(/[.,;]+$/, '') : null;
}

export function senderDomain(from: string | null | undefined): string | null {
  const addr = senderAddress(from);
  const d = addr?.split('@')[1];
  return d && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) ? d : null;
}

/** `durban.gov.za` matches `durban.gov.za` and `mail.durban.gov.za`, never `evildurban.gov.za`. */
export function domainAllowed(domain: string, allowed: string[]): boolean {
  return allowed.some((a) => {
    const d = a.trim().toLowerCase().replace(/^@/, '');
    return d.length > 0 && (domain === d || domain.endsWith(`.${d}`));
  });
}

const norm = (v: string | undefined) => (v ?? '').trim().toLowerCase();

/**
 * Sender verification. The From header alone is forgeable, so:
 *  - an explicit DMARC fail, or SPF and DKIM both failing, is refused;
 *  - when the account lists verified sender domains, any other domain is refused;
 *  - otherwise the message is accepted for REVIEW only, with the reason recorded on each statement.
 * A statement is never confirmed automatically either way; this only decides what reaches review.
 */
export function checkSender(
  from: string | null | undefined,
  allowedDomains: string[],
  auth: SenderAuthResults | null | undefined,
): SenderCheck {
  const domain = senderDomain(from);
  const notes: string[] = [];
  const dmarc = norm(auth?.dmarc);
  const spf = norm(auth?.spf);
  const dkim = norm(auth?.dkim);
  if (dmarc === 'fail' || (spf === 'fail' && dkim === 'fail'))
    return {
      accept: false,
      verified: false,
      domain,
      reviewNotes: [],
      reason: 'sender_authentication_failed',
    };
  const authenticated = dmarc === 'pass' || dkim === 'pass' || spf === 'pass';
  if (allowedDomains.length > 0) {
    if (!domain || !domainAllowed(domain, allowedDomains))
      return {
        accept: false,
        verified: false,
        domain,
        reviewNotes: [],
        reason: 'sender_not_allowed',
      };
    if (!authenticated)
      notes.push(
        `Sent from ${domain}, but the mail relay did not confirm the sender (no SPF/DKIM/DMARC pass). Check the document is genuine.`,
      );
    return { accept: true, verified: authenticated, domain, reviewNotes: notes };
  }
  notes.push(
    domain
      ? `Sent from ${domain}, which is not on this account's verified sender list. Check the document is genuine.`
      : 'The sender address could not be read. Check the document is genuine.',
  );
  return { accept: true, verified: false, domain, reviewNotes: notes };
}

export type InboundStatus = 'processed' | 'no_attachment' | 'rejected' | 'failed';

/**
 * Outcome of one delivery. A temporary failure (scanner/storage down) is 'failed' and answered 503
 * so the relay retries; attachments already imported are idempotent on their content hash, so a
 * retry never creates a second statement. After MAX_INBOUND_ATTEMPTS it is answered 200 (stop
 * retrying) and left 'failed' for the daily monitoring job to report.
 */
export function inboundOutcome(input: {
  attachments: number;
  imported: number;
  transientFailures: number;
  attempts: number;
}): { status: InboundStatus; httpStatus: number; retry: boolean } {
  if (input.attachments === 0) return { status: 'no_attachment', httpStatus: 200, retry: false };
  if (input.transientFailures > 0) {
    const retry = input.attempts < MAX_INBOUND_ATTEMPTS;
    return { status: 'failed', httpStatus: retry ? 503 : 200, retry };
  }
  if (input.imported > 0) return { status: 'processed', httpStatus: 201, retry: false };
  return { status: 'rejected', httpStatus: 200, retry: false };
}
