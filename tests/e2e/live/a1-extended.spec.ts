import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { PrismaClient, type CrmEntityType } from "@prisma/client";
import { deleteEntityCascade, filterExistingRefs } from "../../../src/server/entities/deleteCascade";

// Live test area A1, extended: the create dialogs with all core fields (#76),
// company/person/deal detail pages with their linked records, tasks on all
// three entity types (incl. due dates, #78 check), exact dashboard and kanban
// deltas, Unicode/emoji/<script> names. Runs against a running server
// (BASE_URL) backed by the LIVE database.
//
// Every record carries the per-run prefix QA-A1X-<ts> (e-mails
// qa+a1x-<rand>@example.com). IDs are registered right after creation and
// afterAll removes everything of this run regardless of test outcome (#98),
// plus a prefix sweep for QA-A1X- leftovers of aborted runs older than 2 h.
//
// Dashboard/kanban numbers: other specs may change the same counters in
// parallel, so every reading is bracketed by two DB counts of the records
// that are NOT ours ("foreign"). The UI delta minus the foreign delta must
// equal exactly what this spec created.

const TS = Date.now();
const PREFIX = `QA-A1X-${TS}`;
const SWEEP_PREFIX = "QA-A1X-";
const STALE_MS = 2 * 60 * 60 * 1000;
const rand = () => Math.random().toString(36).slice(2, 10);
const qaEmail = () => `qa+a1x-${rand()}@example.com`;

const STAGE_LABELS = {
  LEAD: "Lead",
  QUALIFIED: "Qualifiziert",
  PROPOSAL: "Angebot",
  NEGOTIATION: "Verhandlung",
  CLOSED_WON: "Gewonnen",
  CLOSED_LOST: "Verloren",
} as const;
type Stage = keyof typeof STAGE_LABELS;
const STAGES = Object.keys(STAGE_LABELS) as Stage[];

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

const db = new PrismaClient();

// IDs created in this run — registered immediately after each create (#98).
const created = {
  companyIds: new Set<string>(),
  personIds: new Set<string>(),
  dealIds: new Set<string>(),
  taskIds: new Set<string>(),
};
const emails: string[] = [];

// Browser-side problems collected over the whole run.
const consoleErrors: string[] = [];
const serverErrors: string[] = [];
const dialogs: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;

// Shared test data.
const companyMain = { id: "", name: `${PREFIX} Müller & Söhne – Café 🚀 GmbH` };
const companyXss = { id: "", name: `${PREFIX} <script>alert(1)</script>` };
const person1 = {
  id: "",
  firstName: `${PREFIX}-Jürgen 😀`,
  lastName: "Weiß-Öztürk",
  email: qaEmail(),
  phone: "+49 30 1234567",
  jobTitle: "Einkaufsleiterin",
};
const person2 = { id: "", firstName: `${PREFIX}-Zoë`, lastName: "Ångström 👩‍💻", email: qaEmail(), jobTitle: "CTO" };
const personXss = {
  id: "",
  firstName: `${PREFIX} <script>alert(1)</script>`,
  lastName: `<img src=x onerror=alert(2)>`,
  email: qaEmail(),
};
const deal1 = { id: "", title: `${PREFIX} Deal Angebot – Größe ✓`, amount: 12345.67, amountText: /12\.345,67\s€/ };
const deal2 = { id: "", title: `${PREFIX} Deal Gewonnen`, amount: 2500, amountText: /2\.500,00\s€/ };
const deal3 = { id: "", title: `${PREFIX} Deal Lead`, amount: 99.5, amountText: /99,50\s€/ };
const tasks = {
  company: `${PREFIX} Aufgabe Firma`,
  deal: `${PREFIX} Aufgabe Deal`,
  person: `${PREFIX} Aufgabe Person`,
  // No "überfällig" in the title: the marker check below must not hit it.
  past: `${PREFIX} Aufgabe Vergangenheit`,
  future: `${PREFIX} Aufgabe Zukunft`,
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function track(p: Page) {
  p.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // Chrome logs every non-2xx fetch as a console error; 5xx are caught
    // by the response listener.
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(text)) return;
    consoleErrors.push(`${p.url()}: ${text}`);
  });
  p.on("pageerror", (err) => consoleErrors.push(`${p.url()}: pageerror ${err.message}`));
  p.on("response", (res) => {
    if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });
  // A name like <script>alert(1)</script> must never execute.
  p.on("dialog", async (d) => {
    dialogs.push(`${p.url()}: ${d.type()} ${d.message()}`);
    await d.dismiss();
  });
}

type TrpcResult = { status: number; data: unknown; error: { message?: string } | null };

