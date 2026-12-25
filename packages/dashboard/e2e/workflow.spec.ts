/** A workflow: drawn, saved, run, and its result read. Its steps need no language model. */

import { test, expect, title, type Api } from './helpers';

const NAME = 'E2E greeting';

const workflows = (api: Api) =>
  api<{
    definitions: { id: string; name: string; steps: { type: string; config: unknown }[] }[];
  }>('GET', '/workflows').then((r) => r.definitions.filter((w) => w.name === NAME));

test.beforeEach(async ({ api }) => {
  await api('PATCH', '/security/policy', { allowWorkflows: true });
  for (const { id } of await workflows(api)) await api('DELETE', `/workflows/${id}`);
});

test('draw a workflow, run it, and read what came out', async ({ dashboard, api }) => {
  await dashboard.goto('/automation?tab=workflows');
  await expect(title(dashboard)).toHaveText('Automation');
  await dashboard.getByRole('button', { name: 'New Workflow' }).first().click();
  await dashboard.getByRole('textbox', { name: 'Workflow name' }).fill(NAME);
  await dashboard.getByRole('button', { name: 'Transform', exact: true }).click();
  await dashboard.locator('.react-flow__node').click();
  await dashboard.getByLabel('Name', { exact: true }).fill('Greet');
  await dashboard.getByLabel('Config (JSON)').fill('{ "outputTemplate": "Good morning" }');
  await dashboard.getByRole('button', { name: 'Save', exact: true }).click();

  // Saved, it has an address of its own, and shows the same there
  await expect(dashboard).toHaveURL(/\/workflows\/(?!new)[^/]+\/builder$/);
  await dashboard.reload();
  await expect(dashboard.getByRole('textbox', { name: 'Workflow name' })).toHaveValue(NAME);
  await expect(dashboard.locator('.react-flow__node')).toContainText('Greet');
  expect((await workflows(api))[0].steps).toMatchObject([
    { type: 'transform', config: { outputTemplate: 'Good morning' } },
  ]);

  await dashboard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(dashboard).toHaveURL(/\/workflows\/runs\/[^/]+$/);
  const page = dashboard.locator('main');
  await expect(title(dashboard)).toHaveText(NAME);
  await expect(page.getByText('completed').first()).toBeVisible();
  await expect(page.getByText('Final Output')).toBeVisible();
  await expect(page.getByText('Good morning').first()).toBeVisible();

  await dashboard.goto('/automation?tab=workflows');
  const row = dashboard.getByRole('row').filter({ hasText: NAME });
  dashboard.once('dialog', (question) => void question.accept());
  await row.getByTitle('Delete workflow').click();
  await expect(row).toHaveCount(0);
  expect(await workflows(api)).toEqual([]);
});
