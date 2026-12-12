import {
  expect,
  request as playwrightRequest,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { deleteEntityCascade } from "../../../src/server/entities/deleteCascade";

// Tasks – API/UI robustness against the live server (#78):
//  1. task.list without login → 401, no data leak
//  2. task.toggleDone with an unknown id → 404, no Prisma internals
//  3. task.create with unknown assignee/person → 404; happy path on a QA
//     person, visible in task.list, toggleDone moves it to includeDone
//  4. /tasks (desktop) shows the open QA task with the person's name
//  5. known bug #111 (test.fail): create accepts inconsistent / blank input
// Records carry the per-run prefix QA-T-<ts> (or qa+…@example.com) and are
// removed in afterAll — only the IDs this run created (plus the prefix).
// No logout anywhere (#71: it would revoke the shared admin's JWTs).

const TS = Date.now();
const PREFIX = `QA-T-${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);
const qaEmail = () => `qa+${rand()}@example.com`;

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

function withConnectionLimit(url: string | undefined) {
  if (!url) return url;
  return url + (url.includes("?") ? "&" : "?") + "connection_limit=2";
}

const db = new PrismaClient({ datasources: { db: { url: withConnectionLimit(process.env.DATABASE_URL) } } });

const created = {
  PERSON: new Set<string>(),
  task: new Set<string>(),
};
const createdEmails = new Set<string>();

const consoleErrors: string[] = [];
const serverErrors: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;
/** The QA person the tasks of this run hang on. */
let personId = "";
let personName = "";
/** An open QA task created in beforeAll (leak check in 1, UI check in 4). */
let openTaskTitle = "";

function track(p: Page) {
  p.on("console", (msg) => {
    if (msg.type() !== "error") return;
    // Deliberate 4xx are asserted on the response itself.
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(msg.text())) return;
    consoleErrors.push(`${p.url()}: ${msg.text()}`);
  });
  p.on("pageerror", (err) => consoleErrors.push(`${p.url()}: pageerror ${err.message}`));
  p.on("response", (res) => {
    if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });
}

async function login(p: Page) {
  await p.goto("/login");
  await p.locator("#email").fill(email!);
  await p.locator("#password").fill(password!);
  await p.getByRole("button", { name: "Anmelden" }).click();
  await p.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
}

type TrpcError = { message?: string; data?: { code?: string; httpStatus?: number } };
type TrpcResult = { status: number; data: unknown; error: TrpcError | null; text: string };

// Prisma / Node internals that must never reach a client.
const LEAK =
  /prisma|invocation|Invalid `|node_modules|\bat \S+ \(\S+:\d+:\d+\)|"stack"\s*:|\bP20\d\d\b|Unique constraint|Foreign key constraint|ECONNREFUSED/i;

function expectNoLeak(text: string, label: string) {
  expect(LEAK.exec(text)?.[0] ?? null, `${label}: Interna im Response: ${text.slice(0, 300)}`).toBeNull();
}

function parse(text: string) {
  try {
    return JSON.parse(text) as { result?: { data?: { json?: unknown } }; error?: { json?: TrpcError } };
  } catch {
    return null;
  }
}

/** superjson envelope; `meta` e.g. `{ values: { dueDate: ["Date"] } }`. */
async function trpcPost(path: string, input: unknown, meta?: unknown, client: APIRequestContext = api): Promise<TrpcResult> {
  const res = await client.post(`/api/trpc/${path}`, {
    data: JSON.stringify(meta ? { json: input, meta } : { json: input }),
    headers: { "content-type": "application/json" },
    maxRedirects: 0,
  });
  const text = await res.text();
  const body = parse(text);
  if (res.status() >= 500) serverErrors.push(`${res.status()} POST ${path}: ${text.slice(0, 200)}`);
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null, text };
}

