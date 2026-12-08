import { test, expect } from '@playwright/test';
import { COLD_ROUTE_MS, createProperty, setUpOrg } from './fixtures/orgWorkflow';

// Assistant administration (migration 212) through the real UI: a manager publishes an approved answer, and a
// conversation the assistant handed over for a bereavement shows staff why. Fictional data only; nothing is sent.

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

test('publish an approved answer and see why a conversation was handed to staff', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const { orgId } = await setUpOrg(page.request, 'assistantadmin');
  await service(`/rest/v1/organizations?id=eq.${orgId}`, { cemetery_enabled: true }, 'PATCH');
  await createProperty(page.request, orgId, 'Assistant Admin Flat');
  const inbound = await service('/rest/v1/rpc/cemetery_record_inbound', {
    p_org_id: orgId,
    p_channel: 'sms',
    p_address: '+27825550199',
    p_body: 'My mother passed away this morning (e2e)',
    p_provider_message_id: `e2e-assistant-${orgId}`,
  });
  await service('/rest/v1/rpc/cemetery_assistant_handover', {
    p_conversation_id: inbound.conversation_id,
    p_reason: 'bereavement',
  });

  await page.goto('/cemetery/messages');
  await slowExpect(page.getByRole('heading', { name: 'Messages', exact: true })).toBeVisible();
  const skip = page.getByRole('button', { name: 'Skip tour', exact: true }).first();
  if (await skip.isVisible().catch(() => false)) await skip.click();
  await expect(page.getByText(/with staff \(bereavement\)/)).toBeVisible();

  // A click before hydration does nothing, so retry until the answer is published.
  await expect(async () => {
    await page.getByLabel('Topic (e.g. opening_hours)').fill('opening_hours');
    await page.getByLabel('Question customers ask').fill('When are you open? (e2e)');
    await page
      .getByLabel('Approved answer (sent word for word)')
      .fill('Fictional e2e hours, not real.');
    await page.getByRole('button', { name: 'Save answer' }).click();
    await expect(page.getByText('Answer published.')).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: COLD_ROUTE_MS });
  await slowExpect(page.getByTestId('faq-table')).toContainText('Fictional e2e hours, not real.');
});
