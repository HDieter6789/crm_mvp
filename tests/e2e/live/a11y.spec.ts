import AxeBuilder from "@axe-core/playwright";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// axe-core scan of the main pages: no "serious" or "critical" violations.
// Known violations that are not fixed yet are listed in KNOWN_EXCEPTIONS
// (rule id per path, with reason) and filtered out — anything new fails.

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

const PAGES = [
  "/dashboard",
  "/contacts",
  "/deals",
  "/workflows",
  "/smart-views",
  "/sequences",
  "/settings",
] as const;

/**
 * Documented exceptions: path → axe rule ids that are tolerated for now.
 * Keep this list short and give every entry a reason.
 */
const KNOWN_EXCEPTIONS: Partial<Record<(typeof PAGES)[number], Record<string, string>>> = {};

async function login(page: Page) {
  await page.goto("/login");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
}

test.describe("Barrierefreiheit (axe: serious/critical)", () => {
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }, testInfo) => {
    test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
    context = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
    page = await context.newPage();
    await login(page);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  for (const path of PAGES) {
    test(`${path} ohne serious/critical-Verstöße`, async () => {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      await expect(page.locator("main h1").first()).toBeVisible();

      const results = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
        .analyze();
      const allowed = KNOWN_EXCEPTIONS[path] ?? {};
      const violations = results.violations
        .filter((v) => v.impact === "serious" || v.impact === "critical")
        .filter((v) => !(v.id in allowed))
        .map((v) => ({
          id: v.id,
          impact: v.impact,
          help: v.help,
          targets: v.nodes.slice(0, 5).map((n) => n.target.join(" ")),
        }));
      expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
    });
  }
});
