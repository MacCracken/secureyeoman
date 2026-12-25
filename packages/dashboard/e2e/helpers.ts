/**
 * What the browser specs share: one signed-in session, a page that must not break, and the API for
 * what a spec needs before it starts and removes when it is done.
 *
 * The specs run against a core that serves the dashboard, on a database of their own:
 *
 *   E2E_BASE_URL=http://127.0.0.1:18789 E2E_ADMIN_PASSWORD=... npx playwright test
 *
 * Nothing outside is reached. A spec that needs a language model brings its own (see chat.spec.ts).
 */

import { test as base, expect, type Page } from 'playwright/test';

export const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD || 'test-admin-password-32chars!!';

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

/** The core allows five sign-ins a minute, so a refused one waits until it may try again. */
async function signIn(baseURL: string): Promise<Tokens> {
  for (;;) {
    const res = await fetch(`${baseURL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Remembered, the access token outlives the run and is never refreshed in it
      body: JSON.stringify({ password: ADMIN_PASSWORD, rememberMe: true }),
    });
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after')) || 10;
      await new Promise((done) => setTimeout(done, wait * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`Sign-in failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as Tokens;
  }
}

/** Asks the core as the administrator; what is not a success fails the test. */
export type Api = <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>;

interface TestFixtures {
  /** Fails the test when the page throws, or asks for what the core's security policy blocks. */
  sound: void;
  /** `page`, signed in. */
  dashboard: Page;
}

interface WorkerFixtures {
  session: Tokens;
  api: Api;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  session: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, info) => {
      await use(await signIn(info.project.use.baseURL!));
    },
    { scope: 'worker', timeout: 90_000 },
  ],

  api: [
    async ({ session }, use, info) => {
      await use(async <T>(method: string, path: string, body?: unknown) => {
        const res = await fetch(`${info.project.use.baseURL}/api/v1${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
        return (text ? JSON.parse(text) : undefined) as T;
      });
    },
    { scope: 'worker' },
  ],

  sound: [
    async ({ page }, use) => {
      const faults: string[] = [];
      page.on('pageerror', (error) => faults.push(String(error)));
      page.on('console', (message) => {
        if (message.type() === 'error' && message.text().includes('Content Security Policy')) {
          faults.push(message.text());
        }
      });
      await use();
      expect(faults).toEqual([]);
    },
    { auto: true },
  ],

  dashboard: async ({ page, session }, use) => {
    await page.addInitScript(({ accessToken, refreshToken }) => {
      localStorage.setItem('accessToken', accessToken);
      localStorage.setItem('refreshToken', refreshToken);
    }, session);
    await use(page);
  },
});

export { expect };

/** The title of the page that is shown. */
export const title = (page: Page) =>
  page.locator('main').getByRole('heading', { level: 1 }).first();
