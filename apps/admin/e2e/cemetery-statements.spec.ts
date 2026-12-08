import { test, expect } from '@playwright/test';
import { COLD_ROUTE_MS, createProperty, setUpOrg } from './fixtures/orgWorkflow';

// Monthly statements (migration 207) through the real UI: preview last month, produce, see delivery per customer
// (SMS by default, print list without contact details), then open the printable statement. Fictional data only;
// messages stay in the mock outbox.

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
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path} ${r.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

const lastMonth = () => {
  const d = new Date(Date.now() + 2 * 3_600_000);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
};

test("produce last month's statements and see how each one is delivered", async ({ page }) => {
  test.setTimeout(420_000);
  const { orgId } = await setUpOrg(page.request, 'statements');
  await service(`/rest/v1/organizations?id=eq.${orgId}`, { cemetery_enabled: true }, 'PATCH');
  await createProperty(page.request, orgId, 'Statements Org Flat');
  const month = lastMonth();
  const holders = await service('/rest/v1/cemetery_purchasers', [
    {
      org_id: orgId,
      full_name: 'Lindiwe Statement (e2e)',
      phone_e164: '+27820000201',
      email: null,
    },
    { org_id: orgId, full_name: 'Bongani Statement (e2e)', phone_e164: null, email: null },
  ]);
  for (const h of holders) {
    await service('/rest/v1/rpc/cemetery_invoice_manual', {
      p_purchaser_id: h.id,
      p_lines: [{ description: 'Grave maintenance', amount: 150 }],
      p_reason: 'e2e statement charge',
      p_issue_date: `${month}-10`,
      p_due_date: `${month}-28`,
    });
  }

  await page.goto(`/cemetery/statements?month=${month}`);
  await slowExpect(page.getByRole('heading', { name: 'Statements', exact: true })).toBeVisible();
  const skip = page.getByRole('button', { name: 'Skip tour', exact: true }).first();
  if (await skip.isVisible().catch(() => false)) await skip.click();
  // A click before hydration does nothing, so retry until the preview appears.
  await expect(async () => {
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByTestId('statement-preview')).toContainText(
      `2 statements would be produced for ${month}`,
      { timeout: 10_000 },
    );
  }).toPass({ timeout: COLD_ROUTE_MS });
  await expect(page.getByTestId('statement-preview')).toContainText('1 by SMS');
  await expect(page.getByTestId('statement-preview')).toContainText('1 by Print / post');
  await page.getByRole('button', { name: 'Produce and send 2' }).click();
  await slowExpect(page.getByText(/2 statements produced/)).toBeVisible();

  const table = page.getByTestId('statement-delivery');
  await slowExpect(table.getByRole('row', { name: /Lindiwe Statement/ })).toContainText('Queued');
  await expect(table.getByRole('row', { name: /Lindiwe Statement/ })).toContainText('SMS');
  await expect(table.getByRole('row', { name: /Bongani Statement/ })).toContainText(
    'Print or post',
  );

  await table
    .getByRole('row', { name: /Bongani Statement/ })
    .getByRole('link', { name: 'View / print' })
    .click();
  await slowExpect(
    page.getByRole('heading', { name: /Statement — Bongani Statement/ }),
  ).toBeVisible();
  await expect(page.getByText('Amount due')).toBeVisible();
  await expect(page.getByRole('cell', { name: /R\s?150,00/ }).first()).toBeVisible();
});
