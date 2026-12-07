import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Smoke loop: login + every main page renders (h1 visible), loads < 3 s,
// no console errors / pageerrors / HTTP 5xx. Contact/deal create+delete is
// covered by a1-core.spec.ts (run together in the smoke loop).

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

const PAGES = [
  "/dashboard",
  "/contacts",
  "/deals",
  "/sequences",
  "/smart-views",
  "/workflows",
  "/settings/data-model",
  "/settings/integrations",
];

const consoleErrors: string[] = [];
const serverErrors: string[] = [];
let context: BrowserContext;
let page: Page;

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  context = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  page = await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(msg.text())) return;
    consoleErrors.push(`${page.url()}: ${msg.text()}`);
  });
  page.on("pageerror", (err) => consoleErrors.push(`${page.url()}: pageerror ${err.message}`));
  page.on("response", (res) => {
    if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });
});

test.afterAll(async () => {
  await context?.close();
});

test("Login als ADMIN → /dashboard", async () => {
  await page.goto("/login");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
});

for (const path of PAGES) {
  test(`Hauptseite ${path} lädt < 3 s mit Überschrift`, async () => {
    const start = Date.now();
    const res = await page.goto(path);
    expect(res?.status(), `status ${path}`).toBeLessThan(400);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    const ms = Date.now() - start;
    test.info().annotations.push({ type: "load-ms", description: `${path}: ${ms}` });
    expect(new URL(page.url()).pathname, "no redirect to login").toBe(path);
    expect(ms, `load time ${path}`).toBeLessThan(3000);
  });
}

test("keine Konsolenfehler, pageerrors oder HTTP-5xx", async () => {
  expect(consoleErrors, "console errors").toEqual([]);
  expect(serverErrors, "HTTP 5xx").toEqual([]);
});
