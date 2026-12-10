import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { deleteEntityCascade } from "../../../src/server/entities/deleteCascade";

// Cross-cutting "break the inputs" checks for people: HTML/emoji names via
// the UI, a 5,000-character first name, invalid e-mails / phone, search with
// SQL / LIKE metacharacters and blank first names. The server must never
// answer 5xx, the browser must not log errors and no `dialog` may fire.
// Records carry the per-run prefix QA-INP-<ts> and are removed in afterAll.

const TS = Date.now();
const PREFIX = `QA-INP-${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);
const qaEmail = () => `qa+${rand()}@example.com`;

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

function withConnectionLimit(url: string | undefined) {
  if (!url) return url;
  return url + (url.includes("?") ? "&" : "?") + "connection_limit=2";
}

const db = new PrismaClient({ datasources: { db: { url: withConnectionLimit(process.env.DATABASE_URL) } } });

const createdPersonIds = new Set<string>();
const createdEmails = new Set<string>();

const consoleErrors: string[] = [];
const serverErrors: string[] = [];
const dialogs: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;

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
  p.on("dialog", async (d) => {
    dialogs.push(`${d.type()}: ${d.message()}`);
    await d.dismiss().catch(() => {});
  });
}

async function login(p: Page) {
  await p.goto("/login");
  await p.locator("#email").fill(email!);
  await p.locator("#password").fill(password!);
  await p.getByRole("button", { name: "Anmelden" }).click();
  await p.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
}

type TrpcResult = { status: number; data: unknown; error: { message?: string; data?: { code?: string } } | null };

async function trpcGet(path: string, input?: unknown): Promise<TrpcResult> {
  const url =
    input === undefined
      ? `/api/trpc/${path}`
      : `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const res = await api.get(url, { maxRedirects: 0 });
  const body = await res.json().catch(() => null);
  if (res.status() >= 500) serverErrors.push(`${res.status()} GET ${path}`);
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

async function trpcPost(path: string, input: unknown): Promise<TrpcResult> {
  const res = await api.post(`/api/trpc/${path}`, { data: { json: input }, maxRedirects: 0 });
  const body = await res.json().catch(() => null);
  if (res.status() >= 500) serverErrors.push(`${res.status()} POST ${path}`);
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

/** person.create; remembers the ID of anything that actually got stored. */
async function createPerson(input: Record<string, unknown>): Promise<TrpcResult> {
  if (typeof input.email === "string" && input.email) createdEmails.add(input.email);
  const res = await trpcPost("person.create", input);
  const id = (res.data as { id?: string } | undefined)?.id;
  if (id) createdPersonIds.add(id);
  return res;
}

function note(type: string, description: string) {
  test.info().annotations.push({ type, description });
}

function expectClean() {
  expect(serverErrors, serverErrors.join("\n")).toEqual([]);
  expect(consoleErrors, consoleErrors.join("\n")).toEqual([]);
  expect(dialogs, dialogs.join("\n")).toEqual([]);
}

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
});

test.afterAll(async () => {
  await context?.close();
  // Only rows this run created: collected IDs plus this run's unique
  // prefix / e-mails (covers a create whose response got lost).
  const stray = await db.person.findMany({
    where: { OR: [{ firstName: { startsWith: PREFIX } }, { email: { in: [...createdEmails] } }] },
    select: { id: true },
  });
  for (const p of stray) createdPersonIds.add(p.id);
  const ids = [...createdPersonIds];
  for (const id of ids) await db.$transaction((tx) => deleteEntityCascade(tx, "PERSON", id));
  const leftovers = {
    persons: await db.person.count({
      where: { OR: [{ id: { in: ids } }, { firstName: { startsWith: PREFIX } }, { email: { in: [...createdEmails] } }] },
    }),
    activityEvents: await db.activityEvent.count({ where: { entityId: { in: ids } } }),
    tasks: await db.task.count({ where: { relatedEntityId: { in: ids } } }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: ids } } }),
  };
  await db.$disconnect();
  console.log(`[inputs-cleanup] ${PREFIX}: deleted persons=${ids.length} leftovers=${JSON.stringify(leftovers)}`);
  expect(leftovers).toEqual({ persons: 0, activityEvents: 0, tasks: 0, customFieldValues: 0 });
});

// ---------------------------------------------------------------------------
// 1. HTML / Unicode via UI
// ---------------------------------------------------------------------------

