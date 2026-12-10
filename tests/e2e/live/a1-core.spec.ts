import fs from "node:fs";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { PrismaClient } from "@prisma/client";

// Live test area A1: companies, people, deals, tasks against a running server
// (BASE_URL) backed by the LIVE database. Every record created here carries
// the per-run prefix QA-A1-<ts> and is removed again in afterAll — strictly
// filtered by the IDs/prefix of this run, never anything else.

const TS = Date.now();
const PREFIX = `QA-A1-${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);

// Local webhook catcher (scripts/webhook-catcher.mjs, loopback-only, logs to
// WEBHOOK_LOG): start with `npm run qa:catcher -- --ttl 3600 &` before the run,
// stop with `npm run qa:catcher:stop` afterwards.
const WEBHOOK_LOG = "/tmp/webhook-catcher.log";

const STAGE_LABELS = {
  LEAD: "Lead",
  QUALIFIED: "Qualifiziert",
  PROPOSAL: "Angebot",
  NEGOTIATION: "Verhandlung",
  CLOSED_WON: "Gewonnen",
  CLOSED_LOST: "Verloren",
} as const;
type Stage = keyof typeof STAGE_LABELS;

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

const db = new PrismaClient();

// IDs created in this run (filled as we go; afterAll also re-discovers by prefix).
const created = {
  companyIds: new Set<string>(),
  personIds: new Set<string>(),
  dealIds: new Set<string>(),
  taskIds: new Set<string>(),
};

// Browser-side problems collected over the whole run.
const consoleErrors: string[] = [];
const serverErrors: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;

// Shared test data.
const company = { id: "", name: `${PREFIX} Firma`, renamed: `${PREFIX} Firma GmbH` };
const person = {
  id: "",
  firstName: `${PREFIX}`,
  lastName: "Person",
  editedLastName: "Person-Bearbeitet",
  email: `qa+${rand()}@example.com`,
};
const dealWin = { id: "", title: `${PREFIX} Deal Gewinn`, amount: 1234.56 };
const dealZero = { id: "", title: `${PREFIX} Deal Null`, renamed: `${PREFIX} Deal Verloren`, amount: 0 };
const dealBig = { id: "", title: `${PREFIX} Deal Gross`, amount: 99999999.99 };
const taskTitle = `${PREFIX} Aufgabe`;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function track(p: Page) {
  p.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // Chrome logs every non-2xx fetch as a console error. Deliberate 4xx
    // (validation tests) are asserted explicitly; 5xx are caught below.
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(text)) return;
    consoleErrors.push(`${p.url()}: ${text}`);
  });
  p.on("pageerror", (err) => consoleErrors.push(`${p.url()}: pageerror ${err.message}`));
  p.on("response", (res) => {
    if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });
}

type TrpcResult = { status: number; data: unknown; error: { message?: string; data?: { code?: string } } | null };

async function trpcQuery(path: string, input?: unknown): Promise<TrpcResult> {
  const url =
    input === undefined
      ? `/api/trpc/${path}`
      : `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const res = await api.get(url);
  const body = await res.json();
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