async function trpcGet(path: string, input?: unknown, client: APIRequestContext = api): Promise<TrpcResult> {
  const url =
    input === undefined
      ? `/api/trpc/${path}`
      : `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const res = await client.get(url, { maxRedirects: 0 });
  const text = await res.text();
  const body = parse(text);
  if (res.status() >= 500) serverErrors.push(`${res.status()} GET ${path}: ${text.slice(0, 200)}`);
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null, text };
}

function rememberId(kind: keyof typeof created, res: TrpcResult) {
  const id = (res.data as { id?: string } | undefined)?.id;
  if (id) created[kind].add(id);
  return id;
}

/** Every task this run creates goes through here, so afterAll can remove it — also under test.fail. */
async function createTask(input: Record<string, unknown>, meta?: unknown) {
  const res = await trpcPost("task.create", input, meta);
  rememberId("task", res);
  return res;
}

async function createPerson(input: Record<string, unknown>) {
  if (typeof input.email === "string" && input.email) createdEmails.add(input.email);
  const res = await trpcPost("person.create", input);
  rememberId("PERSON", res);
  return res;
}

type ListedTask = {
  id: string;
  title: string;
  done: boolean;
  related: { type: string; id: string; name: string } | null;
};

async function listTasks(input: { filter: "all" | "mine" | "overdue"; includeDone?: boolean }) {
  const res = await trpcGet("task.list", input);
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  return res.data as ListedTask[];
}

function expectClean() {
  expect(serverErrors, serverErrors.join("\n")).toEqual([]);
  expect(consoleErrors, consoleErrors.join("\n")).toEqual([]);
}

function expectStatus(res: TrpcResult, status: number, label: string) {
  expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBe(status);
  expectNoLeak(res.text, label);
}

function expect4xx(res: TrpcResult, label: string) {
  expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBeGreaterThanOrEqual(400);
  expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBeLessThan(500);
  expectNoLeak(res.text, label);
}

// Far in the past: task.list is capped (500) and sorted by due date, so the
// QA tasks come first regardless of how many tasks the live DB holds.
const EARLY_DUE = new Date("2001-01-01T09:00:00.000Z");
const DUE_META = { values: { dueDate: ["Date"] } };

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  context = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    viewport: { width: 1440, height: 900 },
  });
  page = await context.newPage();
  track(page);
  api = context.request;
  await login(page);

  const firstName = `${PREFIX}-Person`;
  const person = await createPerson({ firstName, lastName: "Tasks", email: qaEmail() });
  expect(person.status, person.text).toBe(200);
  personId = (person.data as { id: string }).id;
  personName = `${firstName} Tasks`;

  openTaskTitle = `${PREFIX}-offen`;
  const task = await createTask(
    { title: openTaskTitle, dueDate: EARLY_DUE.toISOString(), relatedEntityType: "PERSON", relatedEntityId: personId },
    DUE_META
  );
  expect(task.status, task.text).toBe(200);
});

test.beforeEach(() => {
  consoleErrors.length = 0;
  serverErrors.length = 0;
});

test.afterAll(async () => {
  await context?.close();
  // Only rows this run created: collected IDs plus this run's unique prefix
  // and e-mails (covers a create whose response got lost).
  const emails = [...createdEmails];
  const personWhere = {
    OR: [
      { id: { in: [...created.PERSON] } },
      { firstName: { startsWith: PREFIX } },
      ...emails.map((e) => ({ email: { equals: e, mode: "insensitive" as const } })),
    ],
  };
  const persons = await db.person.findMany({ where: personWhere, select: { id: true } });
  persons.forEach((r) => created.PERSON.add(r.id));
  const personIds = [...created.PERSON];
  const taskWhere = {
    OR: [
      { id: { in: [...created.task] } },
      { title: { startsWith: PREFIX } },
      { relatedEntityId: { in: personIds } },
      { personId: { in: personIds } },
    ],
  };
  const deletedTasks = await db.task.deleteMany({ where: taskWhere });
  for (const id of personIds) await db.$transaction((tx) => deleteEntityCascade(tx, "PERSON", id));
  const leftovers = {
    persons: await db.person.count({ where: personWhere }),
    tasks: await db.task.count({ where: taskWhere }),
  };
  await db.$disconnect();
  console.log(
    `[tasks-cleanup] ${PREFIX}: deleted persons=${personIds.length} tasks=${deletedTasks.count} ` +
      `leftovers=${JSON.stringify(leftovers)}`
  );
  expect(leftovers).toEqual({ persons: 0, tasks: 0 });
});

// ---------------------------------------------------------------------------
// 1. No login
// ---------------------------------------------------------------------------

test("1. ohne Login: task.list (GET) → 401, kein Datenleak", async ({ baseURL }) => {
  const anon = await playwrightRequest.newContext({ baseURL });
  try {
    for (const filter of ["all", "mine", "overdue"] as const) {
      const res = await trpcGet("task.list", { filter, includeDone: true }, anon);
      expectStatus(res, 401, `task.list ${filter} anonym`);
      expect(res.error?.data?.code).toBe("UNAUTHORIZED");
      expect(res.data).toBeUndefined();
      expect(res.text).not.toContain(PREFIX);
      expect(res.text).not.toContain(personId);
    }
  } finally {
    await anon.dispose();
  }
  expectClean();
});

// ---------------------------------------------------------------------------
// 2. toggleDone on an unknown id
// ---------------------------------------------------------------------------

test("2. toggleDone mit unbekannter id → 404 ohne Prisma-Interna", async () => {
  for (const done of [true, false]) {
    const res = await trpcPost("task.toggleDone", { id: `does-not-exist-${rand()}`, done });
    expectStatus(res, 404, `toggleDone done=${done}`);
    expect(res.error?.data?.code).toBe("NOT_FOUND");
  }
  expectClean();
});

// ---------------------------------------------------------------------------
// 3. create: unknown references and the happy path
// ---------------------------------------------------------------------------

test("3a. create mit unbekanntem assignedToId → 404", async () => {
  const res = await createTask({ title: `${PREFIX}-assignee`, assignedToId: `no-user-${rand()}` });
  expectStatus(res, 404, "create assignedToId unbekannt");
  expect(res.error?.data?.code).toBe("NOT_FOUND");
  expectClean();
});

test("3b. create mit unbekannter personId → 404", async () => {
  const res = await createTask({ title: `${PREFIX}-personId`, personId: `no-person-${rand()}` });
  expectStatus(res, 404, "create personId unbekannt");
  expect(res.error?.data?.code).toBe("NOT_FOUND");
  expectClean();
});

test("3c. create an QA-Person → in list mit related.name; toggleDone → nur noch mit includeDone", async () => {
  const title = `${PREFIX}-erfolg`;
  const res = await createTask(
    { title, dueDate: EARLY_DUE.toISOString(), relatedEntityType: "PERSON", relatedEntityId: personId },
    DUE_META
  );
  expectStatus(res, 200, "create PERSON");
  const id = (res.data as { id: string }).id;
  expect(id).toBeTruthy();

  const open = (await listTasks({ filter: "all" })).find((t) => t.id === id);
  expect(open, "neue Aufgabe fehlt in task.list {filter:all}").toBeDefined();
  expect(open!.title).toBe(title);
  expect(open!.done).toBe(false);
  expect(open!.related).toEqual({ type: "PERSON", id: personId, name: personName });

  const toggled = await trpcPost("task.toggleDone", { id, done: true });
  expectStatus(toggled, 200, "toggleDone true");
  expect((toggled.data as { done: boolean }).done).toBe(true);

  const withoutDone = await listTasks({ filter: "all" });
  expect(withoutDone.some((t) => t.id === id), "erledigte Aufgabe noch in Liste ohne includeDone").toBe(false);

  const withDone = (await listTasks({ filter: "all", includeDone: true })).find((t) => t.id === id);
  expect(withDone, "erledigte Aufgabe fehlt mit includeDone:true").toBeDefined();
  expect(withDone!.done).toBe(true);
  expect(withDone!.related?.name).toBe(personName);
  expectClean();
});

// ---------------------------------------------------------------------------
// 4. UI /tasks
// ---------------------------------------------------------------------------

test("4. UI /tasks (1440x900) zeigt offene QA-Aufgabe mit Personenname", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const response = await page.goto("/tasks");
  expect(response?.status()).toBeLessThan(400);
  await expect(page.getByRole("heading", { name: "Aufgaben", level: 1 })).toBeVisible();
  const item = page.getByRole("list", { name: "Aufgaben" }).getByRole("listitem").filter({ hasText: openTaskTitle });
  await expect(item).toHaveCount(1, { timeout: 15_000 });
  await expect(item.getByRole("link", { name: personName })).toBeVisible();
  await expect(item.getByRole("link", { name: personName })).toHaveAttribute("href", `/contacts/${personId}`);
  await expect(item.getByRole("checkbox")).not.toBeChecked();
  expectClean();
});

// ---------------------------------------------------------------------------
// 5. Known bug #111: create accepts inconsistent / blank input (currently 200).
//    Each create is tracked via createTask, so afterAll removes it anyway.
// ---------------------------------------------------------------------------

test("5a. #111 create DEAL mit unbekannter relatedEntityId → 4xx", async () => {
  test.fail(true, "#111: create prüft relatedEntityId nicht (aktuell 200)");
  const res = await createTask({ title: `${PREFIX}-deal-unbekannt`, relatedEntityType: "DEAL", relatedEntityId: "does-not-exist" });
  expect(res.status).toBeLessThan(500);
  expect4xx(res, "create DEAL unbekannt");
});

test("5b. #111 create relatedEntityType ohne relatedEntityId → 400", async () => {
  test.fail(true, "#111: Typ ohne ID wird akzeptiert (aktuell 200)");
  const res = await createTask({ title: `${PREFIX}-typ-ohne-id`, relatedEntityType: "DEAL" });
  expect(res.status).toBeLessThan(500);
  expectStatus(res, 400, "create Typ ohne ID");
});

test("5c. #111 create relatedEntityId ohne relatedEntityType → 400", async () => {
  test.fail(true, "#111: ID ohne Typ wird akzeptiert (aktuell 200)");
  const res = await createTask({ title: `${PREFIX}-id-ohne-typ`, relatedEntityId: "x" });
  expect(res.status).toBeLessThan(500);
  expectStatus(res, 400, "create ID ohne Typ");
});

test("5d. #111 create mit Titel nur aus Leerzeichen → 400", async () => {
  test.fail(true, "#111: Leerzeichen-Titel wird akzeptiert (aktuell 200)");
  const res = await createTask({ title: "   " });
  expect(res.status).toBeLessThan(500);
  expectStatus(res, 400, "create Titel leer");
});
