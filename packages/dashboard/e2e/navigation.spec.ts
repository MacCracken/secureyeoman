/** Getting around: links, addresses, reload, back and forward. */

import { test, expect, title } from './helpers';

test('a page can be reloaded, and left and entered with back and forward', async ({
  dashboard,
}) => {
  await dashboard.goto('/skills?tab=marketplace');
  await expect(title(dashboard)).toHaveText('Catalog');
  await dashboard.reload();
  await expect(dashboard).toHaveURL(/\/skills\?tab=marketplace$/);
  await expect(dashboard.getByText('YEOMAN Skills')).toBeVisible();

  await dashboard.getByRole('link', { name: 'Connections', exact: true }).click();
  await expect(title(dashboard)).toHaveText('Connections');
  await dashboard.goBack();
  await expect(title(dashboard)).toHaveText('Catalog');
  await expect(dashboard).toHaveURL(/\/skills\?tab=marketplace$/);
  await dashboard.goForward();
  await expect(title(dashboard)).toHaveText('Connections');
});

test('the tab that is open is in the address', async ({ dashboard }) => {
  await dashboard.goto('/settings');
  await dashboard.getByRole('button', { name: 'Roles', exact: true }).click();
  await expect(dashboard).toHaveURL(/\/settings\?tab=roles$/);
  await dashboard.reload();
  await expect(dashboard.getByRole('button', { name: 'Add Custom Role' })).toBeVisible();
});

test('former addresses lead to where things are now', async ({ dashboard }) => {
  for (const [former, now] of [
    ['/', '/mission-control'],
    ['/roles', '/settings?tab=roles'],
    ['/marketplace', '/skills?tab=marketplace'],
    ['/this-does-not-exist', '/mission-control'],
  ]) {
    await dashboard.goto(former);
    await expect
      .poll(() => new URL(dashboard.url()).pathname + new URL(dashboard.url()).search)
      .toBe(now);
  }
});
