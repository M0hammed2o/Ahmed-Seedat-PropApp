import { test, expect, type Page } from '@playwright/test';
import { setUpOrg, createProperty, COLD_ROUTE_MS } from './fixtures/orgWorkflow';

// Ownership structures through the real UI at desktop, tablet and phone widths (2026-11-24):
//   - family / shared ownership: two individual co-owners, 50 % / 50 %;
//   - a property company and a trust as owners, 70 % / 30 %;
// each created from the property's Ownership tab with the owner-type selector, then checked through the
// owners API (stored type and percentage) and on the Owners list. No uploads, so it runs in the
// production-build lane as well. Synthetic data only.

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'phone', width: 390, height: 844 },
] as const;

async function dismissWalkthroughIfPresent(page: Page): Promise<void> {
  const skip = page.getByRole('button', { name: 'Skip tour', exact: true });
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await expect(skip).not.toBeVisible({ timeout: 5_000 });
  }
}

async function addNewOwner(
  page: Page,
  owner: { type: 'Individual' | 'Company' | 'Trust'; name: string; percentage: string },
): Promise<void> {
  await page.getByRole('button', { name: 'Create new owner' }).click();
  await page.getByLabel('Owner type').selectOption({ label: owner.type });
  await page.getByLabel('Name', { exact: true }).fill(owner.name);
  await page.getByLabel('Ownership percentage').fill(owner.percentage);
  await page.getByRole('button', { name: 'Add owner' }).click();
  await expect(page.getByText(owner.name, { exact: true })).toBeVisible({ timeout: COLD_ROUTE_MS });
}

async function noHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, 'page scrolls sideways').toBeLessThanOrEqual(0);
}

interface OwnerRow {
  ownershipPct: number | string;
  owner: { name: string; owner_type: string } | null;
}

/** `name|type|percentage` for every owner of the property, as stored (GET /api/v1/properties/:id/owners). */
async function storedOwners(page: Page, propertyId: string) {
  const res = await page.request.get(`/api/v1/properties/${propertyId}/owners`);
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { propertyOwners: OwnerRow[] };
  return body.propertyOwners
    .map((r) => `${r.owner?.name}|${r.owner?.owner_type}|${Number(r.ownershipPct)}`)
    .sort();
}

for (const vp of VIEWPORTS) {
  test.describe(`ownership structures (${vp.name} ${vp.width}px)`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('family co-owners, then a company and a trust, recorded with their types and shares', async ({
      page,
    }) => {
      test.setTimeout(240_000);
      const { orgId } = await setUpOrg(page.request, `ownership-${vp.name}`);

      // === Family / shared ownership ===
      const family = await createProperty(page.request, orgId, `Family House ${vp.name}`);
      await page.goto(`/properties/${family}`);
      await page.waitForLoadState('networkidle');
      await dismissWalkthroughIfPresent(page);
      await page.getByRole('button', { name: 'Ownership' }).click();
      await expect(
        page.getByText('No owner recorded for this property yet.', { exact: false }),
      ).toBeVisible({
        timeout: 15_000,
      });
      await addNewOwner(page, {
        type: 'Individual',
        name: `Naledi Dube ${vp.name}`,
        percentage: '50',
      });
      await addNewOwner(page, {
        type: 'Individual',
        name: `Sipho Dube ${vp.name}`,
        percentage: '50',
      });
      await expect(page.getByText('Total: 100%')).toBeVisible();
      await noHorizontalOverflow(page);
      expect(await storedOwners(page, family)).toEqual(
        [`Naledi Dube ${vp.name}|individual|50`, `Sipho Dube ${vp.name}|individual|50`].sort(),
      );

      // === A property company and a trust ===
      const entity = await createProperty(page.request, orgId, `Entity Flats ${vp.name}`);
      await page.goto(`/properties/${entity}`);
      await page.waitForLoadState('networkidle');
      await dismissWalkthroughIfPresent(page);
      await page.getByRole('button', { name: 'Ownership' }).click();
      await addNewOwner(page, {
        type: 'Company',
        name: `Dube Properties (Pty) Ltd ${vp.name}`,
        percentage: '70',
      });
      await addNewOwner(page, {
        type: 'Trust',
        name: `Dube Family Trust ${vp.name}`,
        percentage: '30',
      });
      await expect(page.getByText('Total: 100%')).toBeVisible();
      await noHorizontalOverflow(page);
      expect(await storedOwners(page, entity)).toEqual(
        [
          `Dube Properties (Pty) Ltd ${vp.name}|company|70`,
          `Dube Family Trust ${vp.name}|trust|30`,
        ].sort(),
      );

      // === The Owners list shows all four, readable at this width ===
      await page.goto('/owners');
      await page.waitForLoadState('networkidle');
      for (const name of [
        `Naledi Dube ${vp.name}`,
        `Sipho Dube ${vp.name}`,
        `Dube Properties (Pty) Ltd ${vp.name}`,
        `Dube Family Trust ${vp.name}`,
      ]) {
        await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
      }
      await noHorizontalOverflow(page);
    });
  });
}
