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

// Contact search – person.list / company.list ({ search }) against the live
// server. Both use Prisma `contains` + mode "insensitive" on
// firstName/lastName/email (person) resp. name (company), capped at 200 rows.
//  1. no login → 401, no data leak
//  2. hits by first name / last name / e-mail, case-insensitive, umlauts, emoji
//  3. substring hits; no hit → empty list
//  4. SQL-ish / XSS / 5000-char terms → no 5xx, no Prisma internals
//  5. company search
//  6. known bug #85 (test.fail if still broken): "%" / "_" act as wildcards
//  7. UI /contacts (1440x900): search box filters the table
// Records carry the per-run prefix QA-SRCH-<ts> (or qa+…@example.com) and are
// removed in afterAll — only the IDs this run created (plus the prefix).
// Assertions only look at this run's records; foreign rows are never asserted
// on except as "not all of them". No logout anywhere (#71).

const TS = Date.now();
const PREFIX = `QA-SRCH-${TS}`;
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
  COMPANY: new Set<string>(),
};
const createdEmails = new Set<string>();

const consoleErrors: string[] = [];
const serverErrors: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;

type QaPerson = { id: string; firstName: string; lastName: string; email: string };
/** Umlaut person: first name contains "qa-müller", last name "Ölbaum<ts>". */
const mueller: QaPerson = { id: "", firstName: `${PREFIX}-qa-müller`, lastName: `Ölbaum${TS}`, email: "" };
/** Emoji in the name. */
const emoji: QaPerson = { id: "", firstName: `${PREFIX}-Stern🚀`, lastName: `Funke🎉${TS}`, email: "" };
/** Probe: no %, _ or umlaut anywhere — must not match wildcard / injection terms. */
const probe: QaPerson = { id: "", firstName: `${PREFIX}-Probe`, lastName: `Zebra${TS}`, email: "" };
const company = { id: "", name: `${PREFIX}-Firma Ärger GmbH` };

