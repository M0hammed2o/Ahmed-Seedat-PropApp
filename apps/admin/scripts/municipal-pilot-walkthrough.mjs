#!/usr/bin/env node
// Municipal reconciliation pilot rehearsal (docs/MUNICIPAL_PILOT_SCRIPT.md): the ten pilot steps with
// SYNTHETIC data, through the app's own API as signed-in users, plus screenshots at desktop and phone
// widths. LOCAL ONLY: refuses to run unless BASE and SUPABASE_URL are loopback addresses. Nothing is
// sent: RESEND_* must be unset on the server, and the dispute is recorded as a manual submission.
//
//   BASE=http://127.0.0.1:3107 SUPABASE_URL=http://127.0.0.1:55321 SUPABASE_SERVICE_ROLE_KEY=... \
//   OUT=<screenshot dir> node scripts/municipal-pilot-walkthrough.mjs
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';

const BASE = process.env.BASE || 'http://127.0.0.1:3107';
const SB = process.env.SUPABASE_URL || 'http://127.0.0.1:55321';
const SK = process.env.SUPABASE_SERVICE_ROLE_KEY;
const OUT = process.env.OUT || '.';
const loopback = (u) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
if (!loopback(BASE) || !loopback(SB) || !SK) {
  console.error(
    'Local only: BASE and SUPABASE_URL must be loopback, and SUPABASE_SERVICE_ROLE_KEY set.',
  );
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
async function adminUser(email, password) {
  const r = await fetch(`${SB}/auth/v1/admin/users`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  if (!r.ok) throw new Error('user ' + (await r.text()));
  return (await r.json()).id;
}

(async () => {
  const steps = [];
  const step = (n, name, result) => steps.push({ step: n, name, ...result });
  const stamp = crypto.randomUUID().slice(0, 6);
  const password = 'PilotPassw0rd!23';
  const ownerEmail = `pilot-manager-${stamp}@test.propertyvault.example`;
  const acctEmail = `pilot-accountant-${stamp}@test.propertyvault.example`;
  await adminUser(ownerEmail, password);
  const accountantId = await adminUser(acctEmail, password);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ baseURL: BASE });
  const api = ctx.request;
  const O = { headers: { Origin: BASE } };
  const ok = async (res, label) => {
    if (!res.ok()) throw new Error(`${label} ${res.status()} ${await res.text()}`);
    return res;
  };
  const json = async (res, label) => (await ok(res, label)).json();
  await ok(
    await api.post('/api/v1/auth/signin', { ...O, data: { email: ownerEmail, password } }),
    'signin',
  );
  await ok(await api.post('/api/v1/legal-consent', O), 'consent');
  await ok(
    await api.post('/api/v1/profile/complete', {
      ...O,
      data: { firstName: 'Pilot', lastName: 'Manager', phone: '0821234567' },
    }),
    'profile',
  );
  const orgId = (
    await json(
      await api.post('/api/v1/organizations', {
        ...O,
        data: { legalName: `Pilot Muni ${stamp}`, orgType: 'agency' },
      }),
      'org',
    )
  ).id;
  await rest('rpc/activate_trial_after_payment', { p_org_id: orgId });
  await rest(`organizations?id=eq.${orgId}`, { utilities_enabled: true }, 'PATCH');
  await rest('organization_members', {
    org_id: orgId,
    user_id: accountantId,
    role: 'accountant',
    status: 'active',
    joined_at: new Date().toISOString(),
  });

  // 1. Property and municipal account
  const [prop] = await rest('properties', {
    org_id: orgId,
    nickname: 'Pilot House',
    address_line1: '7 Meter Rd',
    city: 'Durban',
    country: 'ZA',
    property_type: 'house',
  });
  const acc = await json(
    await api.post(`/api/v1/properties/${prop.id}/municipal-accounts`, {
      ...O,
      data: {
        municipalityCode: 'ethekwini',
        municipalityName: 'eThekwini',
        accountNumber: '5009998877',
        accountHolder: 'Pilot Owner',
        responsibility: 'shared',
      },
    }),
    'account',
  );
  const listed = await json(
    await api.get(`/api/v1/properties/${prop.id}/municipal-accounts`),
    'list',
  );
  const masked = listed.accounts?.[0]?.accountNumberMasked ?? null;
  step(1, 'Add property and municipal account', {
    accountMasked: masked,
    fullNumberReturned: JSON.stringify(listed).includes('5009998877'),
    ok: masked === '•••• 8877' && !JSON.stringify(listed).includes('5009998877'),
  });

  // 2-4. Import, review, confirm statement 1
  const add = async (data) =>
    (
      await json(
        await api.post(`/api/v1/municipal-accounts/${acc.id}/statements`, { ...O, data }),
        'statement',
      )
    ).statementId;
  const s1 = await add({
    format: 'manual',
    statementDate: '2026-09-28',
    periodStart: '2026-08-25',
    periodEnd: '2026-09-25',
    openingBalance: '850.00',
    closingBalance: '-1150.00',
    lines: [
      {
        lineType: 'charge',
        service: 'water',
        description: 'Water consumption',
        amount: '600.00',
        quantity: 20,
        unit: 'kL',
        rate: 30,
      },
      {
        lineType: 'fixed_charge',
        service: 'refuse',
        description: 'Refuse removal',
        amount: '250.00',
      },
      {
        lineType: 'payment',
        service: 'other',
        description: 'Payment received',
        amount: '-2850.00',
        lineDate: '2026-09-05',
      },
    ],
  });
  const before = await json(await api.get(`/api/v1/municipal-statements/${s1}`), 'statement get');
  step(2, 'Import a statement', {
    status: before.statement.status,
    ok: before.statement.status === 'needs_review',
  });
  await ok(
    await api.patch(`/api/v1/municipal-statements/${s1}`, {
      ...O,
      data: {
        statementDate: '2026-09-28',
        periodStart: '2026-08-25',
        periodEnd: '2026-09-25',
        openingBalance: '850.00',
        closingBalance: '-1150.00',
        lines: before.lines.map((l) => ({
          lineType: l.line_type,
          service: l.service,
          description: l.description,
          amount: String(l.amount),
          quantity: l.quantity === null ? null : Number(l.quantity),
          unit: l.unit,
          rate: l.rate === null ? null : Number(l.rate),
          tariffCode: l.line_type === 'charge' ? 'W-DOM' : null,
          lineDate: l.line_date,
        })),
      },
    }),
    'review save',
  );
  const reviewed = await json(
    await api.get(`/api/v1/municipal-statements/${s1}`),
    'statement get 2',
  );
  step(3, 'Review extracted information', {
    tariffCodeKept: reviewed.lines.some((l) => l.tariff_code === 'W-DOM'),
    ok: reviewed.lines.some((l) => l.tariff_code === 'W-DOM'),
  });
  const c1 = await json(
    await api.post(`/api/v1/municipal-statements/${s1}`, { ...O, data: { action: 'confirm' } }),
    'confirm1',
  );
  step(4, 'Confirm the statement', { reconciliation: c1.reconciliation, ok: c1.ok === true });

  // 5. Second statement (credit lost, duplicate refuse) and a payment not shown
  const s2 = await add({
    format: 'manual',
    statementDate: '2026-10-28',
    periodStart: '2026-09-25',
    periodEnd: '2026-10-25',
    openingBalance: '0.00',
    closingBalance: '1100.00',
    lines: [
      {
        lineType: 'charge',
        service: 'water',
        description: 'Water consumption',
        amount: '600.00',
        quantity: 20,
        unit: 'kL',
        rate: 30,
      },
      {
        lineType: 'fixed_charge',
        service: 'refuse',
        description: 'Refuse removal',
        amount: '250.00',
      },
      {
        lineType: 'fixed_charge',
        service: 'refuse',
        description: 'Refuse removal',
        amount: '250.00',
      },
    ],
  });
  await ok(
    await api.post(`/api/v1/municipal-accounts/${acc.id}/payments`, {
      ...O,
      data: { paidOn: '2026-10-08', amount: '500.00', reference: 'EFT-778' },
    }),
    'payment',
  );
  await ok(
    await api.post(`/api/v1/municipal-statements/${s2}`, { ...O, data: { action: 'confirm' } }),
    'confirm2',
  );
  const detail = await json(await api.get(`/api/v1/municipal-accounts/${acc.id}`), 'detail');
  const found = detail.findings.map(
    (f) => `${f.finding_type}:${f.classification}:${f.amount}:${f.status}`,
  );
  const has = (t) => detail.findings.some((f) => f.finding_type === t);
  step(5, 'Detect a credit or discrepancy', {
    findings: found,
    ok: has('credit_not_carried_forward') && has('duplicate_charge') && has('payment_missing'),
  });

  // 6. Supporting calculation
  const carry = detail.findings.find((f) => f.finding_type === 'credit_not_carried_forward');
  step(6, 'Review supporting calculations', {
    calculation: carry?.calculation ?? null,
    ok: Boolean(carry?.calculation?.creditLostCents),
  });

  // 7. Manager assistant (deterministic municipal intents; no model call needed for these)
  const conv = await json(
    await api.post('/api/v1/ai/conversations', { ...O, data: { orgId } }),
    'conversation',
  );
  const ask = async (text) =>
    (
      await json(
        await api.post(`/api/v1/ai/conversations/${conv.id ?? conv.conversation?.id}/messages`, {
          ...O,
          data: { text },
        }),
        'ask',
      )
    ).message.content;
  const a1 = await ask('Do I have any municipal credit?');
  const a2 = await ask('Which payments did the municipality not allocate?');
  const a3 = await ask('Was my municipal credit carried forward?');
  // After statement 2 the account OWES R1,100: the assistant must not call anything credit, must keep
  // the R500 as "not yet confirmed", and must report the lost R1,150 under carried-forward.
  step(7, 'Ask the manager AI assistant', {
    credit: a1.slice(0, 300),
    unallocated: a2.slice(0, 300),
    carriedForward: a3.slice(0, 300),
    ok:
      /No confirmed municipal credit/.test(a1) &&
      /Not yet confirmed/.test(a1) &&
      /R500/.test(a2) &&
      /1 150/.test(a3),
  });

  // 8. Dispute draft
  const pick = detail.findings
    .filter((f) => ['credit_not_carried_forward', 'duplicate_charge'].includes(f.finding_type))
    .map((f) => f.id);
  const draft = await json(
    await api.post(`/api/v1/municipal-accounts/${acc.id}/disputes`, {
      ...O,
      data: { findingIds: pick },
    }),
    'dispute',
  );
  const disputeId = draft.id ?? draft.dispute?.id;
  const d0 = await json(await api.get(`/api/v1/municipal-disputes/${disputeId}`), 'dispute get');
  step(8, 'Prepare a municipal dispute', {
    status: d0.dispute?.status ?? d0.status,
    ok: (d0.dispute?.status ?? d0.status) === 'draft',
  });

  // 9. Approval: accountant refused, manager approves
  const actx = await browser.newContext({ baseURL: BASE });
  await ok(
    await actx.request.post('/api/v1/auth/signin', { ...O, data: { email: acctEmail, password } }),
    'acct signin',
  );
  await actx.request.post('/api/v1/legal-consent', O);
  const denied = await actx.request.post(`/api/v1/municipal-disputes/${disputeId}`, {
    ...O,
    data: { to: 'approved' },
  });
  const approved = await api.post(`/api/v1/municipal-disputes/${disputeId}`, {
    ...O,
    data: { to: 'approved' },
  });
  step(9, 'Approve the draft', {
    accountantStatus: denied.status(),
    managerStatus: approved.status(),
    ok: !denied.ok() && approved.ok(),
  });

  // 10. Track: manual submission; an acknowledgement without a municipal reference is refused
  const sub = await api.post(`/api/v1/municipal-disputes/${disputeId}`, {
    ...O,
    data: { to: 'submitted', channel: 'manual' },
  });
  const ackNoRef = await api.post(`/api/v1/municipal-disputes/${disputeId}`, {
    ...O,
    data: { to: 'acknowledged' },
  });
  step(10, 'Track the result without inventing a response', {
    submitted: sub.status(),
    acknowledgementWithoutReference: ackNoRef.status(),
    ok: sub.ok() && !ackNoRef.ok(),
  });

  // Screens
  const consoleErrors = [];
  const serverErrors = [];
  const screens = [];
  for (const [label, viewport] of [
    ['desktop', { width: 1280, height: 800 }],
    ['phone', { width: 390, height: 844 }],
  ]) {
    const page = await ctx.newPage();
    await page.setViewportSize(viewport);
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(`${label}: ${m.text().slice(0, 200)}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 500) serverErrors.push(`${label}: ${r.status()} ${r.url()}`);
    });
    await page.goto(`/properties/${prop.id}?tab=Utilities`, {
      waitUntil: 'networkidle',
      timeout: 240000,
    });
    await page.getByText('Municipal accounts & reconciliation').waitFor({ timeout: 120000 });
    const sec = page.locator('#municipal-reconciliation');
    await sec.scrollIntoViewIfNeeded();
    await page.getByText('Confirmed credit', { exact: true }).first().waitFor({ timeout: 60000 });
    const text = await sec.innerText();
    await page.screenshot({ path: `${OUT}/${label}-findings.png`, fullPage: true });
    await sec.screenshot({ path: `${OUT}/${label}-findings-section.png` });
    for (const tab of ['Statements', 'Payments', 'Credit history', 'Disputes (1)', 'Settings']) {
      await sec.getByRole('button', { name: tab, exact: true }).click();
      await page.waitForTimeout(1000);
      await page.screenshot({
        path: `${OUT}/${label}-${tab.split(' ')[0].toLowerCase()}.png`,
        fullPage: true,
      });
      await sec.screenshot({
        path: `${OUT}/${label}-${tab.split(' ')[0].toLowerCase()}-section.png`,
      });
    }
    const settingsText = await sec.innerText();
    screens.push({
      label,
      overflowPx: await page.evaluate(
        'document.documentElement.scrollWidth - window.innerWidth', // evaluated in the browser
      ),
      maskedShown: text.includes('•••• 8877'),
      fullNumberInPage: (await page.content()).includes('5009998877'),
      outstandingShown: /Outstanding/.test(text),
      integrationsShown:
        /Integrations and automation/.test(settingsText) &&
        /No municipality API is integrated/.test(settingsText),
    });
    await page.close();
  }
  await browser.close();
  process.stdout.write(
    `${JSON.stringify({ steps, screens, consoleErrors, serverErrors, allStepsOk: steps.every((s) => s.ok) }, null, 2)}
`,
  );
  if (!steps.every((s) => s.ok)) process.exit(1);
})().catch((e) => {
  console.error('PILOT WALKTHROUGH FAILED', e.message);
  process.exit(1);
});
