/** The sidebar. */

import { test, expect, title } from './helpers';

test('each link opens its page and is marked while it is open', async ({ dashboard }) => {
  await dashboard.goto('/mission-control');
  const nav = dashboard.getByRole('navigation');
  for (const [link, heading] of [
    ['Security', 'Security'],
    ['Personality', 'Personalities'],
    ['Catalog', 'Catalog'],
    ['Connections', 'Connections'],
    ['Administration', 'Administration'],
    ['Mission Control', 'Mission Control'],
  ]) {
    await nav.getByRole('link', { name: link, exact: true }).click();
    await expect(title(dashboard)).toHaveText(heading);
    await expect(nav.locator('[aria-current="page"]')).toHaveText(link);
  }
});

test('stays folded, and its links keep their names', async ({ dashboard }) => {
  await dashboard.goto('/security');
  await dashboard.getByRole('button', { name: 'Collapse sidebar' }).click();
  await dashboard.reload();
  await expect(dashboard.getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
  await dashboard.getByRole('link', { name: 'Catalog' }).click();
  await expect(title(dashboard)).toHaveText('Catalog');
});

test('leaves out what the security policy does not allow', async ({ dashboard, api }) => {
  const { allowSimulation } = await api<{ allowSimulation: boolean }>('GET', '/security/policy');
  const link = dashboard.getByRole('link', { name: 'Simulation' });
  try {
    await api('PATCH', '/security/policy', { allowSimulation: false });
    await dashboard.goto('/security');
    await expect(dashboard.getByRole('link', { name: 'Security', exact: true })).toBeVisible();
    await expect(link).toHaveCount(0);
    await api('PATCH', '/security/policy', { allowSimulation: true });
    await dashboard.reload();
    await expect(link).toBeVisible();
  } finally {
    await api('PATCH', '/security/policy', { allowSimulation });
  }
});
