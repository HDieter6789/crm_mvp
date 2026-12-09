import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { deleteEntityCascade } from "../../../src/server/entities/deleteCascade";

// #79: detail pages for Company (/companies/[id]) and Deal (/deals/[id]),
// cross links Person ↔ Company ↔ Deal, breadcrumbs, 404 for unknown IDs,
// stage change on the deal page (same deal.update as the kanban), tasks on
// the detail pages, no horizontal overflow at 390 px. A linked QA company,
// person and deal (prefix QA-DP-<ts>) are created via tRPC and removed with
// deleteEntityCascade in afterAll, followed by a leftover check.
//
// Set DETAIL_SCREENSHOTS_DIR (e.g. /tmp) to also save screenshots of the
// new pages at 1440 and 390 px.

const TS = Date.now();
const PREFIX = `QA-DP-${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;
const screenshotDir = process.env.DETAIL_SCREENSHOTS_DIR;

const db = new PrismaClient();
let context: BrowserContext;
let page: Page;
let api: APIRequestContext;

const company = { id: "", name: `${PREFIX} Firma GmbH` };
const person = { id: "", firstName: `${PREFIX}-Vorname`, lastName: "Detail", email: `qa+${rand()}@example.com` };
const deal = { id: "", title: `${PREFIX} Deal` };

async function trpc<T>(path: string, input: unknown): Promise<T> {
  const res = await api.post(`/api/trpc/${path}`, { data: { json: input } });
  expect(res.status(), `${path}: ${await res.text()}`).toBe(200);
  return (await res.json()).result.data.json as T;
}

async function login(p: Page) {
  await p.goto("/login");
  await p.locator("#email").fill(email!);
  await p.locator("#password").fill(password!);
  await p.getByRole("button", { name: "Anmelden" }).click();
  await p.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
}

// Page and <main> (overflow-y-auto, so it would scroll sideways on its own).
async function horizontalOverflow(p: Page): Promise<number> {
  return p.evaluate(() =>
    Math.max(
      ...[document.documentElement, document.querySelector("main")].map((el) =>
        el ? el.scrollWidth - el.clientWidth : 0
      )
    )
  );
}

const breadcrumb = (p: Page) => p.getByRole("navigation", { name: "breadcrumb" });
const h1 = (p: Page) => p.locator("main h1").first();

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  context = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  page = await context.newPage();
  api = context.request;
  await login(page);

  company.id = (await trpc<{ id: string }>("company.create", { name: company.name })).id;
  person.id = (
    await trpc<{ id: string }>("person.create", {
      firstName: person.firstName,
      lastName: person.lastName,
      email: person.email,
      companyId: company.id,
    })
  ).id;
  deal.id = (
    await trpc<{ id: string }>("deal.create", {
      title: deal.title,
      amount: 1234,
      stage: "LEAD",
      companyId: company.id,
      personId: person.id,
    })
  ).id;
});

test.afterAll(async () => {
  await context?.close();
  const ids = [deal.id, person.id, company.id].filter(Boolean);
  for (const [type, id] of [
    ["DEAL", deal.id],
    ["PERSON", person.id],
    ["COMPANY", company.id],
  ] as const) {
    if (id) await db.$transaction((tx) => deleteEntityCascade(tx, type, id));
  }
  const leftovers = {
    companies: await db.company.count({ where: { name: { startsWith: PREFIX } } }),
    persons: await db.person.count({ where: { firstName: { startsWith: PREFIX } } }),
    deals: await db.deal.count({ where: { title: { startsWith: PREFIX } } }),
    activityEvents: await db.activityEvent.count({ where: { entityId: { in: ids } } }),
    tasks: await db.task.count({
      where: {
        OR: [
          { relatedEntityId: { in: ids } },
          { personId: { in: ids } },
          { title: { startsWith: PREFIX } },
        ],
      },
    }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: ids } } }),
  };
  await db.$disconnect();
  console.log(`[detail-pages-cleanup] ${PREFIX}: leftovers=${JSON.stringify(leftovers)}`);
  expect(leftovers).toEqual({
    companies: 0,
    persons: 0,
    deals: 0,
    activityEvents: 0,
    tasks: 0,
    customFieldValues: 0,
  });
});

test("Firmenliste → Firma → Person → Firma → Deal, zurück über Breadcrumbs", async () => {
  await page.goto("/contacts");
  await page.getByRole("tab", { name: "Firmen" }).click();
  await page.getByRole("link", { name: company.name, exact: true }).click();
  await page.waitForURL(`**/companies/${company.id}`);
  await expect(h1(page)).toHaveText(company.name);

  // Company page lists the linked person and deal.
  await page.getByRole("link", { name: `${person.firstName} ${person.lastName}` }).click();
  await page.waitForURL(`**/contacts/${person.id}`);
  await expect(breadcrumb(page)).toContainText(`${person.firstName} ${person.lastName}`);

  // Person page links back to the company.
  await page.getByRole("link", { name: company.name, exact: true }).click();
  await page.waitForURL(`**/companies/${company.id}`);

  await page.getByRole("link", { name: deal.title, exact: true }).click();
  await page.waitForURL(`**/deals/${deal.id}`);
  await expect(h1(page)).toHaveText(deal.title);
  await expect(page.getByRole("link", { name: `${person.firstName} ${person.lastName}` })).toBeVisible();

  // Deal → company cross link, then back via breadcrumbs.
  await page.getByRole("main").getByRole("link", { name: company.name, exact: true }).click();
  await page.waitForURL(`**/companies/${company.id}`);
  await breadcrumb(page).getByRole("link", { name: "Firmen" }).click();
  await page.waitForURL((url) => url.pathname === "/contacts");
  await expect(page.getByRole("tab", { name: "Firmen" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("link", { name: company.name, exact: true })).toBeVisible();
});

test("Kanban-Karte und Tabellenzeile führen zum Deal, Breadcrumb zurück zu Deals", async () => {
  await page.goto("/deals");
  const card = page.locator('[data-slot="card"]').filter({ hasText: deal.title });
  await card.getByText(deal.title, { exact: true }).click();
  await page.waitForURL(`**/deals/${deal.id}`);
  await expect(h1(page)).toHaveText(deal.title);

  await breadcrumb(page).getByRole("link", { name: "Deals" }).click();
  await page.waitForURL((url) => url.pathname === "/deals");

  await page.getByRole("tab", { name: "Tabelle" }).click();
  await page.getByRole("row").filter({ hasText: deal.title }).getByRole("link", { name: deal.title }).click();
  await page.waitForURL(`**/deals/${deal.id}`);

  // Person detail page has a breadcrumb back to the contacts list.
  await page.goto(`/contacts/${person.id}`);
  await breadcrumb(page).getByRole("link", { name: "Kontakte" }).click();
  await page.waitForURL((url) => url.pathname === "/contacts");
});

test("Stage-Select auf der Kanban-Karte navigiert nicht", async () => {
  await page.goto("/deals");
  const card = page.locator('[data-slot="card"]').filter({ hasText: deal.title });
  await card.getByRole("combobox").click();
  await expect(page.getByRole("option", { name: "Qualifiziert", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/deals$/);
});

test("Stage-Wechsel auf der Deal-Seite bleibt nach Reload erhalten", async () => {
  await page.goto(`/deals/${deal.id}`);
  const stage = page.getByRole("combobox", { name: "Stage" });
  await expect(stage).toContainText("Lead");
  await stage.click();
  await page.getByRole("option", { name: "Angebot", exact: true }).click();
  await expect(page.getByText("Stage aktualisiert.")).toBeVisible();

  await page.reload();
  await expect(page.getByRole("combobox", { name: "Stage" })).toContainText("Angebot");
  expect((await db.deal.findUniqueOrThrow({ where: { id: deal.id } })).stage).toBe("PROPOSAL");
});

test("Aufgaben auf Deal- und Firmenseite anlegen und abhaken", async () => {
  for (const [path, title] of [
    [`/deals/${deal.id}`, `${PREFIX} Deal-Aufgabe`],
    [`/companies/${company.id}`, `${PREFIX} Firmen-Aufgabe`],
  ] as const) {
    await page.goto(path);
    // The new task also shows up in the timeline; act on the tasks card.
    const tasksCard = page.locator('[data-slot="card"]').filter({ hasText: "Offene Aufgaben" });
    await tasksCard.getByPlaceholder("Neue Aufgabe…").fill(title);
    await tasksCard.getByRole("button", { name: "Aufgabe hinzufügen" }).click();
    const item = tasksCard.getByRole("listitem").filter({ hasText: title });
    await expect(item).toBeVisible();
    await item.getByRole("checkbox").click();
    await expect(tasksCard.getByText("1 erledigt")).toBeVisible();
    await expect(page.getByRole("main").getByText(`Aufgabe: ${title} (erledigt)`)).toBeVisible();
  }
  const tasks = await db.task.findMany({ where: { title: { startsWith: PREFIX } } });
  expect(tasks.map((t) => [t.relatedEntityType, t.relatedEntityId, t.done]).sort()).toEqual(
    [
      ["COMPANY", company.id, true],
      ["DEAL", deal.id, true],
    ].sort()
  );
});

test("Detailseiten ohne axe-Verstöße (serious/critical), Timeline-Filter deutsch", async () => {
  for (const path of [`/companies/${company.id}`, `/deals/${deal.id}`, `/contacts/${person.id}`]) {
    await page.goto(path);
    await expect(h1(page)).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("combobox", { name: "Timeline filtern" })).toContainText("Alle");
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
      .analyze();
    const violations = results.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => ({ id: v.id, targets: v.nodes.slice(0, 5).map((n) => n.target.join(" ")) }));
    expect(violations, `${path}: ${JSON.stringify(violations, null, 2)}`).toEqual([]);
  }
});

test("Unbekannte ID liefert 404", async () => {
  for (const [path, text] of [
    ["/companies/qa-unknown-id", "Firma nicht gefunden"],
    ["/deals/qa-unknown-id", "Deal nicht gefunden"],
  ] as const) {
    const res = await page.goto(path);
    expect(res?.status(), path).toBe(404);
    await expect(h1(page)).toHaveText(text);
  }
});

test("390 px: kein horizontaler Overflow auf den Detailseiten", async ({ browser }, testInfo) => {
  const mobile = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const m = await mobile.newPage();
    await login(m);
    for (const path of [`/companies/${company.id}`, `/deals/${deal.id}`, `/contacts/${person.id}`]) {
      await m.goto(path);
      await expect(h1(m)).toBeVisible();
      await m.waitForLoadState("networkidle");
      expect(await horizontalOverflow(m), path).toBeLessThanOrEqual(0);
    }
    if (screenshotDir) {
      for (const [name, path] of [
        ["company", `/companies/${company.id}`],
        ["deal", `/deals/${deal.id}`],
      ] as const) {
        await m.goto(path);
        await m.waitForLoadState("networkidle");
        await m.screenshot({ path: `${screenshotDir}/detail-${name}-390.png`, fullPage: true });
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(path);
        await page.waitForLoadState("networkidle");
        await page.screenshot({ path: `${screenshotDir}/detail-${name}-1440.png`, fullPage: true });
      }
    }
  } finally {
    await mobile.close();
  }
});
