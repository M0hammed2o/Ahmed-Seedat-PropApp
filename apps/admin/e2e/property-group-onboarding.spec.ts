import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page, type Browser } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { BASE_URL } from '../playwright.config';
import {
  setUpOrg,
  createProperty,
  createUnit,
  signIn,
  COLD_ROUTE_MS,
} from './fixtures/orgWorkflow';
import { createConfirmedTestUser } from './fixtures/testUser';
import { completeLegalConsentAndProfile } from './fixtures/onboarding';
import { fictionalSchedule } from '../lib/rentalScheduleImport/__tests__/fixtures';

// Property-group onboarding through the real UI at desktop, tablet and phone widths (2026-12-06):
// ownership entities, an existing tenant recorded without a signed lease across two units, an occupied
// unit with open maintenance, billing set up without a signed lease, electricity and water invoiced,
// a fictional rental schedule imported, reconciled, committed, confirmed and reverted, an opening-
// balance cutover prepared, approved, posted and reversed, the ownership filters on the dashboard,
// and a second member limited to one property who must not see the other property's records or get
// them from the assistant. Fictional data only.
//
// Created through API fixtures (each has its own UI spec): the user and organisation
// (signup-and-onboarding.spec.ts), properties and units (property-unit-lifecycle-workflow.spec.ts),
// the restricted member's membership row. Everything else is driven through the browser.
//
// Every page is watched for uncaught errors, console errors (including hydration mismatches) and
// server errors; horizontal overflow is checked at each width. Screenshots go to E2E_SHOT_DIR.

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'phone', width: 390, height: 844 },
] as const;

const SHOT_DIR = process.env.E2E_SHOT_DIR ?? path.join('test-results', 'property-group-shots');
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const REST = 'http://127.0.0.1:54321/rest/v1';

/** A <select> wrapped in its <label>: the accessible name starts with the label text, then the options. */
const combo = (page: Page, label: string) =>
  page.getByRole('combobox', { name: new RegExp('^' + label.split('?').join('\\?')) }).first();

