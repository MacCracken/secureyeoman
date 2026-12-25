/** Administration. */

import { test, expect, title } from './helpers';

test('every section opens and shows its own content', async ({ dashboard }) => {
  await dashboard.goto('/settings');
  await expect(title(dashboard)).toHaveText('Administration');
  const page = dashboard.locator('main');
  for (const [section, content] of [
    ['Souls', 'Soul System'],
    ['Security', 'Sub-Agent Delegation'],
    ['Secrets', 'API Keys'],
    ['Notifications', 'Notification Channels'],
    ['Appearance', 'Default Light'],
    ['Roles', 'Administrator'],
    ['Backup', 'Backups'],
    ['General', 'Community'],
  ]) {
    await page.getByRole('button', { name: section, exact: true }).click();
    await expect(page.getByText(content).first()).toBeVisible();
  }
});

test('a theme is kept', async ({ dashboard }) => {
  await dashboard.goto('/settings?tab=appearance');
  const html = dashboard.locator('html');
  await dashboard.getByRole('button', { name: 'Default Light', exact: true }).click();
  await expect(html).not.toHaveClass(/dark/);
  await dashboard.getByRole('button', { name: 'Default Dark', exact: true }).click();
  await expect(html).toHaveClass(/dark/);
  await dashboard.reload();
  await expect(title(dashboard)).toHaveText('Administration');
  await expect(html).toHaveClass(/dark/);
});

test('an API key is shown once, works, and is of no use when it is revoked', async ({
  dashboard,
  request,
}) => {
  const name = `E2E key ${Date.now()}`;
  await dashboard.goto('/settings?tab=keys');
  await dashboard.getByRole('button', { name: 'Create Key' }).click();
  await dashboard.getByPlaceholder('e.g. CI Pipeline').fill(name);
  await dashboard.getByRole('button', { name: 'Create', exact: true }).click();
  const key = await dashboard.locator('main code').first().innerText();
  const ask = () => request.get('/api/v1/metrics', { headers: { 'X-API-Key': key } });
  expect((await ask()).status()).toBe(200);

  await dashboard.reload();
  await expect(dashboard.getByText(name)).toBeVisible();
  await expect(dashboard.getByText(key)).toHaveCount(0);

  await dashboard.getByRole('button', { name: `Revoke API key ${name}` }).click();
  await dashboard.getByRole('dialog').getByRole('button', { name: 'Revoke' }).click();
  await expect(dashboard.getByText(name)).toHaveCount(0);
  expect((await ask()).status()).toBe(401);
});

test('a switch of the security policy is stored', async ({ dashboard, api }) => {
  type Policy = { allowSubAgents: boolean };
  const before = await api<Policy>('GET', '/security/policy');
  try {
    await api('PATCH', '/security/policy', { allowSubAgents: false });
    await dashboard.goto('/settings?tab=security');
    const toggle = dashboard.getByRole('switch', { name: 'Toggle Sub-Agent Delegation' });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect(await api<Policy>('GET', '/security/policy')).toMatchObject({ allowSubAgents: true });
    await dashboard.reload();
    await expect(toggle).toBeChecked();
    await expect(dashboard.getByRole('link', { name: 'Agents' })).toBeVisible();
  } finally {
    await api('PATCH', '/security/policy', { allowSubAgents: before.allowSubAgents });
  }
});
