/** Personalities: made, changed, kept and removed through the page. */

import { test, expect, title, type Api } from './helpers';

const NAME = 'E2E Ada';

const personalities = (api: Api) =>
  api<{ personalities: { id: string; name: string; systemPrompt: string; sex: string }[] }>(
    'GET',
    '/soul/personalities'
  ).then((r) => r.personalities.filter((p) => p.name.startsWith(NAME)));

/** What a failed run has left would be in the way. */
test.beforeEach(async ({ api }) => {
  for (const { id } of await personalities(api)) await api('DELETE', `/soul/personalities/${id}`);
});

test('create a personality, change it, and delete it', async ({ dashboard, api }) => {
  await dashboard.goto('/personality');
  await expect(title(dashboard)).toHaveText('Personalities');
  await dashboard.getByRole('button', { name: 'New Personality' }).click();
  await expect(dashboard).toHaveURL(/\/personality\/new$/);
  await dashboard.getByLabel('Identity', { exact: true }).fill(NAME);
  await dashboard.getByLabel('Identity Abstract').fill('Keeps the notes in order');
  await dashboard.getByLabel('Physiognomy (Gender)').selectOption('female');
  await dashboard.getByLabel('Core Heuristics').fill('Be brief.');
  await dashboard.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dashboard).toHaveURL(/\/personality$/);
  await expect(dashboard.getByText(NAME, { exact: true })).toBeVisible();
  await expect(dashboard.getByText('Keeps the notes in order')).toBeVisible();
  expect(await personalities(api)).toMatchObject([{ systemPrompt: 'Be brief.', sex: 'female' }]);

  // Again at its own address, as after a reload
  await dashboard.getByTitle(`Edit ${NAME}`).click();
  await expect(dashboard).toHaveURL(/\/personality\/[^/]+\/edit$/);
  await dashboard.reload();
  await expect(dashboard.getByLabel('Identity', { exact: true })).toHaveValue(NAME);
  await expect(dashboard.getByLabel('Core Heuristics')).toHaveValue('Be brief.');
  await dashboard.getByLabel('Identity', { exact: true }).fill(`${NAME} II`);
  await dashboard.getByLabel('Core Heuristics').fill('Be brief, and kind.');
  await dashboard.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dashboard.getByText(`${NAME} II`, { exact: true })).toBeVisible();
  expect(await personalities(api)).toMatchObject([
    { name: `${NAME} II`, systemPrompt: 'Be brief, and kind.', sex: 'female' },
  ]);

  await dashboard.getByTitle(`Delete ${NAME} II`).click();
  await dashboard.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(dashboard.getByText(`${NAME} II`, { exact: true })).toHaveCount(0);
  expect(await personalities(api)).toEqual([]);
});

test('keeps what was typed when the server refuses it', async ({ dashboard, api }) => {
  await dashboard.route('**/api/v1/soul/personalities', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fulfill({ status: 503, json: { error: 'Database not available' } });
  });
  await dashboard.goto('/personality/new');
  const save = dashboard.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await dashboard.getByLabel('Identity', { exact: true }).fill(NAME);
  await dashboard.getByLabel('Core Heuristics').fill('Not to be lost');
  await save.click();
  await expect(dashboard.getByText('Database not available').first()).toBeVisible();
  await expect(dashboard).toHaveURL(/\/personality\/new$/);
  await expect(dashboard.getByLabel('Core Heuristics')).toHaveValue('Not to be lost');
  expect(await personalities(api)).toEqual([]);
});