function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // A deliberate 4xx (for example a permission check) is logged by the browser as a failed
    // resource; those responses are asserted where they are expected, so only real errors count.
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(text)) return;
    problems.push(`console: ${text.slice(0, 300)}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
  });
  return problems;
}

async function shot(page: Page, vp: string, name: string) {
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, `${vp}-${name}.png`), fullPage: true });
}

async function noHorizontalOverflow(page: Page, where: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, `${where}: page scrolls sideways`).toBeLessThanOrEqual(1);
}

/** Automated accessibility check (axe-core, WCAG 2.1 A/AA) of the page's main content. Serious and
 *  critical violations are recorded as problems, which fail the journey. */
async function accessible(page: Page, where: string, problems: string[]) {
  const result = await new AxeBuilder({ page })
    .include('main')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  for (const v of result.violations) {
    if (v.impact !== 'serious' && v.impact !== 'critical') continue;
    const targets = v.nodes
      .slice(0, 3)
      .map(
        (node) =>
          `${node.target.join(' ')} [${(node.failureSummary ?? '').replace(/\s+/g, ' ').slice(0, 160)}]`,
      )
      .join(' | ');
    problems.push(
      `a11y ${where}: ${v.id} (${v.impact}, ${v.nodes.length}x) ${v.help} -- ${targets}`,
    );
  }
}

async function settle(page: Page) {
  await page.waitForLoadState('networkidle');
  // The onboarding walkthrough card can appear after load and covers the bottom-right of the page
  // (it intercepted the cutover "Add line" button in a run); give it a moment, then skip it.
  const skip = page.getByRole('button', { name: 'Skip tour', exact: true }).first();
  if (
    await skip.waitFor({ state: 'visible', timeout: 2_000 }).then(
      () => true,
      () => false,
    )
  ) {
    await skip.click();
    await skip.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined);
  }
}

async function visit(page: Page, url: string) {
  await page.goto(url);
  await settle(page);
}

async function addOwner(
  page: Page,
  propertyId: string,
  owners: Array<{ type: 'Individual' | 'Company' | 'Trust'; name: string; pct: string }>,
) {
  await visit(page, `/properties/${propertyId}`);
  await page.getByRole('button', { name: 'Ownership' }).click();
  for (const o of owners) {
    await page.getByRole('button', { name: 'Create new owner' }).click();
    await page.getByLabel('Owner type').selectOption({ label: o.type });
    await page.getByLabel('Name', { exact: true }).fill(o.name);
    await page.getByLabel('Ownership percentage').fill(o.pct);
    await page.getByRole('button', { name: 'Add owner' }).click();
    await expect(page.getByText(o.name, { exact: true })).toBeVisible({ timeout: COLD_ROUTE_MS });
  }
  await expect(page.getByText('Total: 100%')).toBeVisible();
}

async function serviceInsert(table: string, row: Record<string, unknown>) {
  const res = await fetch(`${REST}/${table}`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`${table} insert failed: ${res.status} ${await res.text()}`);
}

async function ask(page: Page, orgId: string, text: string): Promise<string> {
  const conv = await page.request.post('/api/v1/ai/conversations', {
    headers: { Origin: BASE_URL },
    data: { orgId },
  });
  expect(conv.ok(), `conversation: ${conv.status()}`).toBe(true);
  const { conversation } = await conv.json();
  const res = await page.request.post(`/api/v1/ai/conversations/${conversation.id}/messages`, {
    headers: { Origin: BASE_URL },
    data: { text },
  });
  expect(res.ok(), `message: ${res.status()}`).toBe(true);
  const body = await res.json();
  return JSON.stringify(body);
}

function isoDay(offsetDays = 0) {
  const d = new Date(Date.now() + 2 * 3600_000 + offsetDays * 86_400_000); // SAST
  return d.toISOString().slice(0, 10);
}

const dialogReply: { text: string | undefined } = { text: undefined };

interface Journey {
  orgId: string;
  harbour: string;
  ridge: string;
  units: { a1: string; a2: string; a3: string; b1: string };
  occupantName: string;
}

async function adminJourney(page: Page, vp: string, problems: string[]): Promise<Journey> {
  // One persistent handler: confirm() is accepted; prompt() gets dialogReply.text (set before the click).
  page.on('dialog', (d) => void d.accept(dialogReply.text ?? undefined).catch(() => undefined));
  const { user, orgId } = await setUpOrg(page.request, `pg-${vp}`);

  // 1. Sign in through the login form (the fixture's API session is cleared first).
  await page.context().clearCookies();
  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(user.password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: COLD_ROUTE_MS });

  // 4-5. Two properties with units (fixtures).
  const harbour = await createProperty(page.request, orgId, `Harbour Centre ${vp}`);
  const ridge = await createProperty(page.request, orgId, `Ridge Flats ${vp}`);
  const units = {
    a1: await createUnit(page.request, harbour, 'A1'),
    a2: await createUnit(page.request, harbour, 'A2'),
    a3: await createUnit(page.request, harbour, 'A3'),
    b1: await createUnit(page.request, ridge, 'B1'),
  };

  // 3. Ownership entities: a company owns Harbour; a trust and an individual share Ridge.
  await addOwner(page, harbour, [
    { type: 'Company', name: `Harbour Holdings (Pty) Ltd ${vp}`, pct: '100' },
  ]);
  await addOwner(page, ridge, [
    { type: 'Trust', name: `Ridge Family Trust ${vp}`, pct: '50' },
    { type: 'Individual', name: `R. Example ${vp}`, pct: '50' },
  ]);
  await noHorizontalOverflow(page, 'ownership');
  await shot(page, vp, '01-ownership');

  // 6-8. An existing tenant without a signed lease, in A1 and A2, one rent of R10,000 + 15% VAT.
  const occupantName = `Corner Bakery ${vp}`;
  await visit(page, '/tenants/new');
  await combo(page, 'Property').selectOption({ label: `Harbour Centre ${vp}` });
  await await combo(page, 'Unit').selectOption(units.a1);
  await page.getByText('Already in occupation — record it now').click();
  await page.getByLabel('A2', { exact: true }).check();
  await page.getByLabel('Agreed monthly rent, excl. VAT (R)').fill('10000');
  await combo(page, 'VAT on rent').selectOption({ index: 2 });
  await page.getByLabel('Full name').fill(occupantName);
  await noHorizontalOverflow(page, 'tenant form');
  await accessible(page, 'tenant form', problems);
  await shot(page, vp, '02-tenant-occupancy-form');
  await page.getByRole('button', { name: 'Create tenant' }).click();
  await page.waitForURL(new RegExp(`/units/${units.a1}`), { timeout: COLD_ROUTE_MS });
  await settle(page);

  // 9. Both units show occupied.
  await expect(page.getByText(occupantName).first()).toBeVisible();
  await expect(page.getByText('Occupied', { exact: true }).first()).toBeVisible();
  await visit(page, `/properties/${harbour}/units/${units.a2}`);
  await expect(page.getByText('Occupied', { exact: true }).first()).toBeVisible();

  // 10. Maintenance on an occupied unit: the unit stays occupied and shows the open ticket.
  await visit(page, `/properties/${harbour}/maintenance/new`);
  await page.getByLabel('Summary').fill('Leaking tap in the bakery');
  await combo(page, 'Where is the issue?').selectOption(units.a1);
  await page.getByRole('button', { name: 'Report issue' }).click();
  await page.waitForURL((u) => !u.pathname.endsWith('/maintenance/new'), {
    timeout: COLD_ROUTE_MS,
  });
  await visit(page, `/properties/${harbour}/units/${units.a1}`);
  await expect(page.getByTestId('unit-open-maintenance')).toHaveText(/1 open maintenance ticket/);
  await expect(page.getByText('Occupied', { exact: true }).first()).toBeVisible();
  await shot(page, vp, '03-occupied-with-maintenance');

  // 11. Billing without a signed lease, from a confirmed date; no recurring rent. Driven from the
  // keyboard: Enter opens the form and moves focus into it; Escape closes it and returns focus.
  const openBilling = page.getByRole('button', { name: 'Set up billing (no signed lease)' });
  await openBilling.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Billing starts on')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('form', { name: 'Set up billing' })).toHaveCount(0);
  await expect(openBilling).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Billing starts on')).toBeFocused();
  await page.getByLabel('Billing starts on').fill(isoDay(-5));
  await noHorizontalOverflow(page, 'billing form');
  await accessible(page, 'unit page with billing form', problems);
  await page.getByRole('button', { name: 'Set up billing', exact: true }).click();
  await page.waitForURL(/\/leases\//, { timeout: COLD_ROUTE_MS });
  await settle(page);
  await expect(page.getByText('Rental agreement · no signed lease yet')).toBeVisible();
  await expect(page.getByText('Off — rent is not invoiced automatically')).toBeVisible();
  await shot(page, vp, '04-rental-agreement');

  // 12-13. Electricity and water invoiced to the agreement.
  await visit(page, '/accounting/invoices/new');
  await combo(page, 'Property').selectOption({ label: `Harbour Centre ${vp}` });
  const unitSelect = combo(page, 'Unit');
  const unitOptions = await unitSelect.locator('option').allTextContents();
  await unitSelect.selectOption({ label: unitOptions.find((o) => o.includes('A1'))! });
  const tenantSelect = combo(page, 'Tenant');
  const tenantOptions = await tenantSelect.locator('option').allTextContents();
  await tenantSelect.selectOption({ label: tenantOptions.find((o) => o.includes(occupantName))! });
  await page.getByLabel('Due date').fill(isoDay(7));
  const lineRows = page.locator('div.items-end', { has: page.locator('input[type="number"]') });
  const fillLine = async (i: number, description: string, rate: string) => {
    const row = lineRows.nth(i);
    await row.locator('input').nth(0).fill(description);
    await row.locator('input[type="number"]').nth(0).fill('1');
    await row.locator('input[type="number"]').nth(1).fill(rate);
  };
  await fillLine(0, 'Electricity 412 kWh incl. VAT', '1234.56');
  await page.getByRole('button', { name: '+ Add line' }).click();
  await fillLine(1, 'Water 9 kl incl. VAT', '345.67');
  await noHorizontalOverflow(page, 'invoice form');
  await accessible(page, 'invoice form', problems);
  await page.getByRole('button', { name: 'Save as draft' }).click();
  await page.waitForURL(/\/accounting\/invoices\/[0-9a-f-]{36}/, { timeout: COLD_ROUTE_MS });
  await settle(page);
  await expect(page.getByText(/1[\s\u00a0,.]?580[.,]23/).first()).toBeVisible();
  const issue = page.getByRole('button', { name: 'Issue invoice' });
  dialogReply.text = undefined;
  await issue.click();
  await expect(page.getByText(/Issued/i).first()).toBeVisible({ timeout: COLD_ROUTE_MS });
  await shot(page, vp, '05-utility-invoice');

  // 14-19. Import a fictional schedule: reconcile, plan, commit, confirm one occupancy, revert.
  await visit(page, '/imports/rental-schedule');
  await page.locator('input[type="file"]').setInputFiles({
    name: `Fictional schedule ${vp}.xlsx`,
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: fictionalSchedule(),
  });
  await page.locator('input[type="month"]').fill('2026-03');
  await page.getByRole('button', { name: 'Check workbook' }).click();
  await expect(page.getByText(/2\. Reconciliation/)).toBeVisible({ timeout: COLD_ROUTE_MS });
  await expect(page.getByText(/finding|warning/i).first()).toBeVisible();
  await shot(page, vp, '06-import-reconciliation');
  await accessible(page, 'import reconciliation', problems);
  const town = page.getByLabel('Town / city');
  for (let i = 0; i < (await town.count()); i++) {
    if (!(await town.nth(i).inputValue())) await town.nth(i).fill('Example Town');
  }
  const name = page.getByLabel('Property name');
  for (let i = 0; i < (await name.count()); i++) {
    await name.nth(i).fill(`Imported Centre ${vp} ${i + 1}`);
  }
  await noHorizontalOverflow(page, 'import plan');
  await page.getByRole('button', { name: 'Commit import' }).click();
  await expect(page.getByText(/This import is committed|committed/i).first()).toBeVisible({
    timeout: COLD_ROUTE_MS,
  });
  await shot(page, vp, '07-import-committed');

  // Confirm one imported occupancy on its unit page.
  const importedProps = await (
    await page.request.get(`/api/v1/properties?filter[org_id]=${orgId}`)
  )
    .json()
    .catch(() => null);
  const importedId: string | undefined = (importedProps?.properties ?? []).find(
    (p: { nickname: string }) => p.nickname === `Imported Centre ${vp} 1`,
  )?.id;
  expect(importedId, 'imported property is listed').toBeTruthy();
  const unitsRes = await page.request.get(`/api/v1/properties/${importedId}/units`);
  expect(unitsRes.ok()).toBe(true);
  const importedUnits = ((await unitsRes.json()).units ?? []) as Array<{
    id: string;
    unitLabel: string;
  }>;
  const g1 = importedUnits.find((u) => u.unitLabel === 'G1');
  expect(g1, 'imported unit G1').toBeTruthy();
  await visit(page, `/properties/${importedId}/units/${g1!.id}`);
  const confirm = page.getByRole('button', { name: 'Confirm current occupancy' });
  if (await confirm.isVisible().catch(() => false)) {
    await confirm.click();
    await expect(page.getByText('Current occupant')).toBeVisible({ timeout: COLD_ROUTE_MS });
  }
  const confirmedUnitUrl = page.url();

  // Revert: only what nothing else uses is removed; the confirmed occupancy is kept.
  await visit(page, '/imports/rental-schedule');
  dialogReply.text = undefined;
  await page.getByRole('button', { name: 'Revert' }).first().click();
  await expect(page.getByText(/reverted/i).first()).toBeVisible({ timeout: COLD_ROUTE_MS });
  await page.goto(confirmedUnitUrl);
  await settle(page);
  await expect(
    page
      .getByText('Current occupant')
      .or(page.getByText('Occupied', { exact: true }))
      .first(),
  ).toBeVisible();

  // 20. Opening balances at a cutover date (fictional): prepare, preview, approve, post, reverse.
  await visit(page, '/accounting/cutover');
  await page.getByLabel(/Cutover date/).fill(isoDay(-1));
  await page.getByLabel('Name').fill(`Move from spreadsheet ${vp}`);
  await page.getByRole('button', { name: 'Start cutover' }).click();
  await page.waitForURL(/\/accounting\/cutover\/[0-9a-f-]{36}/, { timeout: COLD_ROUTE_MS });
  await settle(page);
  const addLine = async (kind: string, amount: string, description: string, tenancy = true) => {
    await combo(page, 'Kind').selectOption({ label: kind });
    if (tenancy) {
      const sel = combo(page, 'Tenant and lease or agreement');
      const opts = await sel.locator('option').allTextContents();
      await sel.selectOption({
        label: opts.find((o) => o.includes(occupantName) && o.includes('A1'))!,
      });
    }
    await page.getByLabel('Amount (R)').fill(amount);
    await page.getByLabel('Description').fill(description);
    await page.getByRole('button', { name: 'Add line' }).click();
    await expect(page.getByText(description).first()).toBeVisible({ timeout: COLD_ROUTE_MS });
  };
  await addLine('Owed by tenant', '1500', 'Arrears brought forward');
  await addLine('Deposit held', '20000', 'Deposit held at cutover');
  await addLine('Historical receipt (evidence only)', '4000', 'Last receipt in the old system');
  await expect(page.getByText('Opening receivables')).toBeVisible();
  await noHorizontalOverflow(page, 'cutover');
  await accessible(page, 'cutover preview', problems);
  await shot(page, vp, '08-cutover-preview');
  dialogReply.text = '';
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('cutover-status')).toHaveText(/Approved/, {
    timeout: COLD_ROUTE_MS,
  });
  dialogReply.text = undefined;
  await page.getByRole('button', { name: 'Post to the ledger' }).click();
  await expect(page.getByTestId('cutover-status')).toHaveText('Posted', { timeout: COLD_ROUTE_MS });
  await shot(page, vp, '09-cutover-posted');
  dialogReply.text = 'Practice run only';
  await page.getByRole('button', { name: 'Reverse cutover' }).click();
  await expect(page.getByTestId('cutover-status')).toHaveText('Reversed', {
    timeout: COLD_ROUTE_MS,
  });

  // 21. Dashboard ownership filters.
  await visit(page, '/dashboard');
  await expect(page.getByText('Occupancy').first()).toBeVisible();
  await expect(
    page.getByText(/occupied unit has open maintenance|occupied units have open maintenance/),
  ).toBeVisible();
  await combo(page, 'Ownership').selectOption({ label: `Harbour Holdings (Pty) Ltd ${vp}` });
  await expect(page.getByTestId('dashboard-scope-note')).toContainText(
    `Harbour Holdings (Pty) Ltd ${vp}`,
    { timeout: COLD_ROUTE_MS },
  );
  // TD-101: the monthly financial overview is consolidated for the selected owner, with the
  // owner's attributed share shown separately from the full (100%) figures.
  await expect(page.getByTestId('financial-overview-full-label')).toBeVisible();
  await expect(page.getByTestId('financial-overview-attributed')).toContainText(
    `Harbour Holdings (Pty) Ltd ${vp}`,
  );
  await expect(page.getByText(/covers one property or the whole portfolio/)).toHaveCount(0);
  await noHorizontalOverflow(page, 'dashboard (entity)');
  await accessible(page, 'dashboard (owner scope)', problems);
  await shot(page, vp, '10-dashboard-entity');
  await combo(page, 'Ownership').selectOption({ label: `Ridge Family Trust ${vp}` });
  await expect(page.getByTestId('financial-overview-attributed')).toContainText(
    `Ridge Family Trust ${vp}`,
    { timeout: COLD_ROUTE_MS },
  );
  await combo(page, 'Ownership').selectOption({ value: 'shared' });
  await expect(page.getByTestId('dashboard-scope-note')).toContainText('Shared properties', {
    timeout: COLD_ROUTE_MS,
  });
  await expect(page.getByTestId('dashboard-scope-note')).toContainText('counted in full');
  await expect(page.getByTestId('financial-overview-full-label')).toBeVisible();
  await expect(page.getByTestId('financial-overview-attributed')).toHaveCount(0);
  await combo(page, 'Ownership').selectOption({ value: 'trust' });
  await expect(page.getByTestId('dashboard-scope-note')).toContainText('Trusts', {
    timeout: COLD_ROUTE_MS,
  });

  // Reports follow the same scope.
  await visit(page, `/reports?owner=company`);
  await expect(page.getByTestId('reports-scope-note')).toContainText('Companies');
  await noHorizontalOverflow(page, 'reports');

  // 22. Property dashboard and group overview.
  await visit(page, `/properties/${harbour}`);
  await expect(
    page.getByRole('heading', { name: new RegExp(`Harbour Centre ${vp}`) }).first(),
  ).toBeVisible();
  await visit(page, '/portfolio');
  await expect(page.getByText(`Harbour Holdings (Pty) Ltd ${vp}`).first()).toBeVisible();
  await noHorizontalOverflow(page, 'group overview');
  await shot(page, vp, '11-group-overview');

  // 24 (admin side). The assistant sees the vacant unit at Harbour.
  const adminAnswer = await ask(page, orgId, 'Which units are vacant?');
  expect(adminAnswer).toContain('A3');

  expect(problems, problems.join('\n')).toEqual([]);
  return { orgId, harbour, ridge, units, occupantName };
}

async function restrictedMemberChecks(
  browser: Browser,
  vp: { name: string; width: number; height: number },
  j: Journey,
) {
  // 23. A manager limited to Ridge Flats.
  const member = await createConfirmedTestUser(`pg-member-${vp.name}`);
  await serviceInsert('organization_members', {
    org_id: j.orgId,
    user_id: member.id,
    role: 'manager',
    status: 'active',
    joined_at: new Date().toISOString(),
    property_access_mode: 'selected',
  });
  await serviceInsert('property_access', {
    property_id: j.ridge,
    user_id: member.id,
    property_role: 'property_manager',
  });
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    baseURL: BASE_URL,
  });
  context.setDefaultTimeout(30_000);
  const page = await context.newPage();
  const problems = watch(page);
  await signIn(page.request, member.email, member.password);
  await completeLegalConsentAndProfile(page.request);
  await page.context().clearCookies();
  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  await page.locator('input[type="email"]').fill(member.email);
  await page.locator('input[type="password"]').fill(member.password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: COLD_ROUTE_MS });

  // 25. Nothing from Harbour Centre appears.
  await visit(page, '/dashboard');
  const propertyOptions = await combo(page, 'Property').locator('option').allTextContents();
  expect(propertyOptions.some((o) => o.includes('Harbour'))).toBe(false);
  expect(propertyOptions.some((o) => o.includes('Ridge'))).toBe(true);
  await visit(page, '/tenants');
  await expect(page.getByText(j.occupantName)).toHaveCount(0);
  const unitRes = await page.request.get(`/api/v1/units/${j.units.a1}`);
  expect([403, 404]).toContain(unitRes.status());
  await page.goto(`/properties/${j.harbour}/units/${j.units.a1}`);
  await expect(page.getByText(j.occupantName)).toHaveCount(0);
  await visit(page, '/imports/rental-schedule');
  await expect(
    page.getByText(/Only a principal, or a manager with access to every property/),
  ).toBeVisible();
  await visit(page, '/accounting/cutover');
  await expect(
    page.getByText(/Only a principal, or a manager or accountant with access to every property/),
  ).toBeVisible();
  await visit(page, '/portfolio');
  await expect(page.getByText(`Harbour Centre ${vp.name}`)).toHaveCount(0);
  await noHorizontalOverflow(page, 'restricted dashboard');
  await shot(page, vp.name, '12-restricted-member');

  // 24-25. The assistant answers within the member's access.
  const vacant = await ask(page, j.orgId, 'Which units are vacant?');
  expect(vacant).not.toContain('Harbour');
  expect(vacant).not.toContain('A3');
  const owners = await ask(page, j.orgId, 'Who owns what?');
  expect(owners).not.toContain('Harbour Holdings');
  expect(problems, problems.join('\n')).toEqual([]);
  await context.close();
}

for (const vp of VIEWPORTS) {
  test.describe(`property group onboarding (${vp.name} ${vp.width}px)`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, actionTimeout: 30_000 });

    test('group, occupancy without lease, billing, import, cutover, filters and permissions', async ({
      page,
      browser,
    }) => {
      test.setTimeout(900_000);
      const problems = watch(page);
      const journey = await adminJourney(page, vp.name, problems);
      await restrictedMemberChecks(browser, vp, journey);
    });
  });
}
