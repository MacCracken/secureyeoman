/** Signing in, a session that ends, and signing out. One test: the core allows five tries a minute. */

import { ADMIN_PASSWORD, expect, test, title } from './helpers';

test('sign in, sign in again when the session has ended, and sign out', async ({ page }) => {
  const password = page.getByLabel('Password');
  const submit = page.getByRole('button', { name: 'Sign in' });

  await page.goto('/settings?tab=appearance');
  await expect(page.getByRole('heading', { name: 'SecureYeoman' })).toBeVisible();
  await expect(submit).toBeDisabled();

  await password.fill('not the password');
  await submit.click();
  await expect(page.getByText('Invalid credentials')).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);

  // To the page that was asked for
  await password.fill(ADMIN_PASSWORD);
  await submit.click();
  await expect(title(page)).toHaveText('Administration');
  await expect(page).toHaveURL(/\/settings\?tab=appearance$/);

  // Both tokens are of no use any more, as after a long absence
  await page.evaluate(() => {
    localStorage.setItem('accessToken', 'ended');
    localStorage.setItem('refreshToken', 'ended');
  });
  await page.reload();
  await expect(password).toBeVisible();
  await password.fill(ADMIN_PASSWORD);
  await submit.click();
  await expect(title(page)).toHaveText('Administration');
  await expect(page).toHaveURL(/\/settings\?tab=appearance$/);

  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(password).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('accessToken'))).toBeNull();
  await page.goto('/security');
  await expect(password).toBeVisible();
});
