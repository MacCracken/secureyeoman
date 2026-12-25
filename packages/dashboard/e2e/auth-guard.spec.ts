/** Who is not signed in sees the sign-in page, and nothing is asked for that needs a session. */

import { test, expect } from './helpers';

test('every page asks a visitor to sign in', async ({ page }) => {
  const refused: string[] = [];
  page.on('response', (res) => {
    if (res.status() === 401) refused.push(res.url());
  });
  for (const path of [
    '/',
    '/mission-control',
    '/security',
    '/personality',
    '/settings',
    '/skills',
  ]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByLabel('Password')).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);
  }
  expect(refused).toEqual([]);
});