async function trpcMutation(path: string, input: unknown): Promise<TrpcResult> {
  const res = await api.post(`/api/trpc/${path}`, { data: { json: input } });
  const body = await res.json();
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

function note(type: string, description: string) {
  test.info().annotations.push({ type, description });
}

function kanbanColumn(stage: Stage): Locator {
  return page
    .locator('div[class*="min-w-[220px]"]')
    .filter({ has: page.locator("h3", { hasText: new RegExp(`^${STAGE_LABELS[stage]}$`) }) });
}

function dealCard(title: string): Locator {
  return page.locator('[data-slot="card"]').filter({ hasText: title });
}

async function gotoDeals() {
  await page.goto("/deals");
  await expect(page.getByRole("heading", { name: "Deals", level: 1 })).toBeVisible();
  await expect(kanbanColumn("LEAD")).toBeVisible();
}

async function setStageViaUi(title: string, stage: Stage) {
  await dealCard(title).getByRole("combobox").click();
  await page.getByRole("option", { name: STAGE_LABELS[stage], exact: true }).click();
}

async function createDealViaUi(title: string, amount: string) {
  await page.getByRole("button", { name: "Neuer Deal" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Neuer Deal")).toBeVisible();
  await dialog.getByRole("textbox").fill(title);
  await dialog.getByRole("spinbutton").fill(amount);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  return dialog;
}

async function dealByTitle(title: string) {
  return db.deal.findFirst({ where: { title } });
}

function webhookLines(dealId: string) {
  if (!fs.existsSync(WEBHOOK_LOG)) return [];
  return fs
    .readFileSync(WEBHOOK_LOG, "utf8")
    .split("\n")
    .filter((l) => l.includes(`"dealId":"${dealId}"`));
}

// ---------------------------------------------------------------------------
// setup / teardown
// ---------------------------------------------------------------------------

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  context = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  page = await context.newPage();
  track(page);
  api = context.request;

  await page.goto("/login");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
});

test.afterAll(async () => {
  await context?.close();

  // Re-discover everything carrying this run's prefix (UI-created records
  // whose IDs we might not have captured), then delete strictly by ID.
  const [companies, people, deals] = await Promise.all([
    db.company.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.person.findMany({
      where: { OR: [{ firstName: { startsWith: PREFIX } }, { email: person.email }] },
      select: { id: true },
    }),
    db.deal.findMany({ where: { title: { startsWith: PREFIX } }, select: { id: true } }),
  ]);
  companies.forEach((c) => created.companyIds.add(c.id));
  people.forEach((p) => created.personIds.add(p.id));
  deals.forEach((d) => created.dealIds.add(d.id));

  const companyIds = [...created.companyIds];
  const personIds = [...created.personIds];
  const dealIds = [...created.dealIds];
  const entityIds = [...companyIds, ...personIds, ...dealIds];

  const taskWhere = {
    OR: [
      { id: { in: [...created.taskIds] } },
      { personId: { in: personIds } },
      { relatedEntityId: { in: entityIds } },
      { title: { startsWith: PREFIX } },
    ],
  };

  if (entityIds.length > 0 || created.taskIds.size > 0) {
    await db.task.deleteMany({ where: taskWhere });
    await db.activityEvent.deleteMany({ where: { entityId: { in: entityIds } } });
    await db.customFieldValue.deleteMany({ where: { entityId: { in: entityIds } } });
    await db.document.deleteMany({ where: { entityId: { in: entityIds } } });
    await db.erpExportLog.deleteMany({ where: { dealId: { in: dealIds } } });
    await db.onboardingProject.deleteMany({ where: { dealId: { in: dealIds } } });
    await db.deal.deleteMany({ where: { id: { in: dealIds } } });
    await db.person.deleteMany({ where: { id: { in: personIds } } });
    await db.company.deleteMany({ where: { id: { in: companyIds } } });
  }

  const leftovers = {
    tasks: await db.task.count({ where: taskWhere }),
    activityEvents: await db.activityEvent.count({ where: { entityId: { in: entityIds } } }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: entityIds } } }),
    erpExportLogs: await db.erpExportLog.count({ where: { dealId: { in: dealIds } } }),
    onboardingProjects: await db.onboardingProject.count({ where: { dealId: { in: dealIds } } }),
    deals: await db.deal.count({
      where: { OR: [{ id: { in: dealIds } }, { title: { startsWith: PREFIX } }] },
    }),
    persons: await db.person.count({
      where: { OR: [{ id: { in: personIds } }, { firstName: { startsWith: PREFIX } }] },
    }),
    companies: await db.company.count({
      where: { OR: [{ id: { in: companyIds } }, { name: { startsWith: PREFIX } }] },
    }),
  };
  await db.$disconnect();

  console.log(
    `[a1-cleanup] ${PREFIX}: deleted companies=${companyIds.length} persons=${personIds.length} ` +
      `deals=${dealIds.length}; leftovers=${JSON.stringify(leftovers)}`
  );
  expect(leftovers).toEqual({
    tasks: 0,
    activityEvents: 0,
    customFieldValues: 0,
    erpExportLogs: 0,
    onboardingProjects: 0,
    deals: 0,
    persons: 0,
    companies: 0,
  });
});

// ---------------------------------------------------------------------------
// Firmen
// ---------------------------------------------------------------------------

