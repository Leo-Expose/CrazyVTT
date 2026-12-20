import { test, expect } from '@playwright/test';
import { ADMIN } from './instance';
import { COMPACT_LAYOUT_QUERY } from '../src/constants/layout';

test('the GM can open spell templates, rulebooks and shops on every layout', async ({ page }, testInfo) => {
  await page.goto('/auth/login');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  const campaignName = `Phase tools ${testInfo.project.name} ${Date.now()}`;
  await page.getByRole('button', { name: 'Create Campaign' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create Campaign' });
  await dialog.getByLabel('Campaign Name').fill(campaignName);
  await dialog.getByRole('button', { name: 'Create Campaign' }).click();
  await expect(page.getByRole('alert')).toContainText(`Campaign "${campaignName}" created!`);
  await page.getByRole('button', { name: new RegExp(campaignName) }).click();
  await expect(page.getByRole('heading', { name: campaignName, level: 1 })).toBeVisible();
  const compact = await page.evaluate(query => window.matchMedia(query).matches, COMPACT_LAYOUT_QUERY);
  const openTool = async (name: string) => {
    if (compact) {
      await page.getByRole('navigation', { name: 'Table' }).getByRole('button', { name: 'More' }).click();
    }
    const tools = compact
      ? page.getByRole('dialog', { name: 'More' }).getByRole('group', { name: 'GM tools' })
      : page.getByRole('toolbar', { name: 'GM tools' });
    await tools.getByRole('button', { name, exact: true }).click();
  };

  await openTool('Spell Templates (AoE)');
  await expect(page.getByTestId('spell-template-placer')).toBeVisible();
  await page.getByTestId('spell-template-placer').getByRole('button', { name: 'Cancel spell placement' }).click();

  await openTool('Rulebooks');
  await expect(page.getByRole('dialog', { name: /campaign documents/i })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: /campaign documents/i })).toBeHidden();

  await openTool('Shops & Merchants');
  await expect(page.getByRole('dialog', { name: 'Create New Shop' })).toBeVisible();
});