function track(p: Page) {
  p.on("console", (msg) => {
    if (msg.type() !== "error") return;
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
  /prisma|invocation|Invalid `|node_modules|\bat \S+ \(\S+:\d+:\d+\)|"stack"\s*:|\bP20\d\d\b|Unique constraint|Foreign key constraint|ECONNREFUSED|syntax error at|SQLSTATE/i;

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

async function trpcPost(path: string, input: unknown, client: APIRequestContext = api): Promise<TrpcResult> {
  const res = await client.post(`/api/trpc/${path}`, {
    data: JSON.stringify({ json: input }),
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

async function createPerson(p: QaPerson) {
  p.email = qaEmail();
  createdEmails.add(p.email);
  const res = await trpcPost("person.create", { firstName: p.firstName, lastName: p.lastName, email: p.email });
  const id = (res.data as { id?: string } | undefined)?.id;
  if (id) created.PERSON.add(id);
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  p.id = id!;
}

type Row = { id: string; firstName?: string; lastName?: string; email?: string | null; name?: string };

/** person.list / company.list with a search term; asserts 200 + no internals. */
async function search(path: "person.list" | "company.list", term: string): Promise<Row[]> {
  const res = await trpcGet(path, { search: term });
  const label = `${path}(${JSON.stringify(term.slice(0, 40))}${term.length > 40 ? "…" : ""})`;
  expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBe(200);
  expectNoLeak(res.text, label);
  expect(Array.isArray(res.data), `${label}: keine Liste`).toBe(true);
  return res.data as Row[];
}

const OURS = () => [mueller, emoji, probe];
/** Which of this run's persons are in the result (sorted ids). */
const ourHits = (rows: Row[]) =>
  rows
    .map((r) => r.id)
    .filter((id) => created.PERSON.has(id))
    .sort();
const ids = (...ps: QaPerson[]) => ps.map((p) => p.id).sort();

function expectClean() {
  expect(serverErrors, serverErrors.join("\n")).toEqual([]);
  expect(consoleErrors, consoleErrors.join("\n")).toEqual([]);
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

  for (const p of OURS()) await createPerson(p);
  const res = await trpcPost("company.create", { name: company.name });
  const id = (res.data as { id?: string } | undefined)?.id;
  if (id) created.COMPANY.add(id);
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  company.id = id!;
});

test.beforeEach(() => {
  consoleErrors.length = 0;
  serverErrors.length = 0;
});

test.afterAll(async () => {
  await context?.close();
  const emails = [...createdEmails];
  const personWhere = {
    OR: [
      { id: { in: [...created.PERSON] } },
      { firstName: { startsWith: PREFIX } },
      ...emails.map((e) => ({ email: { equals: e, mode: "insensitive" as const } })),
    ],
  };
  const companyWhere = {
    OR: [{ id: { in: [...created.COMPANY] } }, { name: { startsWith: PREFIX } }],
  };
  (await db.person.findMany({ where: personWhere, select: { id: true } })).forEach((r) => created.PERSON.add(r.id));
  (await db.company.findMany({ where: companyWhere, select: { id: true } })).forEach((r) => created.COMPANY.add(r.id));
  for (const id of created.PERSON) await db.$transaction((tx) => deleteEntityCascade(tx, "PERSON", id));
  for (const id of created.COMPANY) await db.$transaction((tx) => deleteEntityCascade(tx, "COMPANY", id));
  const leftovers = {
    persons: await db.person.count({ where: personWhere }),
    companies: await db.company.count({ where: companyWhere }),
  };
  await db.$disconnect();
  console.log(
    `[search-cleanup] ${PREFIX}: deleted persons=${created.PERSON.size} companies=${created.COMPANY.size} ` +
      `leftovers=${JSON.stringify(leftovers)}`
  );
  expect(leftovers).toEqual({ persons: 0, companies: 0 });
});

// ---------------------------------------------------------------------------
// 1. No login
// ---------------------------------------------------------------------------

test("1. ohne Login: person.list/company.list mit search → 401, kein Datenleak", async ({ baseURL }) => {
  const anon = await playwrightRequest.newContext({ baseURL });
  try {
    for (const path of ["person.list", "company.list"]) {
      for (const term of [PREFIX, "a", ""]) {
        const res = await trpcGet(path, { search: term }, anon);
        const label = `${path} anonym ${JSON.stringify(term)}`;
        expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBe(401);
        expectNoLeak(res.text, label);
        expect(res.error?.data?.code).toBe("UNAUTHORIZED");
        expect(res.data).toBeUndefined();
        expect(res.text).not.toContain(PREFIX);
        expect(res.text).not.toContain("@example.com");
        for (const p of OURS()) expect(res.text).not.toContain(p.id);
      }
    }
  } finally {
    await anon.dispose();
  }
  expectClean();
});

// ---------------------------------------------------------------------------
// 2. Hits by first name / last name / e-mail
// ---------------------------------------------------------------------------

test("2a. Vorname: case-insensitive inkl. Umlaut (qa-müller / QA-MÜLLER)", async () => {
  for (const term of [mueller.firstName, mueller.firstName.toUpperCase(), mueller.firstName.toLowerCase()]) {
    const rows = await search("person.list", term);
    expect(ourHits(rows), term).toEqual(ids(mueller));
    // Unique prefix: nothing foreign can match.
    expect(rows.map((r) => r.id), term).toEqual([mueller.id]);
    expect(rows[0].firstName).toBe(mueller.firstName);
  }
  expectClean();
});

test("2b. Nachname: Umlaut am Anfang, case-insensitive (Ölbaum / ÖLBAUM / ölbaum)", async () => {
  for (const term of [mueller.lastName, mueller.lastName.toUpperCase(), mueller.lastName.toLowerCase()]) {
    const rows = await search("person.list", term);
    expect(rows.map((r) => r.id), term).toEqual([mueller.id]);
  }
  expectClean();
});

test("2c. E-Mail: exakt und in Großbuchstaben", async () => {
  for (const p of OURS()) {
    for (const term of [p.email, p.email.toUpperCase()]) {
      const rows = await search("person.list", term);
      expect(rows.map((r) => r.id), term).toEqual([p.id]);
      expect(rows[0].email).toBe(p.email);
    }
  }
  expectClean();
});

test("2d. Emoji im Vor- und Nachnamen wird gefunden und unverändert zurückgegeben", async () => {
  for (const term of [emoji.firstName, `${PREFIX}-STERN🚀`, emoji.lastName, `🎉${TS}`]) {
    const rows = await search("person.list", term);
    expect(rows.map((r) => r.id), term).toEqual([emoji.id]);
    expect(rows[0].firstName).toBe(emoji.firstName);
    expect(rows[0].lastName).toBe(emoji.lastName);
  }
  expectClean();
});

// ---------------------------------------------------------------------------
// 3. Substrings and misses
// ---------------------------------------------------------------------------

test("3a. Teilstring-Treffer (Mitte von Präfix, Name, E-Mail)", async () => {
  // Middle of the prefix (case changed) → all three QA persons.
  expect(ourHits(await search("person.list", `srch-${TS}`))).toEqual(ids(...OURS()));
  // Substrings of a single name/e-mail.
  expect(ourHits(await search("person.list", `${TS}-qa-mü`))).toEqual(ids(mueller));
  expect(ourHits(await search("person.list", `lbaum${TS}`))).toEqual(ids(mueller));
  expect(ourHits(await search("person.list", `ebra${TS}`))).toEqual(ids(probe));
  const local = probe.email.slice(3, probe.email.indexOf("@")); // random part of qa+<rand>@
  expect(ourHits(await search("person.list", local.slice(1, -1)))).toEqual(ids(probe));
  expectClean();
});

test("3b. Nicht-Treffer → leere Liste, kein 5xx", async () => {
  for (const term of [`${PREFIX}-gibt-es-nicht`, `zz-${rand()}-${rand()}-nix`, `${PREFIX}-qa-mueller`]) {
    expect(await search("person.list", term), term).toEqual([]);
  }
  expectClean();
});

test("3c. leerer Suchbegriff wird wie 'ohne Filter' behandelt (QA-Person dabei, kein 5xx)", async () => {
  const rows = await search("person.list", "");
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.length).toBeLessThanOrEqual(200);
  // Newest first: the just-created QA persons are within the 200-row cap.
  expect(ourHits(rows)).toEqual(ids(...OURS()));
  expectClean();
});

// ---------------------------------------------------------------------------
// 4. Hostile terms
// ---------------------------------------------------------------------------

const HOSTILE = [
  "' OR 1=1 --",
  "' OR '1'='1",
  '"; DROP TABLE "Person"; --',
  "1; SELECT pg_sleep(0) --",
  "<script>alert(1)</script>",
  '"><img src=x onerror=alert(1)>',
  "\\",
  "a".repeat(5000),
  "ü🚀".repeat(1000),
];

test("4a. SQL-/XSS-artige und überlange Begriffe → 200, keine Interna, Probe nicht getroffen", async () => {
  for (const term of HOSTILE) {
    const res = await trpcGet("person.list", { search: term });
    const label = `person.list(${JSON.stringify(term.slice(0, 30))}, len=${term.length})`;
    expectNoLeak(res.text, label);
    // A very long (URL-encoded) GET may hit the server's header/URL limit:
    // 414/431 is a clean rejection; anything else must be a normal 200.
    if (term.length >= 1000 && [414, 431].includes(res.status)) {
      console.log(`[search] ${label}: HTTP ${res.status} (URL-Limit)`);
      continue;
    }
    expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBe(200);
    expect(ourHits(res.data as Row[]), `${label} trifft QA-Personen`).toEqual([]);
  }
  expectClean();
});

test("4b. Feindliche Begriffe mit Präfix → leere Liste (literal, kein OR 1=1)", async () => {
  for (const term of HOSTILE.slice(0, 6)) {
    expect(await search("person.list", `${PREFIX}${term}`), term).toEqual([]);
    expect(await search("company.list", `${PREFIX}${term}`), term).toEqual([]);
  }
  // The DB is still there and our rows are intact.
  expect((await search("person.list", probe.email)).map((r) => r.id)).toEqual([probe.id]);
  expectClean();
});

// New finding (nightly 2026-12-13, root cause of a #92 instance): a NUL byte in
// the term reaches PostgreSQL unfiltered → 22021 "invalid byte sequence" →
// HTTP 500 with the raw Prisma message. Expected: 200/[] or a 400.
test("4c. NUL-Byte im Suchbegriff → kein 5xx, keine Interna (neu, #120, vgl. #92)", async () => {
  test.fail(true, "NUL-Byte → 500 mit Prisma-/PostgreSQL-Interna (22021), #120, vgl. #92");
  for (const path of ["person.list", "company.list"]) {
    for (const term of ["\u0000", `${PREFIX}\u0000x`]) {
      const res = await trpcGet(path, { search: term });
      const label = `${path}(NUL, len=${term.length})`;
      expectNoLeak(res.text, label);
      expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBeLessThan(500);
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Company search
// ---------------------------------------------------------------------------

test("5. Firmensuche: Teilstring, case-insensitive, Umlaut; Nicht-Treffer leer", async () => {
  for (const term of [company.name, company.name.toUpperCase(), `srch-${TS}-firma ärger`, `${TS}-FIRMA ÄRGER`]) {
    const rows = await search("company.list", term);
    expect(rows.map((r) => r.id), term).toEqual([company.id]);
    expect(rows[0].name).toBe(company.name);
  }
  expect(await search("company.list", `${PREFIX}-Firma Aerger`)).toEqual([]);
  // company.list searches the name only — a QA person's e-mail is no hit.
  expect(await search("company.list", probe.email)).toEqual([]);
  for (const term of HOSTILE) {
    const res = await trpcGet("company.list", { search: term });
    expect(res.status, `company.list len=${term.length}: ${res.text.slice(0, 300)}`).toBeLessThan(500);
    expectNoLeak(res.text, `company.list len=${term.length}`);
  }
  expectClean();
});

// ---------------------------------------------------------------------------
// 6. Known bug #85: LIKE metacharacters
// ---------------------------------------------------------------------------

for (const term of ["%", "_"]) {
  test(`6. #85 Suche ${JSON.stringify(term)} liefert nicht alle Personen (Probe ohne ${term} nicht getroffen)`, async () => {
    // #85: still reproducible (nightly 2026-12-13) — contains → ILIKE '%<term>%' without escaping.
    test.fail(true, `#85: Suche "${term}" wirkt als LIKE-Wildcard und liefert alle Personen`);
    const res = await trpcGet("person.list", { search: term });
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    expectNoLeak(res.text, `person.list(${term})`);
    const rows = res.data as Row[];
    const all = await search("person.list", "");
    console.log(`[#85] person.list(${JSON.stringify(term)}): ${rows.length} Treffer (ungefiltert: ${all.length})`);
    // None of the QA persons contains the character → none may match.
    expect(ourHits(rows), `#85: "${term}" wirkt als Wildcard`).toEqual([]);
    // Prefix + metacharacter must be literal as well.
    expect(ourHits(await search("person.list", `${PREFIX}${term}`)), `#85: "${PREFIX}${term}"`).toEqual([]);
    expect(ourHits(await search("person.list", `${PREFIX}-Pr${term}be`)), `#85: Pr${term}be`).toEqual([]);
    expect(await search("company.list", `${PREFIX}${term}`)).toEqual([]);
    if (all.length > 0) expect(rows.length).toBeLessThan(all.length);
    expectClean();
  });
}

