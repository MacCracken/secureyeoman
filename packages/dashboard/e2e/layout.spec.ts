/** No page is wider than the window, on a desk or on a phone, in the light or in the dark. */

import { test, expect, title } from './helpers';

/** The address of a page or tab, and a text that only this one shows. */
const PAGES = [
  ['/mission-control', 'Resource Monitoring'],
  ['/mission-control?tab=costs', 'Provider Breakdown'],
  ['/mission-control?tab=full', 'Task Performance'],
  ['/chat', 'Chat with'],
  ['/security', 'Recent Security Events'],
  ['/security?tab=autonomy', 'Audit Wizard'],
  ['/security?tab=risk', 'Risk Overview'],
  ['/automation?tab=workflows', 'New Workflow'],
  ['/personality', 'Personalities'],
  ['/personality/new', 'Create Personality'],
  ['/skills', 'Add Skill'],
  ['/skills?tab=marketplace', 'YEOMAN Skills'],
  ['/connections', 'Featured MCP Servers'],
  ['/connections?tab=routing', 'Routing Rules'],
  ['/settings', 'Log Retention'],
  ['/settings?tab=security', 'Prompt Security'],
  ['/settings?tab=roles', 'Roles & Permissions'],
] as const;

for (const [width, theme] of [
  [1280, 'dark'],
  [390, 'light'],
] as const) {
  test(`at ${width} pixels, ${theme}`, async ({ dashboard }) => {
    test.setTimeout(180_000);
    await dashboard.setViewportSize({ width, height: 844 });
    await dashboard.addInitScript((id) => {
      localStorage.setItem('theme', id);
    }, theme);
    await dashboard.goto('/');
    await expect(title(dashboard)).toBeVisible();

    const wide: Record<string, number> = {};
    for (const [path, text] of PAGES) {
      // As a link does it: loading the app anew for each page would use up the 600 requests that
      // the core answers in a minute, and the specs after this one would be refused.
      await dashboard.evaluate((to) => {
        history.pushState(null, '', to);
        dispatchEvent(new PopStateEvent('popstate'));
      }, path);
      await expect(
        dashboard.locator('main').getByText(text).filter({ visible: true }).first(),
        path
      ).toBeVisible();
      await dashboard.waitForTimeout(500); // for the data that come after the text
      const taken = await dashboard.evaluate(() => document.documentElement.scrollWidth);
      if (taken > width) wide[path] = taken;
    }
    expect(wide).toEqual({});
  });
}
