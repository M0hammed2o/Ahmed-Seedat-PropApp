// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The embeddable widget for a cemetery's existing website (public/embed/cemetery-widget.js). Fictional data only.
// Vitest runs from apps/admin (jsdom has no file: import.meta.url).
const SOURCE = readFileSync(join(process.cwd(), 'public/embed/cemetery-widget.js'), 'utf8');
const KEY = '0123456789abcdef0123456789abcdef0123';
const APP = 'https://app.example.test';

function catalogue(over: Record<string, unknown> = {}) {
  return {
    cemeteries: [
      {
        id: '11111111-1111-1111-1111-111111111111',
        name: 'Fictional Park',
        packages: [
          {
            code: 'P1',
            name: '<img src=x onerror=alert(1)>',
            description: 'Fictional',
            total: 12500,
            vat_included: true,
          },
        ],
        sections: [{ code: 'A', name: 'Section A', available: 7 }],
      },
    ],
    accepts_enquiries: true,
    accepts_reservation_requests: false,
    consent_text: 'Fictional consent wording: you may contact me about my enquiry.',
    portal_enabled: true,
    ...over,
  };
}

async function load(data: unknown, attrs: Record<string, string> = {}) {
  document.body.innerHTML = '<div id="cemetery-widget"></div>';
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.includes('/catalogue')) return new Response(JSON.stringify(data), { status: 200 });
    return new Response(JSON.stringify({ reference: 'ENQ-1', received: true }), { status: 201 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const script = document.createElement('script');
  script.setAttribute('src', `${APP}/embed/cemetery-widget.js`);
  script.setAttribute('data-key', attrs.key ?? KEY);
  if (attrs.show) script.setAttribute('data-show', attrs.show);
  Object.defineProperty(document, 'currentScript', { configurable: true, get: () => script });
  new Function(SOURCE)();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('cemetery website widget', () => {
  it('shows published prices and availability as text, never as HTML', async () => {
    const calls = await load(catalogue());
    expect(calls[0]!.url).toBe(`${APP}/api/v1/public/cemetery/catalogue?key=${KEY}`);
    expect(calls[0]!.init?.credentials).toBe('omit');
    const root = document.querySelector('.cw')!;
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('R 12');
    expect(root.textContent).toContain('Section A');
    expect(root.textContent).toContain('7');
    const portal = root.querySelector('a')!;
    expect(portal.getAttribute('href')).toBe(`${APP}/c/${KEY}/portal`);
  });

  it('shows nothing the cemetery has not published', async () => {
    await load(
      catalogue({
        cemeteries: [{ id: 'x', name: 'Fictional Park', packages: null, sections: null }],
        accepts_enquiries: false,
        consent_text: null,
        portal_enabled: false,
      }),
    );
    const root = document.querySelector('.cw')!;
    expect(root.querySelector('table')).toBeNull();
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector('a')).toBeNull();
  });

  it('does nothing with an invalid key', async () => {
    const calls = await load(catalogue(), { key: 'not-a-key' });
    expect(calls).toHaveLength(0);
    expect(document.querySelector('.cw')).toBeNull();
  });

  it('sends an enquiry with the published consent wording and the honeypot, without cookies', async () => {
    const calls = await load(catalogue(), { show: 'enquiry' });
    const form = document.querySelector('form')!;
    const inputs = form.querySelectorAll('input');
    (form.querySelector('input[autocomplete="name"]') as HTMLInputElement).value =
      'Fictional Person';
    (form.querySelector('input[autocomplete="tel"]') as HTMLInputElement).value = '082 000 0001';
    const consent = form.querySelector('#cw-consent') as HTMLInputElement;

    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(calls).toHaveLength(1); // consent not given: nothing sent
    expect(form.textContent).toContain('Tick the box');

    consent.checked = true;
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe(`${APP}/api/v1/public/cemetery/enquiries`);
    expect(calls[1]!.init?.credentials).toBe('omit');
    const body = JSON.parse(String(calls[1]!.init?.body));
    expect(body).toMatchObject({
      key: KEY,
      kind: 'enquiry',
      fullName: 'Fictional Person',
      phone: '082 000 0001',
      consent: true,
      consentText: 'Fictional consent wording: you may contact me about my enquiry.',
      website: '',
      cemeteryId: '11111111-1111-1111-1111-111111111111',
    });
    expect(inputs.length).toBeGreaterThan(3);
    expect(form.textContent).toContain('ENQ-1');
  });
});
