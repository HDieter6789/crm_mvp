import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { deleteEntityCascade } from "../../../src/server/entities/deleteCascade";

// #76: the "Neuer Kontakt" / "Neuer Deal" dialogs capture the core fields
// (person: phone, job title, company; deal: stage, company, person), every
// field is reachable via its visible label, and both dialogs stay usable at
// 390 px. Also covers the German stage label on the kanban card select (#80).
// Records carry the per-run prefix QA-CF-<ts> and are removed in afterAll.

const TS = Date.now();
const PREFIX = `QA-CF-${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

const db = new PrismaClient();

const company = { id: "", name: `${PREFIX} Firma` };
const person = {
  firstName: `${PREFIX}`,
  lastName: "Kontakt",
  email: `qa+${rand()}@example.com`,
  phone: "+49 30 1234567",
  jobTitle: "Einkaufsleitung",
};
const deal = { title: `${PREFIX} Deal`, amount: "4321" };
const mobilePerson = { firstName: `${PREFIX}-M`, lastName: "Mobil", phone: "+49 89 7654321" };
const mobileDeal = { title: `${PREFIX} Deal Mobil`, amount: "99" };

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;
const consoleErrors: string[] = [];

function track(p: Page) {
  p.on("console", (msg) => {
    if (msg.type() !== "error") return;
    // Deliberate 4xx (invalid e-mail below) are asserted via the toast.
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(msg.text())) return;
    consoleErrors.push(`${p.url()}: ${msg.text()}`);
  });
  p.on("pageerror", (err) => consoleErrors.push(`${p.url()}: pageerror ${err.message}`));
}

async function login(p: Page) {
  await p.goto("/login");
  await p.locator("#email").fill(email!);
  await p.locator("#password").fill(password!);
  await p.getByRole("button", { name: "Anmelden" }).click();
  await p.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
}

async function choose(p: Page, label: string, option: string) {
  await p.getByRole("dialog").getByLabel(label, { exact: true }).click();
  await p.getByRole("option", { name: option, exact: true }).click();
}

function kanbanColumn(p: Page, heading: string) {
  return p
    .locator('div[class*="min-w-[220px]"]')
    .filter({ has: p.locator("h3", { hasText: new RegExp(`^${heading}$`) }) });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  context = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  page = await context.newPage();
  track(page);
  api = context.request;
  await login(page);

  const res = await api.post("/api/trpc/company.create", { data: { json: { name: company.name } } });
  expect(res.status()).toBe(200);
  company.id = (await res.json()).result.data.json.id;
});

test.afterAll(async () => {
  await context?.close();
  const [companies, people, deals] = await Promise.all([
    db.company.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.person.findMany({
      where: { OR: [{ firstName: { startsWith: PREFIX } }, { email: person.email }] },
      select: { id: true },
    }),
    db.deal.findMany({ where: { title: { startsWith: PREFIX } }, select: { id: true } }),
  ]);
  const dealIds = deals.map((d) => d.id);
  const personIds = people.map((p) => p.id);
  const companyIds = companies.map((c) => c.id);
  const entityIds = [...dealIds, ...personIds, ...companyIds];
  // Same cascade as the app (#77): deals, then people, then companies.
  for (const id of dealIds) await db.$transaction((tx) => deleteEntityCascade(tx, "DEAL", id));
  for (const id of personIds) await db.$transaction((tx) => deleteEntityCascade(tx, "PERSON", id));
  for (const id of companyIds) await db.$transaction((tx) => deleteEntityCascade(tx, "COMPANY", id));
  const leftovers = {
    companies: await db.company.count({ where: { name: { startsWith: PREFIX } } }),
    persons: await db.person.count({ where: { firstName: { startsWith: PREFIX } } }),
    deals: await db.deal.count({ where: { title: { startsWith: PREFIX } } }),
    activityEvents: await db.activityEvent.count({ where: { entityId: { in: entityIds } } }),
    tasks: await db.task.count({ where: { relatedEntityId: { in: entityIds } } }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: entityIds } } }),
  };
  await db.$disconnect();
  console.log(`[create-fields-cleanup] ${PREFIX}: leftovers=${JSON.stringify(leftovers)}`);
  expect(leftovers).toEqual({
    companies: 0,
    persons: 0,
    deals: 0,
    activityEvents: 0,
    tasks: 0,
    customFieldValues: 0,
  });
});

test("Neuer Kontakt: Telefon, Position, Firma → Liste, Detailseite, nach Reload", async () => {
  await page.goto("/contacts");
  await page.getByRole("button", { name: "Neuer Kontakt" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Vorname").fill(person.firstName);
  await dialog.getByLabel("Nachname").fill(person.lastName);
  await dialog.getByLabel("E-Mail").fill("keine-mail");
  await dialog.getByLabel("Telefon").fill(person.phone);
  await dialog.getByLabel("Position").fill(person.jobTitle);
  await choose(page, "Firma", company.name);

  // Server validation (person.create) → readable message, dialog stays open.
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.getByText(/^E-Mail: /)).toBeVisible();
  await expect(page.getByText(/"path"|"code"/)).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await dialog.getByLabel("E-Mail").fill(person.email);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(dialog).toBeHidden();

  const stored = await db.person.findFirstOrThrow({ where: { email: person.email } });
  expect(stored).toMatchObject({
    firstName: person.firstName,
    phone: person.phone,
    jobTitle: person.jobTitle,
    companyId: company.id,
  });

  const row = page.getByRole("row").filter({ hasText: `${person.firstName} ${person.lastName}` });
  await expect(row).toContainText(company.name);
  await expect(row).toContainText(person.phone);

  await row.getByRole("link", { name: `${person.firstName} ${person.lastName}` }).click();
  await page.waitForURL(`**/contacts/${stored.id}`);
  // Second pass after a reload: persisted, not just optimistic UI state.
  for (let i = 0; i < 2; i++) {
    await expect(page.getByText(person.phone, { exact: true })).toBeVisible();
    await expect(page.getByText(company.name, { exact: true })).toBeVisible();
    await expect(page.getByText(person.jobTitle, { exact: true })).toBeVisible();
    await page.reload();
  }
});

test("Neuer Deal: Stage + Firma + Person → richtige Kanban-Spalte, Firma auf der Karte", async () => {
  await page.goto("/deals");
  await page.getByRole("button", { name: "Neuer Deal" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Titel").fill(deal.title);
  await dialog.getByLabel("Betrag (€)").fill(deal.amount);
  // Default stage, German label.
  await expect(dialog.getByLabel("Stage").locator('[data-slot="select-value"]')).toHaveText("Lead");
  await choose(page, "Stage", "Angebot");
  await choose(page, "Firma", company.name);
  await choose(page, "Person", `${person.firstName} ${person.lastName}`);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(dialog).toBeHidden();

  const stored = await db.deal.findFirstOrThrow({ where: { title: deal.title } });
  expect(stored.stage).toBe("PROPOSAL");
  expect(stored.companyId).toBe(company.id);
  expect(stored.personId).not.toBeNull();

  for (let i = 0; i < 2; i++) {
    const card = kanbanColumn(page, "Angebot").locator('[data-slot="card"]').filter({ hasText: deal.title });
    await expect(card).toBeVisible();
    await expect(card).toContainText(company.name);
    // #80 (Mitnahme): the card's stage select shows the German label.
    await expect(card.getByRole("combobox").locator('[data-slot="select-value"]')).toHaveText("Angebot");
    await page.reload();
  }
});

test("Mobil 390×844: beide Dialoge vollständig bedienbar", async ({ browser }, testInfo) => {
  const mobile = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const m = await mobile.newPage();
  track(m);
  try {
    await login(m);

    const fitsViewport = async () => {
      const box = await m.getByRole("dialog").boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    };

    await m.goto("/contacts");
    await m.getByRole("button", { name: "Neuer Kontakt" }).click();
    let dialog = m.getByRole("dialog");
    await fitsViewport();
    await dialog.getByLabel("Vorname").fill(mobilePerson.firstName);
    await dialog.getByLabel("Nachname").fill(mobilePerson.lastName);
    await dialog.getByLabel("Telefon").fill(mobilePerson.phone);
    await dialog.getByLabel("Position").fill("Mobil");
    await choose(m, "Firma", company.name);
    await dialog.getByRole("button", { name: "Erstellen" }).click();
    await expect(dialog).toBeHidden();
    const p = await db.person.findFirstOrThrow({ where: { firstName: mobilePerson.firstName } });
    expect(p).toMatchObject({ phone: mobilePerson.phone, companyId: company.id });

    await m.goto("/deals");
    await m.getByRole("button", { name: "Neuer Deal" }).click();
    dialog = m.getByRole("dialog");
    await fitsViewport();
    await dialog.getByLabel("Titel").fill(mobileDeal.title);
    await dialog.getByLabel("Betrag (€)").fill(mobileDeal.amount);
    await choose(m, "Stage", "Qualifiziert");
    await choose(m, "Firma", company.name);
    await dialog.getByRole("button", { name: "Erstellen" }).click();
    await expect(dialog).toBeHidden();
    const d = await db.deal.findFirstOrThrow({ where: { title: mobileDeal.title } });
    expect(d).toMatchObject({ stage: "QUALIFIED", companyId: company.id });
  } finally {
    await mobile.close();
  }
  expect(consoleErrors).toEqual([]);
});
