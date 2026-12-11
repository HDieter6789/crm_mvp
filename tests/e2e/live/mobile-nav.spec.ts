import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// #51: below md the sidebar is hidden; a burger button in the top bar opens a
// sheet with the same nav entries. Mobile (390×844): every main page is
// reachable through the menu, the menu closes on navigation / Escape /
// outside click, no horizontal scrolling, no console errors. Desktop (1440):
// burger hidden, sidebar as before.

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

// Expected sidebar entries (label → path), kept independent of the app's nav
// definition on purpose.
const NAV = [
  ["Dashboard", "/dashboard"],
  ["Smart Views", "/smart-views"],
  ["Kontakte", "/contacts"],
  ["Deals", "/deals"],
  ["Aufgaben", "/tasks"],
  ["Sequenzen", "/sequences"],
  ["Workflows", "/workflows"],
  ["Datenmodell", "/settings/data-model"],
  ["Integrationen", "/settings/integrations"],
] as const;

const MENU_BUTTON = { name: "Navigation öffnen" };

async function login(page: Page) {
  await page.goto("/login");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
}

// Page and <main> (overflow-y-auto, so it would scroll sideways on its own).
async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() =>
    Math.max(
      ...[document.documentElement, document.querySelector("main")].map((el) =>
        el ? el.scrollWidth - el.clientWidth : 0
      )
    )
  );
}

test.describe("Mobile Navigation 390×844", () => {
  test.describe.configure({ mode: "serial" });

  const consoleErrors: string[] = [];
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }, testInfo) => {
    test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
    context = await browser.newContext({
      baseURL: testInfo.project.use.baseURL,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      if (/Failed to load resource: the server responded with a status of 4\d\d/.test(msg.text())) return;
      consoleErrors.push(`${page.url()}: ${msg.text()}`);
    });
    page.on("pageerror", (err) => consoleErrors.push(`${page.url()}: pageerror ${err.message}`));
    await login(page);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("Sidebar ausgeblendet, Menü-Button sichtbar und beschriftet", async () => {
    await expect(page.locator("aside")).toBeHidden();
    const burger = page.getByRole("button", MENU_BUTTON);
    await expect(burger).toBeVisible();
    await expect(burger).toHaveAttribute("aria-expanded", "false");
  });

  test("Menü öffnet Dialog mit allen Nav-Einträgen, Fokus im Dialog", async () => {
    const burger = page.getByRole("button", MENU_BUTTON);
    await burger.click();
    const dialog = page.getByRole("dialog", { name: "Navigation" });
    await expect(dialog).toBeVisible();
    // The modal sheet hides the rest of the page from the a11y tree.
    await expect(page.getByRole("button", { ...MENU_BUTTON, includeHidden: true })).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    for (const [label, path] of NAV) {
      await expect(dialog.getByRole("link", { name: label, exact: true })).toHaveAttribute("href", path);
    }
    await expect
      .poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);
  });

  test("Escape schließt, Fokus zurück auf Menü-Button", async () => {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Navigation" })).toBeHidden();
    await expect(page.getByRole("button", MENU_BUTTON)).toBeFocused();
  });

  test("Klick daneben schließt", async () => {
    await page.getByRole("button", MENU_BUTTON).click();
    const dialog = page.getByRole("dialog", { name: "Navigation" });
    await expect(dialog).toBeVisible();
    // Right edge of the viewport is outside the left-hand sheet.
    await page.mouse.click(380, 600);
    await expect(dialog).toBeHidden();
  });

  for (const [label, path] of NAV) {
    test(`${label} über das Menü erreichbar (${path}), kein horizontales Scrollen`, async () => {
      await page.getByRole("button", MENU_BUTTON).click();
      const dialog = page.getByRole("dialog", { name: "Navigation" });
      await dialog.getByRole("link", { name: label, exact: true }).click();
      await page.waitForURL((url) => url.pathname === path);
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await horizontalOverflow(page), `horizontal overflow on ${path}`).toBeLessThanOrEqual(0);
    });
  }

  test("aktive Seite im Menü markiert", async () => {
    await page.getByRole("button", MENU_BUTTON).click();
    const dialog = page.getByRole("dialog", { name: "Navigation" });
    await expect(dialog.getByRole("link", { name: "Integrationen", exact: true })).toHaveAttribute(
      "aria-current",
      "page"
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("keine Konsolenfehler", async () => {
    expect(consoleErrors, "console errors").toEqual([]);
  });
});

test.describe("Desktop 1440", () => {
  test("Menü-Button unsichtbar, Sidebar sichtbar", async ({ browser }, testInfo) => {
    test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
    const context = await browser.newContext({
      baseURL: testInfo.project.use.baseURL,
      viewport: { width: 1440, height: 900 },
    });
    try {
      const page = await context.newPage();
      await login(page);
      await expect(page.getByRole("button", MENU_BUTTON)).toBeHidden();
      const sidebar = page.locator("aside");
      await expect(sidebar).toBeVisible();
      for (const [label, path] of NAV) {
        await expect(sidebar.getByRole("link", { name: label, exact: true })).toHaveAttribute("href", path);
      }
    } finally {
      await context.close();
    }
  });
});