test("Firma: anlegen über /contacts → in Liste sichtbar", async () => {
  await page.goto("/contacts");
  await page.getByRole("tab", { name: "Firmen" }).click();
  await page.getByRole("button", { name: "Neue Firma" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill(company.name);
  await dialog.getByRole("button", { name: "Erstellen" }).click();

  await expect(page.getByText("Firma erstellt.")).toBeVisible();
  await expect(page.getByRole("cell", { name: company.name, exact: true })).toBeVisible();

  const row = await db.company.findFirst({ where: { name: company.name } });
  expect(row).not.toBeNull();
  company.id = row!.id;
  created.companyIds.add(company.id);
});

test("Firma: bearbeiten (tRPC, keine UI) → nach Reload persistiert", async () => {
  note("missing-feature", "Keine UI zum Bearbeiten von Firmen (/contacts → Firmen hat nur 'Neue Firma'). Bearbeitung nur via tRPC company.update.");
  const res = await trpcMutation("company.update", {
    id: company.id,
    name: company.renamed,
    industry: "QA-Branche",
    website: "https://qa.example.com",
  });
  expect(res.status).toBe(200);

  await page.reload();
  await page.getByRole("tab", { name: "Firmen" }).click();
  const row = page.getByRole("row").filter({ hasText: company.renamed });
  await expect(row).toBeVisible();
  await expect(row).toContainText("QA-Branche");
  await expect(row).toContainText("https://qa.example.com");

  const byId = await trpcQuery("company.getById", company.id);
  expect((byId.data as { name: string }).name).toBe(company.renamed);
});

test("Firma: löschen", async () => {
  note("missing-feature", "Keine Löschfunktion für Firmen (weder UI noch tRPC-Prozedur company.delete). Aufräumen erfolgt per Prisma in afterAll.");
  const res = await trpcMutation("company.delete", { id: company.id });
  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// Personen
// ---------------------------------------------------------------------------

test("Person: anlegen über /contacts → in Liste und Suche sichtbar", async () => {
  await page.goto("/contacts");
  await page.getByRole("button", { name: "Neuer Kontakt" }).click();
  const dialog = page.getByRole("dialog");
  const inputs = dialog.getByRole("textbox");
  await inputs.nth(0).fill(person.firstName);
  await inputs.nth(1).fill(person.lastName);
  await inputs.nth(2).fill(person.email);
  await dialog.getByRole("button", { name: "Erstellen" }).click();

  await expect(page.getByText("Kontakt erstellt.")).toBeVisible();
  const link = page.getByRole("link", { name: `${person.firstName} ${person.lastName}` });
  await expect(link).toBeVisible();

  await page.getByPlaceholder("Suche nach Name oder E-Mail…").fill(person.email);
  await expect(page.getByRole("row").filter({ hasText: person.email })).toHaveCount(1);

  const row = await db.person.findUnique({ where: { email: person.email } });
  expect(row).not.toBeNull();
  person.id = row!.id;
  created.personIds.add(person.id);
});

test("Person: Zuordnung zur QA-Firma + bearbeiten (tRPC) → Detailseite nach Reload", async () => {
  note("missing-feature", "Keine UI zum Bearbeiten einer Person und keine UI zur Firmenzuordnung (weder im Anlegen-Dialog noch auf /contacts/[id]). Nur via tRPC person.update.");
  const res = await trpcMutation("person.update", {
    id: person.id,
    lastName: person.editedLastName,
    jobTitle: "QA-Tester",
    phone: "+49 30 0000000",
    companyId: company.id,
  });
  expect(res.status).toBe(200);

  await page.goto(`/contacts/${person.id}`);
  await page.reload();
  await expect(page.getByRole("heading", { name: `${person.firstName} ${person.editedLastName}` })).toBeVisible();
  await expect(page.getByText("QA-Tester")).toBeVisible();
  await expect(page.getByText("+49 30 0000000")).toBeVisible();
  await expect(page.getByText(person.email)).toBeVisible();
  await expect(page.getByText(company.renamed)).toBeVisible();

  await page.goto("/contacts");
  const row = page.getByRole("row").filter({ hasText: person.email });
  await expect(row).toContainText(company.renamed);
  await expect(row).toContainText(person.editedLastName);
});

test("Person: optionale Felder leeren per update (\"\" und null → null, undefined → unverändert)", async () => {
  // Regression #12: person.update mapped `email: input.email || undefined`,
  // so an empty string meant "no change" and an e-mail could never be removed.
  const before = await db.person.findUnique({ where: { id: person.id } });
  try {
    const res = await trpcMutation("person.update", { id: person.id, email: "" });
    expect(res.status).toBe(200);
    let row = await db.person.findUnique({ where: { id: person.id } });
    expect(row!.email).toBeNull();
    // Fields not sent stay untouched.
    expect(row!.jobTitle).toBe(before!.jobTitle);
    expect(row!.companyId).toBe(before!.companyId);

    const res2 = await trpcMutation("person.update", { id: person.id, phone: null, jobTitle: "" });
    expect(res2.status).toBe(200);
    row = await db.person.findUnique({ where: { id: person.id } });
    expect(row!.phone).toBeNull();
    expect(row!.jobTitle).toBeNull();
  } finally {
    // Restore for later steps regardless of the outcome.
    await trpcMutation("person.update", {
      id: person.id,
      email: person.email,
      phone: before!.phone,
      jobTitle: before!.jobTitle,
    });
  }
  const restored = await db.person.findUnique({ where: { id: person.id } });
  expect(restored!.email).toBe(person.email);
});

test("Person: doppelte E-Mail wird sauber abgelehnt (409 CONFLICT statt 500)", async () => {
  // Regression #10: Person.email is @unique; Prisma P2002 must map to
  // CONFLICT with a readable message — for create and update.
  const res = await trpcMutation("person.create", {
    firstName: `${PREFIX}-Dup`,
    lastName: "Person",
    email: person.email,
  });
  expect(res.status).toBe(409);
  expect(res.error?.data?.code).toBe("CONFLICT");
  expect(res.error?.message).toBe("E-Mail existiert bereits.");

  // update: a second QA person trying to take over the same address.
  const other = await trpcMutation("person.create", {
    firstName: `${PREFIX}-Zweit`,
    lastName: "Person",
    email: `qa+${rand()}@example.com`,
  });
  expect(other.status).toBe(200);
  const otherId = (other.data as { id: string }).id;
  created.personIds.add(otherId);
  const upd = await trpcMutation("person.update", { id: otherId, email: person.email });
  expect(upd.status).toBe(409);
  expect(upd.error?.data?.code).toBe("CONFLICT");
  expect(upd.error?.message).toBe("E-Mail existiert bereits.");

  // UI: the create dialog shows the readable message, not the Prisma text.
  await page.goto("/contacts");
  await page.getByRole("button", { name: "Neuer Kontakt" }).click();
  const dialog = page.getByRole("dialog");
  const inputs = dialog.getByRole("textbox");
  await inputs.nth(0).fill(`${PREFIX}-DupUI`);
  await inputs.nth(1).fill("Person");
  await inputs.nth(2).fill(person.email);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "E-Mail existiert bereits." })).toBeVisible();
  await expect(page.getByText(/Unique constraint|prisma/i)).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("Unbekannte ID → 404 statt 500 (person/company/deal.getById + Detailseite)", async () => {
  // Regression #11: getById used findUniqueOrThrow without mapping P2025.
  for (const path of ["person.getById", "company.getById", "deal.getById"]) {
    const res = await trpcQuery(path, `${PREFIX}-does-not-exist`);
    expect(res.status, path).toBe(404);
    expect(res.error?.data?.code, path).toBe("NOT_FOUND");
  }
  const res = await page.goto(`/contacts/${PREFIX}-does-not-exist`);
  expect(res?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Kontakt nicht gefunden" })).toBeVisible();
});

test("Person: löschen", async () => {
  note("missing-feature", "Keine Löschfunktion für Personen (weder UI noch tRPC person.delete). Aufräumen per Prisma in afterAll.");
  const res = await trpcMutation("person.delete", { id: person.id });
  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

test("Task: an QA-Person anlegen, erledigt markieren → nach Reload persistiert", async () => {
  await page.goto(`/contacts/${person.id}`);
  await page.getByPlaceholder("Neue Aufgabe…").fill(taskTitle);
  await page.getByPlaceholder("Neue Aufgabe…").press("Enter");

  const openItem = page.locator("li").filter({ hasText: taskTitle, has: page.getByRole("checkbox") });
  await expect(openItem).toBeVisible();
  await expect.poll(async () => (await db.task.findFirst({ where: { title: taskTitle } }))?.id).toBeTruthy();
  const task = await db.task.findFirst({ where: { title: taskTitle } });
  created.taskIds.add(task!.id);
  expect(task!.personId).toBe(person.id);
  expect(task!.done).toBe(false);

  await openItem.getByRole("checkbox").click();
  await expect(page.getByText(/1 erledigt/)).toBeVisible();
  await expect.poll(async () => (await db.task.findUnique({ where: { id: task!.id } }))?.done).toBe(true);

  await page.reload();
  await expect(page.getByText(/1 erledigt/)).toBeVisible();
  // Not in the open list any more; listed (struck through) under "erledigt".
  await page.getByText(/1 erledigt/).click();
  await expect(page.locator("li.line-through").filter({ hasText: taskTitle })).toBeVisible();
  note("missing-feature", "Tasks: kein Bearbeiten/Löschen, kein Fälligkeitsdatum in der UI.");
});

// ---------------------------------------------------------------------------
// Deals
// ---------------------------------------------------------------------------

test("Deals: Kanban zeigt alle 6 Stage-Spalten", async () => {
  await gotoDeals();
  for (const stage of Object.keys(STAGE_LABELS) as Stage[]) {
    await expect(kanbanColumn(stage), `column ${stage}`).toHaveCount(1);
  }
});

test("Deal: anlegen über UI mit 1234,56 € → Anzeige im Lead-Kanban", async () => {
  await gotoDeals();
  await createDealViaUi(dealWin.title, "1234.56");
  await expect(page.getByText("Deal erstellt.")).toBeVisible();

  const card = kanbanColumn("LEAD").locator('[data-slot="card"]').filter({ hasText: dealWin.title });
  await expect(card).toBeVisible();
  await expect(card).toContainText(/1\.234,56\s€/);

  const row = await dealByTitle(dealWin.title);
  expect(row?.amount).toBe(1234.56);
  expect(row?.stage).toBe("LEAD");
  dealWin.id = row!.id;
  created.dealIds.add(dealWin.id);

  // Assign to QA company + person (no UI for this).
  note("missing-feature", "Deal-Dialog hat keine Felder für Firma/Person; Bearbeiten von Titel/Betrag/Zuordnung nur via tRPC deal.update.");
  const res = await trpcMutation("deal.update", { id: dealWin.id, companyId: company.id, personId: person.id });
  expect(res.status).toBe(200);
  await page.reload();
  await expect(dealCard(dealWin.title)).toContainText(company.renamed);
});

test("Deal: anlegen mit 0 € → Anzeige 0,00 €", async () => {
  await gotoDeals();
  await createDealViaUi(dealZero.title, "0");
  await expect(page.getByText("Deal erstellt.")).toBeVisible();
  await expect(dealCard(dealZero.title)).toContainText(/0,00\s€/);
  const row = await dealByTitle(dealZero.title);
  expect(row?.amount).toBe(0);
  dealZero.id = row!.id;
  created.dealIds.add(dealZero.id);
});

test("Deal: negativer Betrag wird abgelehnt (UI + API)", async () => {
  await gotoDeals();
  const negTitle = `${PREFIX} Deal Negativ`;
  const dialog = await createDealViaUi(negTitle, "-5");
  // Readable German message since #25 (was raw Zod JSON).
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Betrag: muss ≥ 0 sein" }).first();
  await expect(toast).toBeVisible();
  await expect(toast).not.toContainText('"code"');
  await expect(dialog).toBeVisible();
  expect(await dealByTitle(negTitle)).toBeNull();
  await page.keyboard.press("Escape");

  const res = await trpcMutation("deal.create", { title: negTitle, amount: -0.01 });
  expect(res.status).toBe(400);
  expect(res.error?.data?.code).toBe("BAD_REQUEST");
  expect(await dealByTitle(negTitle)).toBeNull();
});

test("Deal: sehr großer Betrag 99.999.999,99 € (Regel decisionMaker > 50.000)", async () => {
  await gotoDeals();
  // UI: rejected by the live ValidationRule because the dialog has no
  // decisionMaker field — documented as missing feature.
  await createDealViaUi(dealBig.title, "99999999.99");
  await expect(page.getByText(/Entscheider \(decisionMaker\)/).first()).toBeVisible();
  expect(await dealByTitle(dealBig.title)).toBeNull();
  await page.keyboard.press("Escape");
  note(
    "missing-feature",
    "Deal-Dialog hat kein Feld 'Entscheider (decisionMaker)': Deals > 50.000 € können über die UI nicht angelegt werden (Validierungsregel greift)."
  );

  const res = await trpcMutation("deal.create", {
    title: dealBig.title,
    amount: dealBig.amount,
    customFields: { decisionMaker: `${PREFIX} Entscheider` },
  });
  expect(res.status).toBe(200);
  dealBig.id = (res.data as { id: string }).id;
  created.dealIds.add(dealBig.id);
  expect((await db.deal.findUnique({ where: { id: dealBig.id } }))?.amount).toBe(99999999.99);

  await page.reload();
  await expect(dealCard(dealBig.title)).toContainText(/99\.999\.999,99\s€/);
});

test("Deal: Stage-Wechsel LEAD→…→CLOSED_WON über UI, ERP-Export", async () => {
  await gotoDeals();
  for (const stage of ["QUALIFIED", "PROPOSAL", "NEGOTIATION", "CLOSED_WON"] as const) {
    await setStageViaUi(dealWin.title, stage);
    await expect(kanbanColumn(stage).locator('[data-slot="card"]').filter({ hasText: dealWin.title })).toBeVisible();
    await expect.poll(async () => (await db.deal.findUnique({ where: { id: dealWin.id } }))?.stage).toBe(stage);
  }
  await page.reload();
  await expect(kanbanColumn("CLOSED_WON").locator('[data-slot="card"]').filter({ hasText: dealWin.title })).toBeVisible();

  const deal = await db.deal.findUnique({ where: { id: dealWin.id } });
  expect(deal?.closedAt).not.toBeNull();

  // ERP dual-write: log row + payload at the local catcher.
  await expect.poll(async () => db.erpExportLog.count({ where: { dealId: dealWin.id } })).toBe(1);
  const log = await db.erpExportLog.findFirst({ where: { dealId: dealWin.id } });
  expect(log?.status).toBe("SENT");
  expect(log?.responseStatus).toBe(200);
  expect((log?.payloadJson as { amount: number }).amount).toBe(1234.56);
  await expect.poll(() => webhookLines(dealWin.id).length).toBe(1);
  expect(webhookLines(dealWin.id)[0]).toContain(`"title":"${dealWin.title}"`);

  // Amount <= 50000: the "Großdeal" workflow must NOT fire.
  expect(await db.onboardingProject.count({ where: { dealId: dealWin.id } })).toBe(0);
  expect(await db.task.count({ where: { relatedEntityType: "DEAL", relatedEntityId: dealWin.id } })).toBe(0);
});

test("Deal: bearbeiten (tRPC) + CLOSED_LOST über UI → kein ERP-Export", async () => {
  const res = await trpcMutation("deal.update", { id: dealZero.id, title: dealZero.renamed });
  expect(res.status).toBe(200);

  await gotoDeals();
  await expect(dealCard(dealZero.renamed)).toBeVisible();
  await setStageViaUi(dealZero.renamed, "CLOSED_LOST");
  await expect(kanbanColumn("CLOSED_LOST").locator('[data-slot="card"]').filter({ hasText: dealZero.renamed })).toBeVisible();

  await page.reload();
  await expect(kanbanColumn("CLOSED_LOST").locator('[data-slot="card"]').filter({ hasText: dealZero.renamed })).toBeVisible();
  const deal = await db.deal.findUnique({ where: { id: dealZero.id } });
  expect(deal?.stage).toBe("CLOSED_LOST");
  expect(deal?.closedAt).not.toBeNull();
  expect(await db.erpExportLog.count({ where: { dealId: dealZero.id } })).toBe(0);

  await page.getByRole("tab", { name: "Tabelle" }).click();
  const row = page.getByRole("row").filter({ hasText: dealZero.renamed });
  await expect(row).toContainText("Verloren");
  await expect(row).toContainText(/0,00\s€/);
});

test("Teil-Update: \"\"/null leeren, nicht gesendete Felder (inkl. Stage) bleiben unverändert", async () => {
  // Regression #12: undefined = unchanged, "" / null = clear. deal.update
  // without `stage` used to reset the deal to LEAD (zod default inside
  // .partial()), and "" for a foreign key / text column was not cleared.
  const before = await db.deal.findUnique({ where: { id: dealWin.id } });
  expect(before?.stage).toBe("CLOSED_WON");
  expect(before?.companyId).toBe(company.id);

  const res = await trpcMutation("deal.update", { id: dealWin.id, companyId: "" });
  expect(res.status, res.error?.message ?? "").toBe(200);
  let deal = await db.deal.findUnique({ where: { id: dealWin.id } });
  expect(deal?.companyId).toBeNull();
  expect(deal?.personId).toBe(person.id);
  expect(deal?.stage).toBe("CLOSED_WON");
  expect(deal?.closedAt?.toISOString()).toBe(before?.closedAt?.toISOString());

  const res2 = await trpcMutation("deal.update", { id: dealWin.id, companyId: company.id, personId: null });
  expect(res2.status).toBe(200);
  deal = await db.deal.findUnique({ where: { id: dealWin.id } });
  expect(deal?.companyId).toBe(company.id);
  expect(deal?.personId).toBeNull();
  expect(deal?.stage).toBe("CLOSED_WON");
  expect(await db.erpExportLog.count({ where: { dealId: dealWin.id } })).toBe(1);

  const res3 = await trpcMutation("company.update", { id: company.id, industry: "", website: null });
  expect(res3.status).toBe(200);
  const c = await db.company.findUnique({ where: { id: company.id } });
  expect(c?.industry).toBeNull();
  expect(c?.website).toBeNull();
  expect(c?.name).toBe(company.renamed);
});

test("Deal > 50.000 €: Stage-Wechsel über UI (decisionMaker bereits gespeichert)", async () => {
  // Regression #8: the kanban StageSelect sends only {id, stage}; deal.update
  // must validate against the persisted decisionMaker custom field.
  await gotoDeals();
  await setStageViaUi(dealBig.title, "QUALIFIED");
  await expect(
    kanbanColumn("QUALIFIED").locator('[data-slot="card"]').filter({ hasText: dealBig.title })
  ).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await db.deal.findUnique({ where: { id: dealBig.id } }))?.stage).toBe("QUALIFIED");
  await expect(page.getByText(/Entscheider \(decisionMaker\)/)).toHaveCount(0);
});

test("Deal > 50.000 €: decisionMaker per update leeren → 400 (tRPC)", async () => {
  // Request values override persisted ones: explicitly clearing the
  // decisionMaker must trigger the rule again.
  try {
    for (const value of [null, ""]) {
      const res = await trpcMutation("deal.update", { id: dealBig.id, customFields: { decisionMaker: value } });
      expect(res.status, `decisionMaker=${JSON.stringify(value)}`).toBe(400);
      expect(res.error?.message).toMatch(/Entscheider \(decisionMaker\)/);
    }
    expect((await db.deal.findUnique({ where: { id: dealBig.id } }))?.stage).toBe("QUALIFIED");
  } finally {
    // Validation runs before any write, but restore defensively for later tests.
    const res = await trpcMutation("deal.update", {
      id: dealBig.id,
      customFields: { decisionMaker: `${PREFIX} Entscheider` },
    });
    expect(res.status).toBe(200);
  }
});

test("Deal > 50.000 € → CLOSED_WON (tRPC): Workflow Onboarding + Task + ERP-Export", async () => {
  // The deal is already in QUALIFIED (UI test above).
  for (const stage of ["PROPOSAL", "NEGOTIATION", "CLOSED_WON"] as const) {
    const res = await trpcMutation("deal.update", {
      id: dealBig.id,
      stage,
      customFields: { decisionMaker: `${PREFIX} Entscheider` },
    });
    expect(res.status, `stage ${stage}: ${res.error?.message ?? ""}`).toBe(200);
  }

  const projects = await db.onboardingProject.findMany({ where: { dealId: dealBig.id } });
  expect(projects).toHaveLength(1);
  expect(projects[0].name).toBe(`Onboarding: ${dealBig.title}`);

  const tasks = await db.task.findMany({ where: { relatedEntityType: "DEAL", relatedEntityId: dealBig.id } });
  expect(tasks.map((t) => t.title)).toEqual(["Kickoff-Call mit Kunde planen"]);
  tasks.forEach((t) => created.taskIds.add(t.id));

  const logs = await db.erpExportLog.findMany({ where: { dealId: dealBig.id } });
  expect(logs).toHaveLength(1);
  expect(logs[0].status).toBe("SENT");
  await expect.poll(() => webhookLines(dealBig.id).length).toBe(1);
  expect(webhookLines(dealBig.id)[0]).toContain(`"amount":99999999.99`);

  await gotoDeals();
  const card = kanbanColumn("CLOSED_WON").locator('[data-slot="card"]').filter({ hasText: dealBig.title });
  await expect(card).toBeVisible();
  await expect(card).toContainText(/99\.999\.999,99\s€/);
});

test("Deal: erneutes CLOSED_WON erzeugt keinen doppelten ERP-Export / kein zweites Onboarding", async () => {
  // Regression #9: moving a won deal out of CLOSED_WON and back must not
  // export it a second time nor re-run the "Großdeal" onboarding workflow.
  for (const stage of ["NEGOTIATION", "CLOSED_WON"] as const) {
    const res = await trpcMutation("deal.update", { id: dealWin.id, stage });
    expect(res.status).toBe(200);
  }
  expect(await db.erpExportLog.count({ where: { dealId: dealWin.id } })).toBe(1);

  for (const stage of ["NEGOTIATION", "CLOSED_WON"] as const) {
    const res = await trpcMutation("deal.update", { id: dealBig.id, stage });
    expect(res.status, `stage ${stage}: ${res.error?.message ?? ""}`).toBe(200);
  }
  expect((await db.deal.findUnique({ where: { id: dealBig.id } }))?.stage).toBe("CLOSED_WON");
  expect(await db.erpExportLog.count({ where: { dealId: dealBig.id } })).toBe(1);
  expect(await db.onboardingProject.count({ where: { dealId: dealBig.id } })).toBe(1);
  const tasks = await db.task.findMany({ where: { relatedEntityType: "DEAL", relatedEntityId: dealBig.id } });
  tasks.forEach((t) => created.taskIds.add(t.id));
  expect(tasks).toHaveLength(1);

  // Give a (wrong) second POST time to arrive before counting.
  await page.waitForTimeout(1000);
  expect(webhookLines(dealWin.id)).toHaveLength(1);
  expect(webhookLines(dealBig.id)).toHaveLength(1);
});

test("Deal: löschen", async () => {
  note("missing-feature", "Keine Löschfunktion für Deals (weder UI noch tRPC deal.delete). Aufräumen per Prisma in afterAll.");
  const res = await trpcMutation("deal.delete", { id: dealWin.id });
  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// Mobile + global error checks
// ---------------------------------------------------------------------------

for (const path of ["/contacts", "/deals"]) {
  test(`Mobil 390x844: ${path} ohne horizontales Overflow`, async () => {
    const mobile = await context.browser()!.newContext({
      baseURL: test.info().project.use.baseURL,
      viewport: { width: 390, height: 844 },
      storageState: await context.storageState(),
    });
    try {
      const p = await mobile.newPage();
      track(p);
      await p.goto(path);
      await expect(p.getByRole("heading", { level: 1 })).toBeVisible();
      await p.waitForLoadState("networkidle");
      const scrollWidth = await p.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth).toBeLessThanOrEqual(391);
    } finally {
      await mobile.close();
    }
  });
}

test("keine Konsolenfehler, keine pageerrors, keine HTTP-5xx im Browser", async () => {
  expect(consoleErrors, "console errors").toEqual([]);
  expect(serverErrors, "HTTP 5xx").toEqual([]);
});