async function trpcMutation(path: string, input: unknown, meta?: unknown): Promise<TrpcResult> {
  const res = await api.post(`/api/trpc/${path}`, { data: meta ? { json: input, meta } : { json: input } });
  const body = await res.json();
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

function note(type: string, description: string) {
  test.info().annotations.push({ type, description });
}

const main = () => page.getByRole("main");
const h1 = () => page.locator("main h1").first();

/** Value cell of an InfoRow (label/value row on the detail cards). */
function infoRow(label: string): Locator {
  return page
    .locator("div.flex.justify-between.gap-4")
    .filter({ has: page.locator("span.shrink-0", { hasText: new RegExp(`^${label}$`) }) })
    .locator("span")
    .last();
}

function cardTitled(title: string | RegExp): Locator {
  return page
    .locator('[data-slot="card"]')
    .filter({ has: page.locator('[data-slot="card-title"]', { hasText: title }) });
}

function kanbanColumn(stage: Stage): Locator {
  return page
    .locator('div[class*="min-w-[220px]"]')
    .filter({ has: page.locator("h3", { hasText: new RegExp(`^${STAGE_LABELS[stage]}$`) }) });
}

function kanbanCard(stage: Stage, title: string): Locator {
  return kanbanColumn(stage).locator('[data-slot="card"]').filter({ hasText: title });
}

async function choose(trigger: Locator, option: string) {
  await trigger.click();
  await page.getByRole("option", { name: option, exact: true }).click();
  await expect(trigger).toContainText(option);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Due date of one of our tasks as the UI shows it (dd.mm.yyyy, Berlin time). */
async function dueDateDe(title: string) {
  const task = await db.task.findFirst({ where: { title } });
  return new Intl.DateTimeFormat("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Berlin",
  }).format(task!.dueDate!);
}

async function personByEmail(mail: string) {
  return db.person.findUnique({ where: { email: mail } });
}

async function createTaskViaUi(path: string, title: string) {
  await page.goto(path);
  const tasksCard = cardTitled("Offene Aufgaben");
  await tasksCard.getByPlaceholder("Neue Aufgabe…").fill(title);
  await tasksCard.getByRole("button", { name: "Aufgabe hinzufügen" }).click();
  await expect(tasksCard.getByRole("listitem").filter({ hasText: title })).toBeVisible();
  await expect.poll(async () => (await db.task.findFirst({ where: { title } }))?.id).toBeTruthy();
  const task = await db.task.findFirst({ where: { title } });
  created.taskIds.add(task!.id);
  return task!;
}

/**
 * Reads UI numbers bracketed by two DB counts of the foreign (non-QA-run)
 * records; retries until no foreign change happened during the reading.
 */
async function stableSnapshot<T extends Record<string, number>>(
  readUi: () => Promise<T>,
  readForeign: () => Promise<T>
): Promise<{ ui: T; foreign: T }> {
  let snapshot: { ui: T; foreign: T } | undefined;
  await expect(async () => {
    const before = await readForeign();
    const ui = await readUi();
    const after = await readForeign();
    expect(after, "foreign data changed during reading – retry").toEqual(before);
    snapshot = { ui, foreign: before };
  }).toPass({ timeout: 60_000, intervals: [500, 1000, 2000] });
  return snapshot!;
}

function ourDelta<T extends Record<string, number>>(a: { ui: T; foreign: T }, b: { ui: T; foreign: T }) {
  const out: Record<string, number> = {};
  for (const key of Object.keys(a.ui)) {
    out[key] = b.ui[key] - a.ui[key] - (b.foreign[key] - a.foreign[key]);
  }
  return out;
}

// --- dashboard -------------------------------------------------------------

type DashboardNumbers = {
  people: number;
  companies: number;
  openDeals: number;
  wonCents: number;
  openTasks: number;
};

const parseIntDe = (s: string) => Number(s.replace(/[^\d-]/g, ""));
const parseEuroCents = (s: string) => Math.round(Number(s.replace(/[^\d,-]/g, "").replace(",", ".")) * 100);

async function readDashboardUi(): Promise<DashboardNumbers> {
  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { name: "Dashboard", level: 1 })).toBeVisible();
  const value = async (label: string) =>
    (
      await page
        .locator('[data-slot="card"]')
        .filter({ has: page.locator('[data-slot="card-description"]', { hasText: new RegExp(`^${label}$`) }) })
        .locator('[data-slot="card-content"]')
        .innerText()
    ).trim();
  return {
    people: parseIntDe(await value("Kontakte")),
    companies: parseIntDe(await value("Firmen")),
    openDeals: parseIntDe(await value("Offene Deals")),
    wonCents: parseEuroCents(await value("Gewonnen \\(Summe\\)")),
    openTasks: parseIntDe(await value("Offene Aufgaben")),
  };
}

/** Same rules as dashboard.stats, restricted to records not created by this run. */
async function readDashboardForeign(): Promise<DashboardNumbers> {
  const notOurs = { NOT: { title: { startsWith: PREFIX } } };
  const ourEntityIds = new Set([...created.companyIds, ...created.personIds, ...created.dealIds]);
  const [people, companies, openDeals, won, open] = await Promise.all([
    db.person.count({ where: { NOT: { firstName: { startsWith: PREFIX } } } }),
    db.company.count({ where: { NOT: { name: { startsWith: PREFIX } } } }),
    db.deal.count({ where: { stage: { notIn: ["CLOSED_WON", "CLOSED_LOST"] }, ...notOurs } }),
    db.deal.aggregate({ where: { stage: "CLOSED_WON", ...notOurs }, _sum: { amount: true } }),
    db.task.findMany({
      where: { done: false },
      select: { id: true, title: true, personId: true, relatedEntityType: true, relatedEntityId: true },
    }),
  ]);
  const foreignTasks = open.filter(
    (t) =>
      !t.title.startsWith(PREFIX) &&
      !created.taskIds.has(t.id) &&
      !(t.personId && ourEntityIds.has(t.personId)) &&
      !(t.relatedEntityId && ourEntityIds.has(t.relatedEntityId))
  );
  const refs = foreignTasks
    .filter((t) => t.relatedEntityType && t.relatedEntityId)
    .map((t) => ({ entityType: t.relatedEntityType as CrmEntityType, entityId: t.relatedEntityId! }));
  const existing = await filterExistingRefs(db, refs);
  return {
    people,
    companies,
    openDeals,
    wonCents: Math.round((won._sum.amount ?? 0) * 100),
    openTasks: foreignTasks.length - (refs.length - existing.length),
  };
}

const dashboardSnapshot = () => stableSnapshot(readDashboardUi, readDashboardForeign);

// --- kanban ----------------------------------------------------------------

type KanbanCounts = Record<Stage, number>;

