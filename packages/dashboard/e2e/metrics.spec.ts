/** Mission Control. */

import { test, expect } from './helpers';

test('shows what the core measures', async ({ dashboard, api }) => {
  await dashboard.goto('/mission-control');
  const sidebar = dashboard.getByRole('complementary');
  await expect(sidebar.getByText('Connected', { exact: true })).toBeVisible();
  // The values come by themselves over the WebSocket
  await expect(sidebar.getByText('Live', { exact: true })).toBeVisible();
  // The sign-in is in the audit log, so there is at least one entry
  const { security } = await api<{ security: { auditEntriesTotal: number } }>('GET', '/metrics');
  expect(security.auditEntriesTotal).toBeGreaterThan(0);
  const card = dashboard.getByRole('button', { name: /^Audit Entries/ });
  await expect(card).toContainText('Chain Valid');
  const count = async () => Number(/\d+/.exec(await card.innerText())?.[0]);
  await expect.poll(count).toBeGreaterThanOrEqual(security.auditEntriesTotal);

  await card.press('Enter');
  await expect(dashboard.getByRole('heading', { name: 'Audit Log', exact: true })).toBeVisible();
});

test('each view has its own content', async ({ dashboard }) => {
  await dashboard.goto('/mission-control');
  const views = dashboard.getByRole('tablist', { name: 'Mission Control views' });
  for (const [view, content] of [
    ['Costs', 'Provider Breakdown'],
    ['Full Metrics', 'Task Performance'],
    ['Analytics', 'Sentiment Trend'],
  ]) {
    await views.getByRole('tab', { name: view }).click();
    await expect(views.getByRole('tab', { name: view })).toHaveAttribute('aria-selected', 'true');
    await expect(dashboard.locator('main').getByText(content).first()).toBeVisible();
  }
});
