/** The core behind the dashboard. */

import { test, expect } from './helpers';

test('the core is healthy, and answers no stranger', async ({ request }) => {
  const health = await request.get('/health');
  expect(health.ok()).toBe(true);
  expect(await health.json()).toMatchObject({ status: 'ok', checks: { database: true } });

  const metrics = await request.get('/api/v1/metrics');
  expect(metrics.status()).toBe(401);
});
