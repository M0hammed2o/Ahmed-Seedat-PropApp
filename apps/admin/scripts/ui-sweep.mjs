#!/usr/bin/env node
// Local UI sweep (desktop / tablet / phone): every main dashboard page and key property tabs, with
// synthetic data seeded through the app's own API. Reports console errors, 5xx responses, error
// boundaries, horizontal overflow and basic accessibility problems (images without alt, unnamed
// buttons/links, unlabelled form fields, duplicate ids). LOCAL ONLY (loopback BASE and SUPABASE_URL).
//
//   BASE=http://127.0.0.1:3107 SUPABASE_URL=http://127.0.0.1:55321 SUPABASE_SERVICE_ROLE_KEY=... \
//   OUT=<dir> node scripts/ui-sweep.mjs
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';

const BASE = process.env.BASE || 'http://127.0.0.1:3107';
const SB = process.env.SUPABASE_URL || 'http://127.0.0.1:55321';
const SK = process.env.SUPABASE_SERVICE_ROLE_KEY;
const OUT = process.env.OUT || '.';
const loopback = (u) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
if (!loopback(BASE) || !loopback(SB) || !SK) {
  console.error('Local only: loopback BASE/SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY required.');
  process.exit(2);
}
const H = {
  apikey: SK,
  Authorization: `Bearer ${SK}`,
  'Content-Type': 'application/json',
  Prefer: 'return=representation',
};
async function rest(path, body, method = 'POST') {
  const r = await fetch(`${SB}/rest/v1/${path}`, {
    method,
    headers: H,
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${path} ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
}

// Runs in the page: basic accessibility checks (not a full WCAG audit).
const A11Y = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const name = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim()
    || (el.getAttribute('aria-labelledby') ? 'labelledby' : '')
    || (el.querySelector('img[alt]:not([alt=""]), svg[aria-label], [aria-label]') ? 'inner' : '');
  const out = { imgNoAlt: [], unnamedButtons: [], unnamedLinks: [], unlabelledFields: [], duplicateIds: [], lang: document.documentElement.lang || null };
  document.querySelectorAll('img').forEach((i) => { if (vis(i) && !i.hasAttribute('alt')) out.imgNoAlt.push(i.src.slice(-60)); });
  document.querySelectorAll('button, [role=button]').forEach((b) => { if (vis(b) && !name(b)) out.unnamedButtons.push(b.outerHTML.slice(0, 120)); });
  document.querySelectorAll('a[href]').forEach((a) => { if (vis(a) && !name(a)) out.unnamedLinks.push(a.getAttribute('href')); });
  document.querySelectorAll('input:not([type=hidden]), select, textarea').forEach((f) => {
    if (!vis(f)) return;
    const labelled = f.getAttribute('aria-label') || f.getAttribute('aria-labelledby') || f.closest('label')
      || (f.id && document.querySelector('label[for="' + f.id + '"]')) || f.getAttribute('placeholder') || f.getAttribute('title');
    if (!labelled) out.unlabelledFields.push(f.outerHTML.slice(0, 120));
  });
  const seen = {};
  document.querySelectorAll('[id]').forEach((e) => { seen[e.id] = (seen[e.id] || 0) + 1; });
  out.duplicateIds = Object.entries(seen).filter(([, n]) => n > 1).map(([id]) => id).slice(0, 10);
  return out;
})()`;

(async () => {
  const stamp = crypto.randomUUID().slice(0, 6);
  const email = `ui-sweep-${stamp}@test.propertyvault.example`;
  const password = 'SweepPassw0rd!23';
  const u = await fetch(`${SB}/auth/v1/admin/users`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  if (!u.ok) throw new Error('user ' + (await u.text()));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ baseURL: BASE });
  const api = ctx.request;
  const O = { headers: { Origin: BASE } };
  const ok = async (res, label) => {
    if (!res.ok()) throw new Error(`${label} ${res.status()} ${await res.text()}`);
    return res;
  };
  await ok(await api.post('/api/v1/auth/signin', { ...O, data: { email, password } }), 'signin');
  await ok(await api.post('/api/v1/legal-consent', O), 'consent');
  await ok(
    await api.post('/api/v1/profile/complete', {
      ...O,
      data: { firstName: 'Sweep', lastName: 'Manager', phone: '0821234567' },
    }),
    'profile',
  );
  const orgId = (
    await (
      await ok(
        await api.post('/api/v1/organizations', {
          ...O,
          data: { legalName: `UI Sweep ${stamp}`, orgType: 'agency' },
        }),
        'org',
      )
    ).json()
  ).id;
  await rest('rpc/activate_trial_after_payment', { p_org_id: orgId });
  await rest(`organizations?id=eq.${orgId}`, { utilities_enabled: true }, 'PATCH');
  const [prop] = await rest('properties', {
    org_id: orgId,
    nickname: 'Sweep House',
    address_line1: '9 Test Rd',
    city: 'Durban',
    country: 'ZA',
    property_type: 'house',
  });
  const [unit] = await rest('units', {
    org_id: orgId,
    property_id: prop.id,
    unit_label: 'Unit 1',
    status: 'occupied',
  });
  const [tenant] = await rest('tenants', {
    org_id: orgId,
    full_name: 'Sweep Tenant',
    status: 'active',
    phone: '+27820000099',
  });
  const [lease] = await rest('leases', {
    org_id: orgId,
    unit_id: unit.id,
    start_date: '2026-01-01',
    rent_amount: 6500,
    deposit_amount: 6500,
    status: 'active',
    source: 'manual',
  });
  await rest('lease_tenants', { lease_id: lease.id, tenant_id: tenant.id, is_primary: true });
  await rest('maintenance_tickets', {
    org_id: orgId,
    property_id: prop.id,
    unit_id: unit.id,
    title: 'Geyser leaking',
    description: 'Water under the geyser',
    status: 'open',
    priority: 'high',
  }).catch(() => null);
  await api.post(`/api/v1/properties/${prop.id}/municipal-accounts`, {
    ...O,
    data: {
      municipalityCode: 'ethekwini',
      municipalityName: 'eThekwini',
      accountNumber: '5001112233',
    },
  });

  const pages = [
    '/dashboard',
    '/properties',
    `/properties/${prop.id}`,
    `/properties/${prop.id}?tab=Utilities`,
    '/units',
    '/tenants',
    `/tenants/${tenant.id}`,
    '/leases',
    `/leases/${lease.id}`,
    '/maintenance',
    '/inspections',
    '/utilities',
    '/conversations',
    '/accounting',
    '/budget',
    '/owners',
    '/documents',
    '/announcements',
    '/notifications',
    '/reports',
    '/organization/settings',
    '/settings',
  ];
  const viewports = [
    ['desktop', { width: 1280, height: 800 }],
    ['tablet', { width: 768, height: 1024 }],
    ['phone', { width: 390, height: 844 }],
  ];
  const results = [];
  for (const [label, viewport] of viewports) {
    const page = await ctx.newPage();
    await page.setViewportSize(viewport);
    let current = '';
    const consoleErrors = [];
    const serverErrors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(`${current}: ${m.text().slice(0, 160)}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 500)
        serverErrors.push(`${current}: ${r.status()} ${r.url().slice(0, 120)}`);
    });
    for (const path of pages) {
      current = path;
      const res = await page
        .goto(path, { waitUntil: 'networkidle', timeout: 180000 })
        .catch((e) => ({ error: e.message }));
      const status = res && 'status' in res ? res.status() : String(res?.error ?? 'no response');
      const text = await page
        .locator('body')
        .innerText()
        .catch(() => '');
      const a11y = await page.evaluate(A11Y).catch(() => null);
      const overflow = await page
        .evaluate('document.documentElement.scrollWidth - window.innerWidth')
        .catch(() => null);
      const shot = `${OUT}/${label}${path.replace(/[^a-z0-9]+/gi, '_')}.png`;
      await page.screenshot({ path: shot, fullPage: false }).catch(() => null);
      results.push({
        viewport: label,
        path: path
          .replace(prop.id, ':property')
          .replace(tenant.id, ':tenant')
          .replace(lease.id, ':lease'),
        status,
        url: page.url().replace(BASE, ''),
        errorBoundary: /something went wrong|application error|unhandled runtime error/i.test(text),
        notFound: /404|page not found|could not be found/i.test(text.slice(0, 400)),
        overflowPx: overflow,
        a11y: a11y && {
          imgNoAlt: a11y.imgNoAlt.length,
          unnamedButtons: a11y.unnamedButtons.length,
          unnamedLinks: a11y.unnamedLinks.length,
          unlabelledFields: a11y.unlabelledFields.length,
          duplicateIds: a11y.duplicateIds,
          lang: a11y.lang,
          samples: [
            ...a11y.unnamedButtons.slice(0, 2),
            ...a11y.unlabelledFields.slice(0, 2),
            ...a11y.unnamedLinks.slice(0, 2),
          ],
        },
      });
    }
    results.push({
      viewport: label,
      consoleErrors: consoleErrors.slice(0, 30),
      serverErrors: serverErrors.slice(0, 30),
    });
    await page.close();
  }
  await browser.close();
  process.stdout.write(`${JSON.stringify(results, null, 1)}\n`);
})().catch((e) => {
  console.error('UI SWEEP FAILED', e.message);
  process.exit(1);
});