// ---------------------------------------------------------------------------
// 7. UI /contacts
// ---------------------------------------------------------------------------

test("7. UI /contacts (1440x900): Suchfeld filtert, QA-Person erscheint, andere verschwinden", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const response = await page.goto("/contacts");
  expect(response?.status()).toBeLessThan(400);
  await expect(page.getByRole("heading", { name: "Kontakte", level: 1 })).toBeVisible();
  const box = page.getByPlaceholder("Suche nach Name oder E-Mail…");
  await expect(box).toBeVisible();
  const row = (p: QaPerson) => page.getByRole("row").filter({ hasText: p.email });
  const bodyRows = page.locator("tbody tr");

  // Substring of the prefix → all three QA persons, nothing foreign.
  await box.fill(`srch-${TS}`);
  for (const p of OURS()) await expect(row(p)).toHaveCount(1, { timeout: 15_000 });
  await expect(bodyRows).toHaveCount(3);

  // Typed character by character, upper case + umlaut → only the müller person.
  await box.fill("");
  await box.pressSequentially(`${TS}-QA-MÜLLER`, { delay: 20 });
  await expect(row(mueller)).toHaveCount(1, { timeout: 15_000 });
  await expect(row(emoji)).toHaveCount(0);
  await expect(row(probe)).toHaveCount(0);
  await expect(bodyRows).toHaveCount(1);
  const link = row(mueller).getByRole("link", { name: `${mueller.firstName} ${mueller.lastName}` });
  await expect(link).toHaveAttribute("href", `/contacts/${mueller.id}`);

  // Emoji search.
  await box.fill(`🎉${TS}`);
  await expect(row(emoji)).toHaveCount(1, { timeout: 15_000 });
  await expect(row(emoji)).toContainText(emoji.firstName);
  await expect(bodyRows).toHaveCount(1);

  // XSS term: rendered nowhere as markup, no dialog, empty table.
  page.once("dialog", (d) => {
    consoleErrors.push(`unerwarteter Dialog: ${d.message()}`);
    void d.dismiss();
  });
  await box.fill(`${PREFIX}<script>alert(1)</script>`);
  await expect(bodyRows).toHaveCount(0, { timeout: 15_000 });

  // Miss → empty; clearing restores the QA person in the unfiltered list.
  await box.fill(`${PREFIX}-gibt-es-nicht`);
  await expect(bodyRows).toHaveCount(0, { timeout: 15_000 });
  await box.fill("");
  await expect(row(probe)).toHaveCount(1, { timeout: 15_000 });
  expectClean();
});