test("1. UI: Vorname mit <script>, Nachname mit Unicode/Emoji → exakt als Text, kein Dialog, persistiert", async () => {
  const firstName = `${PREFIX}-${rand()} <script>alert(1)</script>`;
  const lastName = "Müller-Łukasz 😀 ß";
  const personEmail = qaEmail();
  createdEmails.add(personEmail);
  const fullName = `${firstName} ${lastName}`;

  await page.goto("/contacts");
  await page.getByRole("button", { name: "Neuer Kontakt" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Vorname").fill(firstName);
  await dialog.getByLabel("Nachname").fill(lastName);
  await dialog.getByLabel("E-Mail").fill(personEmail);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.getByText("Kontakt erstellt.")).toBeVisible();
  await expect(dialog).toBeHidden();

  const stored = await db.person.findUniqueOrThrow({ where: { email: personEmail } });
  createdPersonIds.add(stored.id);
  // Stored byte-exact: no stripping, no HTML entity encoding.
  expect(stored.firstName).toBe(firstName);
  expect(stored.lastName).toBe(lastName);

  /** No <script> element carrying the payload — only text nodes. */
  const assertNoInjectedScript = async () => {
    const injected = await page.evaluate(() =>
      Array.from(document.querySelectorAll("script")).filter((s) => s.textContent?.trim() === "alert(1)").length
    );
    expect(injected).toBe(0);
  };

  for (let i = 0; i < 2; i++) {
    const link = page.getByRole("link", { name: fullName, exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveText(fullName);
    await assertNoInjectedScript();
    if (i === 0) await page.reload();
  }

  await page.getByRole("link", { name: fullName, exact: true }).click();
  await page.waitForURL(`**/contacts/${stored.id}`);
  for (let i = 0; i < 2; i++) {
    await expect(page.getByText(fullName, { exact: true }).first()).toBeVisible();
    await assertNoInjectedScript();
    if (i === 0) await page.reload();
  }
  expectClean();
});

// ---------------------------------------------------------------------------
// 2. 5,000-character first name
// ---------------------------------------------------------------------------

test("2. tRPC: 5.000-Zeichen-Vorname → 4xx oder gespeichert; Liste/Detail ohne 5xx und ohne Overflow (1440px)", async () => {
  const longName = `${PREFIX}-` + "A".repeat(5000 - PREFIX.length - 1);
  expect(longName).toHaveLength(5000);
  const res = await createPerson({ firstName: longName, lastName: "Lang", email: qaEmail() });
  expect(res.status, JSON.stringify(res.error)).toBeLessThan(500);

  if (res.status >= 400) {
    note("behavior", `5.000-Zeichen-Vorname abgelehnt: HTTP ${res.status} ${res.error?.data?.code ?? ""}`);
    expectClean();
    return;
  }
  expect(res.status).toBe(200);
  const id = (res.data as { id: string }).id;
  const stored = await db.person.findUniqueOrThrow({ where: { id } });
  expect(stored.firstName).toHaveLength(5000);
  note("behavior", "5.000-Zeichen-Vorname wird gespeichert (HTTP 200, keine Längenbegrenzung).");

  const overflow = async () =>
    page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

  await page.goto("/contacts");
  await expect(page.getByRole("link", { name: `${longName} Lang` })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const listOverflow = await overflow();

  await page.goto(`/contacts/${id}`);
  await expect(page.getByText(`${longName} Lang`).first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  const detailOverflow = await overflow();

  note("behavior", `Horizontaler Overflow bei 1440px: Liste=${listOverflow}px, Detail=${detailOverflow}px`);
  expectClean();
  expect({ listOverflow, detailOverflow }).toEqual({ listOverflow: 0, detailOverflow: 0 });
});

// ---------------------------------------------------------------------------
// 3. Invalid e-mail / phone
// ---------------------------------------------------------------------------

for (const bad of ["kein-at-zeichen", "a@b", "qa@@example.com"]) {
  test(`3. tRPC: ungültige E-Mail "${bad}" → 4xx`, async () => {
    const res = await createPerson({ firstName: `${PREFIX}-mail`, lastName: "Ungültig", email: bad });
    expect(res.status, JSON.stringify(res.error)).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(res.error?.data?.code).toBe("BAD_REQUEST");
    expect(await db.person.count({ where: { email: bad } })).toBe(0);
    expectClean();
  });
}

test('3. tRPC: Telefon "abc<>" → 4xx oder gespeichert, kein 5xx', async () => {
  const res = await createPerson({
    firstName: `${PREFIX}-tel`,
    lastName: "Telefon",
    email: qaEmail(),
    phone: "abc<>",
  });
  expect(res.status, JSON.stringify(res.error)).toBeLessThan(500);
  if (res.status === 200) {
    const stored = await db.person.findUniqueOrThrow({ where: { id: (res.data as { id: string }).id } });
    expect(stored.phone).toBe("abc<>");
    note("behavior", 'Telefon "abc<>" wird unverändert gespeichert (HTTP 200, keine Format-Validierung).');
  } else {
    note("behavior", `Telefon "abc<>" abgelehnt: HTTP ${res.status} ${res.error?.data?.code ?? ""}`);
  }
  expectClean();
});

// ---------------------------------------------------------------------------
// 4. Search with SQL / LIKE metacharacters
// ---------------------------------------------------------------------------

// A probe person whose name/e-mail contains none of the metacharacters:
// if it shows up for a term, the term was interpreted as a pattern.
const probe = { id: "", email: "" };
let allCount = 0;

test("4. Suche: Probe-Person anlegen, ungefilterte Liste", async () => {
  probe.email = qaEmail();
  const res = await createPerson({ firstName: `${PREFIX}-probe`, lastName: "Suche", email: probe.email });
  expect(res.status).toBe(200);
  probe.id = (res.data as { id: string }).id;
  const all = await trpcGet("person.list");
  expect(all.status).toBe(200);
  allCount = (all.data as unknown[]).length;
  expect((all.data as { id: string }[]).some((p) => p.id === probe.id)).toBe(true);
  expectClean();
});

const SEARCH_TERMS: { term: string; bug?: string }[] = [
  { term: "' OR 1=1 --" },
  { term: "%", bug: 'Bug #85: Suche "%" wirkt als LIKE-Wildcard und liefert alle Personen' },
  { term: "_", bug: 'Bug #85: Suche "_" wirkt als LIKE-Einzelzeichen-Wildcard und liefert alle Personen' },
  { term: "\\" },
];

for (const { term, bug } of SEARCH_TERMS) {
  test(`4. Suche ${JSON.stringify(term)} (tRPC person.list + UI) → kein 5xx, keine Wildcard`, async () => {
    if (bug) test.fail(true, bug);
    const res = await trpcGet("person.list", { search: term });
    expect(res.status, JSON.stringify(res.error)).toBe(200);
    const rows = res.data as { id: string }[];
    note("behavior", `person.list(search=${JSON.stringify(term)}): ${rows.length} Treffer (ungefiltert: ${allCount})`);

    // Same via the search box: no 5xx, no browser errors.
    await page.goto("/contacts");
    const search = page.getByPlaceholder("Suche nach Name oder E-Mail…");
    const probeRow = page.getByRole("row").filter({ hasText: probe.email });
    await search.fill(probe.email);
    await expect(probeRow).toHaveCount(1);
    const response = page.waitForResponse(
      (r) => r.url().includes("/api/trpc/person.list") && decodeURIComponent(r.url()).includes(JSON.stringify(term))
    );
    await search.fill(term);
    expect((await response).status()).toBe(200);
    expectClean();

    // Literal matching: neither the probe nor "everyone" comes back.
    expect(rows.some((p) => p.id === probe.id), `"${term}" matcht die Probe-Person`).toBe(false);
    if (allCount > 0) expect(rows.length).toBeLessThan(allCount);
    await expect(probeRow).toHaveCount(0);
  });
}

// ---------------------------------------------------------------------------
// 5. Empty / whitespace-only first name
// ---------------------------------------------------------------------------

const BLANK_BUG = "Bug #86: whitespace-only Vorname wird gespeichert (z.string().min(1) ohne trim)";
const BLANK_FIRST_NAMES: { label: string; value: string; bug?: string }[] = [
  { label: "leer", value: "" },
  { label: "nur Leerzeichen", value: "   ", bug: BLANK_BUG },
  { label: "Tab/Newline", value: "\t\n ", bug: BLANK_BUG },
];

for (const { label, value, bug } of BLANK_FIRST_NAMES) {
  test(`5. tRPC: Vorname ${label} → 4xx`, async () => {
    if (bug) test.fail(true, bug);
    const personEmail = qaEmail();
    const res = await createPerson({ firstName: value, lastName: `${PREFIX}-blank`, email: personEmail });
    expect(res.status, JSON.stringify(res.error)).toBeLessThan(500);
    expectClean();
    if (res.status === 200) note("behavior", `Vorname ${JSON.stringify(value)} → HTTP 200, Person gespeichert`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.error?.data?.code).toBe("BAD_REQUEST");
    expect(await db.person.count({ where: { email: personEmail } })).toBe(0);
  });
}