async function readKanbanUi(): Promise<KanbanCounts> {
  await page.goto("/deals");
  await expect(page.getByRole("heading", { name: "Deals", level: 1 })).toBeVisible();
  await expect(kanbanColumn("LEAD")).toBeVisible();
  const out = {} as KanbanCounts;
  for (const stage of STAGES) {
    const badge = kanbanColumn(stage).locator("h3").locator("xpath=following-sibling::*[1]");
    out[stage] = parseIntDe(await badge.innerText());
  }
  return out;
}

async function readKanbanForeign(): Promise<KanbanCounts> {
  const groups = await db.deal.groupBy({
    by: ["stage"],
    where: { NOT: { title: { startsWith: PREFIX } } },
    _count: { _all: true },
  });
  const out = Object.fromEntries(STAGES.map((s) => [s, 0])) as KanbanCounts;
  for (const g of groups) out[g.stage as Stage] = g._count._all;
  return out;
}

const kanbanSnapshot = () => stableSnapshot(readKanbanUi, readKanbanForeign);

// ---------------------------------------------------------------------------
// setup / teardown
// ---------------------------------------------------------------------------

test.describe.configure({ mode: "serial" });

let dashboardBefore: { ui: DashboardNumbers; foreign: DashboardNumbers } | undefined;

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
  test.setTimeout(120_000);
  await context?.close().catch(() => {});

  // Re-discover everything of this run (UI-created records whose IDs we
  // might not have captured) plus stale QA-A1X- leftovers of aborted runs.
  const stale = new Date(Date.now() - STALE_MS);
  const [companies, people, deals] = await Promise.all([
    db.company.findMany({
      where: {
        OR: [{ name: { startsWith: PREFIX } }, { name: { startsWith: SWEEP_PREFIX }, createdAt: { lt: stale } }],
      },
      select: { id: true },
    }),
    db.person.findMany({
      where: {
        OR: [
          { firstName: { startsWith: PREFIX } },
          { email: { in: emails } },
          { firstName: { startsWith: SWEEP_PREFIX }, createdAt: { lt: stale } },
        ],
      },
      select: { id: true },
    }),
    db.deal.findMany({
      where: {
        OR: [{ title: { startsWith: PREFIX } }, { title: { startsWith: SWEEP_PREFIX }, createdAt: { lt: stale } }],
      },
      select: { id: true },
    }),
  ]);
  companies.forEach((c) => created.companyIds.add(c.id));
  people.forEach((p) => created.personIds.add(p.id));
  deals.forEach((d) => created.dealIds.add(d.id));

  // Every entity on its own (one failure must not keep the rest alive).
  const errors: string[] = [];
  for (const [type, ids] of [
    ["DEAL", created.dealIds],
    ["PERSON", created.personIds],
    ["COMPANY", created.companyIds],
  ] as const) {
    for (const id of ids) {
      try {
        await db.$transaction((tx) => deleteEntityCascade(tx, type, id));
      } catch (err) {
        const exists =
          type === "DEAL"
            ? await db.deal.count({ where: { id } })
            : type === "PERSON"
              ? await db.person.count({ where: { id } })
              : await db.company.count({ where: { id } });
        if (exists) errors.push(`${type} ${id}: ${(err as Error).message.slice(0, 200)}`);
      }
    }
  }
  await db.task.deleteMany({
    where: {
      OR: [
        { id: { in: [...created.taskIds] } },
        { title: { startsWith: PREFIX } },
        { title: { startsWith: SWEEP_PREFIX }, createdAt: { lt: stale } },
      ],
    },
  });

  const companyIds = [...created.companyIds];
  const personIds = [...created.personIds];
  const dealIds = [...created.dealIds];
  const entityIds = [...companyIds, ...personIds, ...dealIds];
  const like = `%${PREFIX}%`;
  const rawCount = async (sql: Promise<{ n: number }[]>) => (await sql)[0].n;

  const leftovers = {
    companies: await db.company.count({
      where: { OR: [{ id: { in: companyIds } }, { name: { startsWith: PREFIX } }] },
    }),
    persons: await db.person.count({
      where: { OR: [{ id: { in: personIds } }, { firstName: { startsWith: PREFIX } }, { email: { in: emails } }] },
    }),
    deals: await db.deal.count({ where: { OR: [{ id: { in: dealIds } }, { title: { startsWith: PREFIX } }] } }),
    tasks: await db.task.count({
      where: {
        OR: [
          { id: { in: [...created.taskIds] } },
          { title: { startsWith: PREFIX } },
          { personId: { in: personIds } },
          { relatedEntityId: { in: entityIds } },
        ],
      },
    }),
    activityEvents:
      (await db.activityEvent.count({ where: { entityId: { in: entityIds } } })) +
      (await rawCount(db.$queryRaw`SELECT count(*)::int AS n FROM "ActivityEvent" WHERE payload::text LIKE ${like}`)),
    erpExportLogs:
      (await db.erpExportLog.count({ where: { dealId: { in: dealIds } } })) +
      (await rawCount(db.$queryRaw`SELECT count(*)::int AS n FROM "ErpExportLog" WHERE "payloadJson"::text LIKE ${like}`)),
    onboardingProjects: await db.onboardingProject.count({
      where: { OR: [{ dealId: { in: dealIds } }, { name: { contains: PREFIX } }] },
    }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: entityIds } } }),
    documents: await db.document.count({ where: { entityId: { in: entityIds } } }),
  };
  await db.$disconnect();

  console.log(
    `[a1x-cleanup] ${PREFIX}: deleted companies=${companyIds.length} persons=${personIds.length} ` +
      `deals=${dealIds.length} tasks=${created.taskIds.size}; leftovers=${JSON.stringify(leftovers)}`
  );
  expect(errors, "cleanup errors").toEqual([]);
  expect(leftovers).toEqual({
    companies: 0,
    persons: 0,
    deals: 0,
    tasks: 0,
    activityEvents: 0,
    erpExportLogs: 0,
    onboardingProjects: 0,
    customFieldValues: 0,
    documents: 0,
  });
});

