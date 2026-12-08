import { test, expect } from '@playwright/test';
import { COLD_ROUTE_MS, createProperty, setUpOrg } from './fixtures/orgWorkflow';

// Plot maintenance and collections (migration 202) through the real UI: enrol sold plots (preview, then create
// pending plans), confirm who pays, bill a past month, then work the call list and log a promise to pay. Unsold plots
// must never be enrolled. Fictional data only; nothing is sent.

const SUPABASE_URL = 'http://127.0.0.1:54321';
const slowExpect = expect.configure({ timeout: COLD_ROUTE_MS });

async function service(path: string, body: unknown, method = 'POST') {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const r = await fetch(`${SUPABASE_URL}${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path} ${r.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

const sast = (days = 0) =>
  new Date(Date.now() + 2 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
const monthStart = (monthsBack: number) => {
  const d = new Date(`${sast().slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - monthsBack);
  return d.toISOString().slice(0, 10);
};

test('enrol sold plots, confirm the payer, bill, and follow up arrears', async ({ page }) => {
  test.setTimeout(420_000);
  const { orgId } = await setUpOrg(page.request, 'plotmaint');
  await service(`/rest/v1/organizations?id=eq.${orgId}`, { cemetery_enabled: true }, 'PATCH');
  await createProperty(page.request, orgId, 'Maintenance Org Flat');

  const [cem] = await service('/rest/v1/cemeteries', {
    org_id: orgId,
    name: 'E2E Maintenance Park',
    is_demo: true,
  });
  const [sec] = await service('/rest/v1/cemetery_sections', {
    org_id: orgId,
    cemetery_id: cem.id,
    code: 'M',
    name: 'Section M',
    sites_per_row: 5,
  });
  await service('/rest/v1/rpc/cemetery_generate_sites', { p_section_id: sec.id, p_count: 4 });
  const sites = await service(
    `/rest/v1/cemetery_sites?section_id=eq.${sec.id}&select=id,reference&order=reference`,
    undefined,
    'GET',
  );
  const holders = await service('/rest/v1/cemetery_purchasers', [
    { org_id: orgId, full_name: 'Thandi Maintenance (e2e)', phone_e164: '+27820000001' },
    { org_id: orgId, full_name: 'Sipho Maintenance (e2e)', phone_e164: null },
  ]);
  // M-001 and M-002 sold; M-003 and M-004 unsold.
  for (const [i, site] of sites.slice(0, 2).entries()) {
    await service('/rest/v1/rpc/cemetery_record_sale', {
      p_site_id: site.id,
      p_purchaser_id: holders[i].id,
      p_price: 9000,
      p_sale_date: sast(-200),
      p_deposit: 0,
      p_method: 'eft',
      p_reference: null,
      p_notes: null,
    });
  }

  // --- enrol: preview, then create pending plans
  await page.goto('/cemetery/maintenance');
  await slowExpect(page.getByRole('heading', { name: 'Maintenance', exact: true })).toBeVisible();
  // The guided-tour card is fixed bottom-right and can cover row actions; skip it (as other specs do).
  const skip = page.getByRole('button', { name: 'Skip tour', exact: true }).first();
  if (await skip.isVisible().catch(() => false)) await skip.click();
  // Typing before hydration is lost when React hydrates, so retry until the preview shows the entered month.
  await expect(async () => {
    // No standard amount is set yet, so the amount starts empty (nothing invented).
    await page.getByLabel('Monthly amount (R)').fill('150');
    await page.getByLabel('First month billed').fill(monthStart(3));
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByTestId('enrol-preview')).toContainText(
      `2 sold plots would be enrolled from ${monthStart(3)}`,
      { timeout: 10_000 },
    );
  }).toPass({ timeout: COLD_ROUTE_MS });
  await expect(page.getByTestId('enrol-preview')).toContainText('2 unsold');
  await page.getByRole('button', { name: 'Create 2 pending plans' }).click();
  await slowExpect(page.getByText(/2 plots enrolled as pending/)).toBeVisible();

  // --- confirm who pays
  await slowExpect(page.getByRole('button', { name: 'Select all pending (2)' })).toBeVisible();
  await page.getByRole('button', { name: 'Select all pending (2)' }).click();
  await page
    .getByLabel('Confirmation note (kept in the audit trail)')
    .fill('Checked against the paper register (e2e)');
  await page.getByRole('button', { name: 'Confirm payer for 2' }).click();
  await slowExpect(page.getByText('2 confirmed.')).toBeVisible();
  await page.getByRole('button', { name: /^Customer-billable \(2\)/ }).click();
  await expect(page.getByRole('link', { name: 'M-001' })).toBeVisible();
  // Every plot is in the register: the two unsold plots are park-maintained, never customer-billed.
  await page.getByRole('button', { name: /^Park-maintained \(internal\) \(2\)/ }).click();
  await expect(page.getByRole('link', { name: 'M-003' })).toBeVisible();

  // --- migration 203: standard amount values every category; exempt an unsold plot with a reason
  await page.getByLabel('Standard amount (R)').fill('150');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await slowExpect(page.getByText('Standard amount saved.')).toBeVisible();
  const report = page.getByTestId('maintenance-report');
  // The report re-renders after router.refresh(); on a cold dev server that can take longer than 5 s.
  await slowExpect(
    report.getByRole('row', { name: /Park-maintained \(internal\) 2/ }),
  ).toContainText(/R\s?300/);
  await page.getByRole('button', { name: /^Park-maintained \(internal\) \(2\)/ }).click();
  await expect(async () => {
    if (await skip.isVisible().catch(() => false)) await skip.click();
    await page
      .getByRole('row', { name: /M-004/ })
      .getByRole('button', { name: 'Designate' })
      .click({ timeout: 5_000 });
    await expect(page.getByLabel('Designate M-004 as')).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: COLD_ROUTE_MS });
  await page.getByLabel('Designate M-004 as').selectOption('exempt');
  await page
    .getByLabel('Reason (kept in the audit trail)')
    .fill('Heritage grave, board decision (e2e)');
  await page.getByRole('button', { name: 'Save', exact: true }).last().click();
  await slowExpect(page.getByText('Plot designated.')).toBeVisible();
  await slowExpect(report.getByRole('row', { name: /^Exempt 1/ })).toBeVisible();

  // --- bill two past months (the daily job does the current month); they are overdue now
  for (const months of [3, 2]) {
    await service('/rest/v1/rpc/cemetery_run_maintenance_billing', {
      p_org_id: orgId,
      p_period: monthStart(months),
    });
  }

  // --- suspend a charge from the register (migration 205 adds the row control); existing invoices stay
  // (Unfiltered: once suspended the row leaves the customer-billable filter.)
  await page.reload();
  const m002 = page.getByRole('row', { name: /M-002/ });
  // A click before hydration does nothing; click Suspend only while it is still offered.
  await expect(async () => {
    if (await skip.isVisible().catch(() => false)) await skip.click();
    if (await m002.getByRole('button', { name: 'Suspend' }).isVisible()) {
      await m002.getByRole('button', { name: 'Suspend' }).click({ timeout: 5_000 });
    }
    await expect(m002.getByRole('button', { name: 'Resume' })).toBeVisible({ timeout: 15_000 });
  }).toPass({ timeout: COLD_ROUTE_MS });
  await slowExpect(page.getByRole('button', { name: /^Charge suspended \(1\)/ })).toBeVisible();

  // --- call list
  await page.goto('/cemetery/collections');
  await slowExpect(page.getByRole('heading', { name: 'Collections' })).toBeVisible();
  const rows = page.getByTestId('arrears-row');
  await slowExpect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'Thandi Maintenance (e2e)' })).toContainText(/R\s?300,00/);
  const thandi = rows.filter({ hasText: 'Thandi Maintenance (e2e)' });
  // A click before hydration does nothing, so retry until the form opens.
  await expect(async () => {
    if (!(await thandi.getByLabel('Outcome').isVisible())) {
      await thandi.getByRole('button', { name: 'Log contact' }).click();
    }
    await expect(thandi.getByLabel('Outcome')).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: COLD_ROUTE_MS });
  await thandi.getByLabel('Outcome').selectOption('promise_to_pay');
  await thandi.getByLabel('Will pay by').fill(sast(7));
  await thandi.getByLabel('Notes').fill('Will pay at month end (e2e)');
  await thandi.getByRole('button', { name: 'Save contact' }).click();
  await slowExpect(rows.filter({ hasText: 'Thandi Maintenance (e2e)' })).toContainText('parked');
  await expect(rows.filter({ hasText: 'Thandi Maintenance (e2e)' })).toContainText(
    'Promise to pay',
  );
  // The customer still to call is now first.
  await expect(rows.first()).toContainText('Sipho Maintenance (e2e)');
});
