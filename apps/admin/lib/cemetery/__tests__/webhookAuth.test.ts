import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyMetaSignature, verifyRelaySignature } from '@/lib/cemetery/messaging/webhookAuth';

const body = '{"entry":[]}';
const sign = (secret: string) => createHmac('sha256', secret).update(body).digest('hex');

describe('verifyMetaSignature', () => {
  it('accepts the correct sha256= signature', () => {
    expect(verifyMetaSignature(body, `sha256=${sign('app-secret')}`, 'app-secret')).toBe(true);
  });
  it('refuses a wrong secret, a tampered body, a missing header and a missing secret (fails closed)', () => {
    expect(verifyMetaSignature(body, `sha256=${sign('other')}`, 'app-secret')).toBe(false);
    expect(verifyMetaSignature(`${body} `, `sha256=${sign('app-secret')}`, 'app-secret')).toBe(
      false,
    );
    expect(verifyMetaSignature(body, null, 'app-secret')).toBe(false);
    expect(verifyMetaSignature(body, `sha256=${sign('app-secret')}`, undefined)).toBe(false);
    expect(verifyMetaSignature(body, 'sha256=zz', 'app-secret')).toBe(false);
  });
});

describe('verifyRelaySignature', () => {
  it('accepts the correct signature and refuses everything else', () => {
    expect(verifyRelaySignature(body, sign('relay'), 'relay')).toBe(true);
    expect(verifyRelaySignature(body, sign('relay').toUpperCase(), 'relay')).toBe(true);
    expect(verifyRelaySignature(body, sign('x'), 'relay')).toBe(false);
    expect(verifyRelaySignature(body, 'short', 'relay')).toBe(false);
    expect(verifyRelaySignature(body, sign('relay'), '')).toBe(false);
  });
});