// ---------------------------------------------------------------------------
// Dashboard baseline
// ---------------------------------------------------------------------------

test("Dashboard: Kennzahlen vor dem Anlegen lesen", async () => {
  dashboardBefore = await dashboardSnapshot();
  // Sanity: the dashboard agrees with the DB as a whole (nothing of ours yet).
  const { ui, foreign } = dashboardBefore;
  expect({ ...ui, wonCents: 0 }).toEqual({ ...foreign, wonCents: 0 });
  expect(Math.abs(ui.wonCents - foreign.wonCents)).toBeLessThanOrEqual(1);
});

// ---------------------------------------------------------------------------
// Firmen + Personen
// ---------------------------------------------------------------------------

test("Firmen anlegen (UI): Umlaute/Emoji und <script> im Namen → Liste + Detail als Text", async () => {
  for (const c of [companyMain, companyXss]) {
    await page.goto("/contacts?tab=companies");
    await page.getByRole("button", { name: "Neue Firma" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill(c.name);
    await dialog.getByRole("button", { name: "Erstellen" }).click();
    await expect(page.getByText("Firma erstellt.")).toBeVisible();
    await expect.poll(async () => (await db.company.findFirst({ where: { name: c.name } }))?.id).toBeTruthy();
    c.id = (await db.company.findFirst({ where: { name: c.name } }))!.id;
    created.companyIds.add(c.id);
    // Exactly one (no double create).
    expect(await db.company.count({ where: { name: c.name } })).toBe(1);

    await expect(page.getByRole("link", { name: c.name, exact: true })).toBeVisible();
    await page.goto(`/companies/${c.id}`);
    await page.reload();
    await expect(h1()).toHaveText(c.name);
    await expect(page.getByRole("navigation", { name: "breadcrumb" })).toContainText(c.name);
  }
  expect(await main().locator("script, img[src='x']").count()).toBe(0);
  expect(dialogs).toEqual([]);
});

test("Neuer Kontakt mit allen Kernfeldern → Liste + Detailseite nach Reload (#76)", async () => {
  emails.push(person1.email);
  await page.goto("/contacts");
  await page.getByRole("button", { name: "Neuer Kontakt" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Vorname").fill(person1.firstName);
  await dialog.getByLabel("Nachname").fill(person1.lastName);
  await dialog.getByLabel("E-Mail").fill(person1.email);
  await dialog.getByLabel("Telefon").fill(person1.phone);
  await dialog.getByLabel("Position").fill(person1.jobTitle);
  await choose(dialog.locator("#person-company"), companyMain.name);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.getByText("Kontakt erstellt.")).toBeVisible();
  await expect(dialog).toBeHidden();

  await expect.poll(async () => (await personByEmail(person1.email))?.id).toBeTruthy();
  const row = await personByEmail(person1.email);
  person1.id = row!.id;
  created.personIds.add(person1.id);
  expect(row).toMatchObject({
    firstName: person1.firstName,
    lastName: person1.lastName,
    phone: person1.phone,
    jobTitle: person1.jobTitle,
    companyId: companyMain.id,
  });

  // List row (searched by e-mail, the live list holds many people).
  await page.getByPlaceholder("Suche nach Name oder E-Mail…").fill(person1.email);
  const listRow = page.getByRole("row").filter({ hasText: person1.email });
  await expect(listRow).toHaveCount(1);
  await expect(listRow.getByRole("link", { name: `${person1.firstName} ${person1.lastName}` })).toBeVisible();
  await expect(listRow.getByRole("link", { name: companyMain.name, exact: true })).toBeVisible();
  await expect(listRow).toContainText(person1.phone);

  // Detail page after a full reload.
  await listRow.getByRole("link", { name: `${person1.firstName} ${person1.lastName}` }).click();
  await page.waitForURL(`**/contacts/${person1.id}`);
  await page.reload();
  await expect(h1()).toHaveText(`${person1.firstName} ${person1.lastName}`);
  await expect(page.locator('[data-slot="card-description"]').first()).toHaveText(person1.jobTitle);
  await expect(infoRow("E-Mail")).toHaveText(person1.email);
  await expect(infoRow("Telefon")).toHaveText(person1.phone);
  await expect(infoRow("Firma").getByRole("link", { name: companyMain.name, exact: true })).toHaveAttribute(
    "href",
    `/companies/${companyMain.id}`
  );
});

test("Weitere Kontakte (UI): zweite Person an derselben Firma, <script>-Person an <script>-Firma", async () => {
  for (const p of [
    { ...person2, phone: "", company: companyMain },
    { ...personXss, phone: "", jobTitle: "", company: companyXss },
  ]) {
    emails.push(p.email);
    await page.goto("/contacts");
    await page.getByRole("button", { name: "Neuer Kontakt" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Vorname").fill(p.firstName);
    await dialog.getByLabel("Nachname").fill(p.lastName);
    await dialog.getByLabel("E-Mail").fill(p.email);
    if (p.jobTitle) await dialog.getByLabel("Position").fill(p.jobTitle);
    await choose(dialog.locator("#person-company"), p.company.name);
    await dialog.getByRole("button", { name: "Erstellen" }).click();
    await expect(page.getByText("Kontakt erstellt.")).toBeVisible();
    await expect.poll(async () => (await personByEmail(p.email))?.id).toBeTruthy();
    const row = await personByEmail(p.email);
    created.personIds.add(row!.id);
    expect(row).toMatchObject({ firstName: p.firstName, lastName: p.lastName, companyId: p.company.id });
    if (p.email === person2.email) person2.id = row!.id;
    else personXss.id = row!.id;
  }
  expect(dialogs).toEqual([]);
});

test("Eingabe-Kanten: Umlaute/Emoji/<script> in Personenliste, Firmenliste, Detailseiten als Text", async () => {
  // Person list (search by run prefix → exactly our three people).
  await page.goto("/contacts");
  await page.getByPlaceholder("Suche nach Name oder E-Mail…").fill(PREFIX);
  for (const p of [person1, person2, personXss]) {
    await expect(page.getByRole("link", { name: `${p.firstName} ${p.lastName}`, exact: true })).toBeVisible();
  }
  await expect(page.getByRole("row").filter({ hasText: PREFIX })).toHaveCount(3);
  await expect(
    page.getByRole("row").filter({ hasText: personXss.email }).getByRole("link", { name: companyXss.name, exact: true })
  ).toBeVisible();

  // Umlaut search hits (ILIKE with Unicode).
  await page.getByPlaceholder("Suche nach Name oder E-Mail…").fill("Weiß-Öztürk");
  await expect(page.getByRole("row").filter({ hasText: person1.email })).toHaveCount(1);

  // Company list.
  await page.goto("/contacts?tab=companies");
  for (const c of [companyMain, companyXss]) {
    await expect(page.getByRole("cell", { name: c.name, exact: true })).toBeVisible();
  }

  // Detail pages.
  for (const p of [person2, personXss]) {
    await page.goto(`/contacts/${p.id}`);
    await expect(h1()).toHaveText(`${p.firstName} ${p.lastName}`);
  }
  await expect(infoRow("Firma")).toHaveText(companyXss.name);
  await page.goto(`/companies/${companyXss.id}`);
  await expect(cardTitled(/^Personen \(1\)$/).getByRole("link")).toHaveText(
    `${personXss.firstName} ${personXss.lastName}`
  );

  // Nothing was interpreted as markup.
  expect(await main().locator("script, img[src='x']").count()).toBe(0);
  expect(dialogs).toEqual([]);
});

// ---------------------------------------------------------------------------
// Deals
// ---------------------------------------------------------------------------

let kanbanBeforeCreate: Awaited<ReturnType<typeof kanbanSnapshot>> | undefined;

test("Neuer Deal mit Firma, Person, Stage Angebot → Kanban-Spalte + Zähler, Detailseite nach Reload", async () => {
  kanbanBeforeCreate = await kanbanSnapshot();

  await page.getByRole("button", { name: "Neuer Deal" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Neuer Deal")).toBeVisible();
  // #83 (open): no expected close date field yet.
  await expect(dialog.locator('input[type="date"], input[type="datetime-local"]')).toHaveCount(0);
  note("missing-feature", "Deal-Dialog ohne Datumsfeld (erwartetes Abschlussdatum) – bekannt als #83.");

  await dialog.getByLabel("Titel").fill(deal1.title);
  await dialog.getByLabel("Betrag (€)").fill(String(deal1.amount));
  await choose(dialog.locator("#deal-stage"), STAGE_LABELS.PROPOSAL);
  await choose(dialog.locator("#deal-company"), companyMain.name);
  await choose(dialog.locator("#deal-person"), `${person1.firstName} ${person1.lastName}`);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.getByText("Deal erstellt.")).toBeVisible();

  await expect.poll(async () => (await db.deal.findFirst({ where: { title: deal1.title } }))?.id).toBeTruthy();
  const row = await db.deal.findFirst({ where: { title: deal1.title } });
  deal1.id = row!.id;
  created.dealIds.add(deal1.id);
  expect(row).toMatchObject({
    amount: deal1.amount,
    stage: "PROPOSAL",
    companyId: companyMain.id,
    personId: person1.id,
  });

  const card = kanbanCard("PROPOSAL", deal1.title);
  await expect(card).toBeVisible();
  await expect(card).toContainText(deal1.amountText);
  await expect(card).toContainText(companyMain.name);

  // Column counters: exactly +1 in "Angebot", nothing else.
  const after = await kanbanSnapshot();
  expect(ourDelta(kanbanBeforeCreate, after)).toEqual({
    LEAD: 0,
    QUALIFIED: 0,
    PROPOSAL: 1,
    NEGOTIATION: 0,
    CLOSED_WON: 0,
    CLOSED_LOST: 0,
  });

  // Detail page after reload.
  await kanbanCard("PROPOSAL", deal1.title).getByText(deal1.title, { exact: true }).click();
  await page.waitForURL(`**/deals/${deal1.id}`);
  await page.reload();
  await expect(h1()).toHaveText(deal1.title);
  await expect(page.getByRole("combobox", { name: "Stage" })).toContainText(STAGE_LABELS.PROPOSAL);
  await expect(infoRow("Betrag")).toHaveText(deal1.amountText);
  await expect(infoRow("Firma").getByRole("link", { name: companyMain.name, exact: true })).toHaveAttribute(
    "href",
    `/companies/${companyMain.id}`
  );
  await expect(
    infoRow("Person").getByRole("link", { name: `${person1.firstName} ${person1.lastName}`, exact: true })
  ).toHaveAttribute("href", `/contacts/${person1.id}`);
  await expect(infoRow("Abgeschlossen am")).toHaveText("—");
});

test("Neuer Deal direkt als 'Gewonnen' (UI) → Spalte Gewonnen, Detailseite", async () => {
  await page.goto("/deals");
  await page.getByRole("button", { name: "Neuer Deal" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Titel").fill(deal2.title);
  await dialog.getByLabel("Betrag (€)").fill(String(deal2.amount));
  await choose(dialog.locator("#deal-stage"), STAGE_LABELS.CLOSED_WON);
  await choose(dialog.locator("#deal-company"), companyMain.name);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.getByText("Deal erstellt.")).toBeVisible();

  await expect.poll(async () => (await db.deal.findFirst({ where: { title: deal2.title } }))?.id).toBeTruthy();
  const row = await db.deal.findFirst({ where: { title: deal2.title } });
  deal2.id = row!.id;
  created.dealIds.add(deal2.id);
  expect(row).toMatchObject({ amount: deal2.amount, stage: "CLOSED_WON", companyId: companyMain.id, personId: null });

  await expect(kanbanCard("CLOSED_WON", deal2.title)).toContainText(deal2.amountText);
  await page.goto(`/deals/${deal2.id}`);
  await expect(page.getByRole("combobox", { name: "Stage" })).toContainText(STAGE_LABELS.CLOSED_WON);
  await expect(infoRow("Person")).toHaveText("—");
});

test("Deal direkt als 'Gewonnen' angelegt → closedAt + ERP-Export wie beim Stage-Wechsel", async () => {
  // BUG (#106): deal.create kennt keinen CLOSED_WON-Pfad – closedAt bleibt leer, kein ERP-Export
  // (und keine STATUS_CHANGED-Workflows). Seit #76 bietet der Dialog die Stage "Gewonnen" an.
  test.fail();
  await expect
    .poll(async () => (await db.deal.findUnique({ where: { id: deal2.id } }))?.closedAt ?? null, { timeout: 5_000 })
    .not.toBeNull();
  await expect.poll(() => db.erpExportLog.count({ where: { dealId: deal2.id } }), { timeout: 5_000 }).toBe(1);
});

test("Dritter Deal (tRPC, Lead) an Firma + zweiter Person → Spalte Lead", async () => {
  const res = await trpcMutation("deal.create", {
    title: deal3.title,
    amount: deal3.amount,
    companyId: companyMain.id,
    personId: person2.id,
  });
  expect(res.status, res.error?.message).toBe(200);
  deal3.id = (res.data as { id: string }).id;
  created.dealIds.add(deal3.id);
  await page.goto("/deals");
  await expect(kanbanCard("LEAD", deal3.title)).toContainText(deal3.amountText);
});

test("Firmen-Detailseite listet alle zugeordneten Personen und Deals vollständig", async () => {
  await page.goto(`/companies/${companyMain.id}`);
  await page.reload();
  await expect(h1()).toHaveText(companyMain.name);

  const peopleCard = cardTitled(/^Personen \(\d+\)$/);
  await expect(peopleCard.locator('[data-slot="card-title"]')).toHaveText("Personen (2)");
  await expect(peopleCard.getByRole("listitem")).toHaveCount(2);
  for (const p of [person1, person2]) {
    const item = peopleCard.getByRole("listitem").filter({ hasText: p.firstName });
    await expect(item.getByRole("link")).toHaveText(`${p.firstName} ${p.lastName}`);
    await expect(item.getByRole("link")).toHaveAttribute("href", `/contacts/${p.id}`);
    await expect(item).toContainText(p.jobTitle);
  }

  const dealsCard = cardTitled(/^Deals \(\d+\)$/);
  await expect(dealsCard.locator('[data-slot="card-title"]')).toHaveText("Deals (3)");
  await expect(dealsCard.getByRole("listitem")).toHaveCount(3);
  for (const [d, stage] of [
    [deal1, "PROPOSAL"],
    [deal2, "CLOSED_WON"],
    [deal3, "LEAD"],
  ] as const) {
    const item = dealsCard.getByRole("listitem").filter({ hasText: d.title });
    await expect(item.getByRole("link")).toHaveAttribute("href", `/deals/${d.id}`);
    await expect(item).toContainText(d.amountText);
    await expect(item).toContainText(STAGE_LABELS[stage]);
  }
  // Matches the DB exactly.
  expect(await db.person.count({ where: { companyId: companyMain.id } })).toBe(2);
  expect(await db.deal.count({ where: { companyId: companyMain.id } })).toBe(3);
});

test("Personen-Detailseite zeigt die Deals der Person", async () => {
  // BUG (#107): /contacts/[id] hat keinen Deals-Bereich – person.getById lädt keine Deals,
  // es gibt keinen Link Person → Deal (Firma → Deal und Deal → Person existieren).
  test.fail();
  await page.goto(`/contacts/${person1.id}`);
  await expect(h1()).toHaveText(`${person1.firstName} ${person1.lastName}`);
  await expect(main().getByRole("link", { name: deal1.title, exact: true })).toBeVisible({ timeout: 5_000 });
  await page.goto(`/contacts/${person2.id}`);
  await expect(main().getByRole("link", { name: deal3.title, exact: true })).toBeVisible({ timeout: 5_000 });
});

test("Kanban: Stage-Wechsel Angebot → Verhandlung (UI) → Spaltenzähler-Delta exakt", async () => {
  const before = await kanbanSnapshot();
  await kanbanCard("PROPOSAL", deal1.title).getByRole("combobox").click();
  await page.getByRole("option", { name: STAGE_LABELS.NEGOTIATION, exact: true }).click();
  await expect(page.getByText("Stage aktualisiert.").first()).toBeVisible();
  await expect(kanbanCard("NEGOTIATION", deal1.title)).toBeVisible();
  await expect.poll(async () => (await db.deal.findUnique({ where: { id: deal1.id } }))?.stage).toBe("NEGOTIATION");

  const after = await kanbanSnapshot();
  expect(ourDelta(before, after)).toEqual({
    LEAD: 0,
    QUALIFIED: 0,
    PROPOSAL: -1,
    NEGOTIATION: 1,
    CLOSED_WON: 0,
    CLOSED_LOST: 0,
  });
  await expect(kanbanCard("NEGOTIATION", deal1.title)).toBeVisible();
  await expect(kanbanCard("PROPOSAL", deal1.title)).toHaveCount(0);
  note("missing-feature", "Kanban-Spalten zeigen nur einen Zähler, keine Betragssumme.");
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

test("Aufgaben an Firma, Deal und Person (UI) → sichtbar, Dashboard exakt +3; erledigt → nach Reload persistiert, −3", async () => {
  const before = await dashboardSnapshot();

  const targets = [
    { path: `/companies/${companyMain.id}`, title: tasks.company, type: "COMPANY", id: companyMain.id },
    { path: `/deals/${deal1.id}`, title: tasks.deal, type: "DEAL", id: deal1.id },
    { path: `/contacts/${person1.id}`, title: tasks.person, type: "PERSON", id: person1.id },
  ] as const;
  for (const t of targets) {
    const task = await createTaskViaUi(t.path, t.title);
    if (t.type === "PERSON") expect(task.personId).toBe(person1.id);
    else expect([task.relatedEntityType, task.relatedEntityId]).toEqual([t.type, t.id]);
    expect(task.done).toBe(false);
  }

  // #78 check: every task the dashboard counts is visible in the UI.
  const mid = await dashboardSnapshot();
  expect(ourDelta(before, mid)).toMatchObject({ openTasks: 3 });

  for (const t of targets) {
    await page.goto(t.path);
    const tasksCard = cardTitled("Offene Aufgaben");
    const item = tasksCard.getByRole("listitem").filter({ hasText: t.title });
    await expect(item).toBeVisible();
    await item.getByRole("checkbox", { name: `„${t.title}“ erledigt` }).click();
    await expect(tasksCard.getByText("1 erledigt")).toBeVisible();
    await expect
      .poll(async () => (await db.task.findFirst({ where: { title: t.title } }))?.done)
      .toBe(true);

    await page.reload();
    const reloaded = cardTitled("Offene Aufgaben");
    await expect(reloaded.getByText("1 erledigt")).toBeVisible();
    // It was the only task of the entity: the open list is empty now.
    await expect(reloaded.getByText("Keine offenen Aufgaben.")).toBeVisible();
    await reloaded.getByText("1 erledigt").click();
    await expect(reloaded.locator("li.line-through").filter({ hasText: t.title })).toBeVisible();
    await expect(main().getByText(`Aufgabe: ${t.title} (erledigt)`)).toBeVisible();
  }

  const after = await dashboardSnapshot();
  expect(ourDelta(before, after)).toMatchObject({ openTasks: 0 });
});

test("Aufgaben mit Fälligkeit Vergangenheit/Zukunft (tRPC) → am Deal sichtbar, überfällige zuerst", async () => {
  note("missing-feature", "Aufgaben-Dialog ohne Fälligkeitsfeld (#13) – Fälligkeit nur via tRPC task.create.");
  const day = 24 * 60 * 60 * 1000;
  for (const [title, due] of [
    [tasks.future, new Date(Date.now() + 10 * day)],
    [tasks.past, new Date(Date.now() - 3 * day)],
  ] as const) {
    const res = await trpcMutation(
      "task.create",
      { title, dueDate: due.toISOString(), relatedEntityType: "DEAL", relatedEntityId: deal1.id },
      { values: { dueDate: ["Date"] } }
    );
    expect(res.status, res.error?.message).toBe(200);
    created.taskIds.add((res.data as { id: string }).id);
    expect((await db.task.findFirst({ where: { title } }))?.dueDate?.toISOString()).toBe(due.toISOString());
  }

  await page.goto(`/deals/${deal1.id}`);
  const openList = cardTitled("Offene Aufgaben").locator("ul").first();
  // Items also carry the due date (#78), so match the order by title.
  await expect(openList.getByRole("listitem").filter({ hasText: PREFIX })).toHaveText([
    new RegExp(`^${escapeRegExp(tasks.past)}`),
    new RegExp(`^${escapeRegExp(tasks.future)}`),
  ]);
});

test("Fälligkeit und Überfällig-Markierung werden an der Aufgabe angezeigt", async () => {
  await page.goto(`/deals/${deal1.id}`);
  const card = cardTitled("Offene Aufgaben");
  const past = card.getByRole("listitem").filter({ hasText: tasks.past });
  const future = card.getByRole("listitem").filter({ hasText: tasks.future });
  await expect(past).toBeVisible();
  await expect(past).toContainText(`fällig ${await dueDateDe(tasks.past)}`);
  await expect(past.getByText("überfällig", { exact: true })).toBeVisible();
  await expect(future).toContainText(`fällig ${await dueDateDe(tasks.future)}`);
  await expect(future.getByText("überfällig", { exact: true })).toHaveCount(0);
});

test("Aufgabenübersicht /tasks mit Filtern meine/alle/überfällig (#78)", async () => {
  // "Meine": tasks.future (ours) is assigned to the logged-in QA user.
  const user = await db.user.findUnique({ where: { email: email! } });
  expect(user, "QA user").not.toBeNull();
  await db.task.updateMany({ where: { title: tasks.future }, data: { assignedToId: user!.id } });

  const res = await page.goto("/tasks");
  expect(res?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Aufgaben", level: 1 })).toBeVisible();
  const item = (title: string) => main().getByRole("listitem").filter({ hasText: title });

  // Default "Alle": both open tasks, overdue first, with marker, date and deal link.
  await expect(page.getByRole("tab", { name: "Alle" })).toHaveAttribute("aria-selected", "true");
  await expect(item(tasks.past)).toBeVisible();
  await expect(item(tasks.future)).toBeVisible();
  const titles = await main().getByRole("listitem").filter({ hasText: PREFIX }).allInnerTexts();
  expect(titles.findIndex((t) => t.includes(tasks.past))).toBeLessThan(
    titles.findIndex((t) => t.includes(tasks.future))
  );
  await expect(item(tasks.past)).toContainText(`fällig ${await dueDateDe(tasks.past)}`);
  await expect(item(tasks.past).getByText("überfällig", { exact: true })).toBeVisible();
  await expect(item(tasks.future).getByText("überfällig", { exact: true })).toHaveCount(0);
  // Tasks done in the earlier test are hidden by default.
  await expect(item(tasks.deal)).toHaveCount(0);
  const dealLink = item(tasks.past).getByRole("link", { name: deal1.title, exact: true });
  await expect(dealLink).toHaveAttribute("href", `/deals/${deal1.id}`);

  // "Überfällig": only the past task.
  await page.getByRole("tab", { name: "Überfällig" }).click();
  await expect(page).toHaveURL(/[?&]filter=overdue/);
  await expect(item(tasks.past)).toBeVisible();
  await expect(item(tasks.future)).toHaveCount(0);

  // "Meine": only the task assigned to the QA user.
  await page.getByRole("tab", { name: "Meine" }).click();
  await expect(page).toHaveURL(/[?&]filter=mine/);
  await expect(item(tasks.future)).toBeVisible();
  await expect(item(tasks.past)).toHaveCount(0);

  // Filter survives a reload (URL state).
  await page.reload();
  await expect(page.getByRole("tab", { name: "Meine" })).toHaveAttribute("aria-selected", "true");
  await expect(item(tasks.future)).toBeVisible();

  // "Alle" again, then the deal link leads to the deal.
  await page.getByRole("tab", { name: "Alle" }).click();
  await expect(item(tasks.future)).toBeVisible();
  await expect(item(tasks.past)).toBeVisible();
  await item(tasks.past).getByRole("link", { name: deal1.title, exact: true }).click();
  await page.waitForURL((url) => url.pathname === `/deals/${deal1.id}`);
  await expect(h1()).toHaveText(deal1.title);

  // Check off from the list → gone from the open list, persisted.
  await page.goto("/tasks");
  await item(tasks.past).getByRole("checkbox", { name: `„${tasks.past}“ erledigt` }).click();
  await expect(item(tasks.past)).toHaveCount(0);
  await expect.poll(async () => (await db.task.findFirst({ where: { title: tasks.past } }))?.done).toBe(true);
  await page.reload();
  await expect(item(tasks.future)).toBeVisible();
  await expect(item(tasks.past)).toHaveCount(0);

  // "Erledigte anzeigen": shown as done, no overdue marker; reopen it so
  // the dashboard delta below still counts two open tasks.
  await page.getByRole("switch", { name: "Erledigte anzeigen" }).click();
  await expect(page).toHaveURL(/[?&]done=1/);
  const checkbox = item(tasks.past).getByRole("checkbox", { name: `„${tasks.past}“ erledigt` });
  await expect(checkbox).toBeChecked();
  await expect(item(tasks.past).getByText("überfällig", { exact: true })).toHaveCount(0);
  await expect(item(tasks.deal)).toBeVisible();
  await checkbox.click();
  await expect(checkbox).not.toBeChecked();
  await expect.poll(async () => (await db.task.findFirst({ where: { title: tasks.past } }))?.done).toBe(false);
  await page.reload();
  await expect(item(tasks.past).getByText("überfällig", { exact: true })).toBeVisible();

  // Mobile 390 px: no horizontal overflow (page and <main>).
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await page.goto("/tasks");
    await expect(item(tasks.past)).toBeVisible();
    const overflow = await page.evaluate(() =>
      Math.max(
        ...[document.documentElement, document.querySelector("main")].map((el) =>
          el ? el.scrollWidth - el.clientWidth : 0
        )
      )
    );
    expect(overflow, "horizontal overflow at 390 px").toBeLessThanOrEqual(0);
  } finally {
    await page.setViewportSize({ width: 1280, height: 720 });
  }
});

// ---------------------------------------------------------------------------
// Dashboard delta + global checks
// ---------------------------------------------------------------------------

test("Dashboard: Delta nach QA-Daten exakt (Kontakte, Firmen, offene Deals, Gewonnen-Summe, offene Aufgaben)", async () => {
  expect(dashboardBefore, "baseline from the first test").toBeDefined();
  const after = await dashboardSnapshot();
  const delta = ourDelta(dashboardBefore!, after);
  // people: 3, companies: 2, open deals: deal1 (Verhandlung) + deal3 (Lead),
  // won: deal2 2.500,00 €, open tasks: the two due-date tasks.
  expect({ ...delta, wonCents: undefined }).toEqual({
    people: 3,
    companies: 2,
    openDeals: 2,
    wonCents: undefined,
    openTasks: 2,
  });
  // Rounding of the formatted sum may shift by one cent.
  expect(Math.abs(delta.wonCents - 250_000)).toBeLessThanOrEqual(1);
});

test("keine Konsolenfehler, keine pageerrors, keine HTTP-5xx, keine JS-Dialoge im Browser", async () => {
  expect(consoleErrors, "console errors").toEqual([]);
  expect(serverErrors, "HTTP 5xx").toEqual([]);
  expect(dialogs, "alert/confirm dialogs").toEqual([]);
});
