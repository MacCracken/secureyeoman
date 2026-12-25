/** The security page. */

import { test, expect } from './helpers';

test('the audit log shows what has happened, and can be limited to a level', async ({
  dashboard,
  api,
}) => {
  // Something of our own to find: a role that is made and removed again
  const { role } = await api<{ role: { id: string } }>('POST', '/auth/roles', {
    name: 'E2E audit',
    permissions: [{ resource: 'chat', action: 'read' }],
  });
  await api('DELETE', `/auth/roles/${encodeURIComponent(role.id)}`);
  const { entries } = await api<{ entries: { message: string }[] }>('GET', '/audit?limit=1');

  await dashboard.goto('/security?tab=reports-logs');
  const page = dashboard.locator('main');
  await expect(page.getByText(/^\d+ total entries/)).toBeVisible();
  await expect(page.getByText(entries[0].message).first()).toBeVisible();

  await page.getByLabel('Level').selectOption('warn');
  const limited = await api<{ total: number }>('GET', '/audit?level=warn');
  await expect(page.getByText(entries[0].message)).toHaveCount(0);
  await expect(
    page.getByText(
      limited.total
        ? new RegExp(`^${limited.total} total entries`)
        : 'View and verify audit chain entries'
    )
  ).toBeVisible();
});

test('says what this server cannot do, and claims no clean result for it', async ({
  dashboard,
}) => {
  await dashboard.goto('/security?tab=risk');
  await dashboard.locator('main').getByRole('button', { name: 'Sandbox Scanning' }).click();
  await expect(dashboard.locator('main').getByRole('alert').first()).toBeVisible();
});
