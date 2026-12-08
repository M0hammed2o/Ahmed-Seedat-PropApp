import { createHmac, timingSafeEqual } from 'node:crypto';

// Webhook signature checks for cemetery channels. Pure functions (unit tested). Both FAIL CLOSED: no secret
// configured → not verified.

/** Meta webhooks: header "X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body with the app secret>". */
export function verifyMetaSignature(
  rawBody: string,
  header: string | null,
  appSecret: string | undefined,
): boolean {
  if (!appSecret || !header || !header.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex');
  const given = header.slice(7);
  if (given.length !== expected.length || !/^[0-9a-f]+$/i.test(given)) return false;
  return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
}

/** Generic SMS relay: header "x-cemetery-signature: <hex HMAC-SHA256 of the raw body>". */
export function verifyRelaySignature(
  rawBody: string,
  header: string | null,
  secret: string | undefined,
): boolean {
  if (!secret || !header || !/^[0-9a-f]{64}$/i.test(header)) return false;
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return timingSafeEqual(Buffer.from(header.toLowerCase(), 'hex'), Buffer.from(expected, 'hex'));
}
