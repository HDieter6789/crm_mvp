import {
  expect,
  request as playwrightRequest,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { mkdirSync } from "node:fs";
import { deleteEntityCascade } from "../../../src/server/entities/deleteCascade";

// Area D – cross-cutting "try to break it" checks against the live server:
//  1. deal amounts (negative, 0, huge, Infinity/NaN, fractions, strings)
//  2. inputs for companies, deals and tasks (blank, 5,000 chars, HTML, SQL,
//     emoji) and invalid task due dates
//  3. duplicates (person e-mail, company name/domain)
//  4. concurrent edits and parallel double submits
//  5. page sweep (sidebar nav) on desktop and mobile: status, console,
//     load time, horizontal scrolling, screenshots to /tmp/d-screens
//  6. tRPC robustness (broken JSON, wrong types, unknown procedure, 2 MB)
//  7. login robustness and brute force (only qa+…@example.com addresses)
// Never 5xx, never Prisma internals / stack traces in a response or the UI.
// Records carry the per-run prefix QA-D-<ts> (or qa+…@example.com) and are
// removed in afterAll — only the IDs this run created.
// Known issues referenced, not re-reported: #55 #71 #73 #78 #79 #80 #81 #85
// #86 #13. No logout anywhere (#71: it would revoke the shared admin's JWTs).

const TS = Date.now();
const PREFIX = `QA-D-${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);
const qaEmail = () => `qa+${rand()}@example.com`;
const SCREEN_DIR = "/tmp/d-screens";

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
  DEAL: new Set<string>(),
  task: new Set<string>(),
};
const createdEmails = new Set<string>();

const consoleErrors: string[] = [];
const serverErrors: string[] = [];
const dialogs: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;
/** A QA person the tasks of this run hang on (removed with it by the cascade). */
let anchorPersonId = "";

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

async function newLoggedInContext(browser: Browser, baseURL: string | undefined, viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ baseURL, viewport });
  const p = await ctx.newPage();
  track(p);
  await login(p);
  return { ctx, p };
}

type TrpcError = { message?: string; data?: { code?: string; httpStatus?: number } };
type TrpcResult = { status: number; data: unknown; error: TrpcError | null; text: string };

// Prisma / Node internals that must never reach a client.
const LEAK = /PrismaClient|prisma\.\w+\.\w+\(|Invalid `|node_modules|\bat \S+ \(\S+:\d+:\d+\)|"stack"\s*:|\bP20\d\d\b|Unique constraint|Foreign key constraint|value out of range|ECONNREFUSED/i;

function expectNoLeak(text: string, label: string) {
  expect(LEAK.exec(text)?.[0] ?? null, `${label}: Interna im Response/UI: ${text.slice(0, 300)}`).toBeNull();
}

/** POST with an arbitrary (already serialized) body. */
async function trpcRaw(
  path: string,
  body: string,
  client: APIRequestContext = api,
  contentType = "application/json"
): Promise<TrpcResult> {
  const res = await client.post(`/api/trpc/${path}`, {
    data: body,
    headers: { "content-type": contentType },
    maxRedirects: 0,
  });
  const text = await res.text();
  let parsed: { result?: { data?: { json?: unknown } }; error?: { json?: TrpcError } } | null = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (res.status() >= 500) serverErrors.push(`${res.status()} POST ${path}: ${text.slice(0, 200)}`);
  return { status: res.status(), data: parsed?.result?.data?.json, error: parsed?.error?.json ?? null, text };
}

/** superjson envelope; `meta` e.g. `{ values: { dueDate: ["Date"] } }`. */
async function trpcPost(path: string, input: unknown, meta?: unknown, client: APIRequestContext = api) {
  return trpcRaw(path, JSON.stringify(meta ? { json: input, meta } : { json: input }), client);
}

async function trpcGet(path: string, input?: unknown, client: APIRequestContext = api): Promise<TrpcResult> {
  const url =
    input === undefined
      ? `/api/trpc/${path}`
      : `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const res = await client.get(url, { maxRedirects: 0 });
  const text = await res.text();
  const body = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  })();
  if (res.status() >= 500) serverErrors.push(`${res.status()} GET ${path}: ${text.slice(0, 200)}`);
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null, text };
}

function rememberId(kind: keyof typeof created, res: TrpcResult) {
  const id = (res.data as { id?: string } | undefined)?.id;
  if (id) created[kind].add(id);
  return id;
}

async function createCompany(input: Record<string, unknown>, client: APIRequestContext = api) {
  const res = await trpcPost("company.create", input, undefined, client);
  rememberId("COMPANY", res);
  return res;
}

async function createDeal(input: Record<string, unknown>, meta?: unknown, client: APIRequestContext = api) {
  const res = await trpcPost("deal.create", input, meta, client);
  rememberId("DEAL", res);
  return res;
}

async function createTask(input: Record<string, unknown>, meta?: unknown) {
  const res = await trpcPost("task.create", { personId: anchorPersonId, ...input }, meta);
  rememberId("task", res);
  return res;
}

async function createPerson(input: Record<string, unknown>, client: APIRequestContext = api) {
  if (typeof input.email === "string" && input.email) createdEmails.add(input.email);
  const res = await trpcPost("person.create", input, undefined, client);
  rememberId("PERSON", res);
  return res;
}

async function deleteNow(kind: "PERSON" | "COMPANY" | "DEAL", id: string) {
  await db.$transaction((tx) => deleteEntityCascade(tx, kind, id));
  created[kind].delete(id);
}

function formatMsg(res: TrpcResult) {
  return (res.error?.message ?? "").slice(0, 160);
}

function note(type: string, description: string) {
  test.info().annotations.push({ type, description });
}

function expectClean() {
  expect(serverErrors, serverErrors.join("\n")).toEqual([]);
  expect(consoleErrors, consoleErrors.join("\n")).toEqual([]);
  expect(dialogs, dialogs.join("\n")).toEqual([]);
}

function expect4xx(res: TrpcResult, label: string) {
  expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBeGreaterThanOrEqual(400);
  expect(res.status, `${label}: ${res.text.slice(0, 300)}`).toBeLessThan(500);
  expectNoLeak(res.text, label);
}

/** No NaN / Infinity / exponent notation in the visible text. */
async function expectSaneNumbers(p: Page, label: string) {
  const text = await p.evaluate(() => document.body.innerText);
  const hit = /NaN|Infinity|∞|\d(?:[.,]\d+)?e[+-]\d/i.exec(text);
  expect(hit?.[0] ?? null, `${label}: ungültige Zahl im UI`).toBeNull();
}

async function injectedScripts(p: Page) {
  return p.evaluate(
    () => Array.from(document.querySelectorAll("script")).filter((s) => s.textContent?.includes("alert(1)")).length
  );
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
  const anchor = await createPerson({ firstName: `${PREFIX}-anchor`, lastName: "Tasks", email: qaEmail() });
  expect(anchor.status, anchor.text).toBe(200);
  anchorPersonId = (anchor.data as { id: string }).id;
});

test.beforeEach(() => {
  consoleErrors.length = 0;
  serverErrors.length = 0;
  dialogs.length = 0;
});

test.afterAll(async () => {
  await context?.close();
  // Only rows this run created: collected IDs plus this run's unique prefix
  // and e-mails (covers a create whose response got lost).
  const emails = [...createdEmails];
  const [persons, companies, deals] = await Promise.all([
    db.person.findMany({
      where: {
        OR: [
          { firstName: { startsWith: PREFIX } },
          ...emails.map((e) => ({ email: { equals: e, mode: "insensitive" as const } })),
        ],
      },
      select: { id: true },
    }),
    db.company.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.deal.findMany({ where: { title: { startsWith: PREFIX } }, select: { id: true } }),
  ]);
  persons.forEach((r) => created.PERSON.add(r.id));
  companies.forEach((r) => created.COMPANY.add(r.id));
  deals.forEach((r) => created.DEAL.add(r.id));
  const ids = {
    PERSON: [...created.PERSON],
    COMPANY: [...created.COMPANY],
    DEAL: [...created.DEAL],
    task: [...created.task],
  };
  await db.task.deleteMany({ where: { id: { in: ids.task } } });
  for (const kind of ["DEAL", "PERSON", "COMPANY"] as const) {
    for (const id of ids[kind]) await db.$transaction((tx) => deleteEntityCascade(tx, kind, id));
  }
  const allIds = [...ids.PERSON, ...ids.COMPANY, ...ids.DEAL];
  const leftovers = {
    persons: await db.person.count({
      where: {
        OR: [
          { id: { in: ids.PERSON } },
          { firstName: { startsWith: PREFIX } },
          ...emails.map((e) => ({ email: { equals: e, mode: "insensitive" as const } })),
        ],
      },
    }),
    companies: await db.company.count({ where: { OR: [{ id: { in: ids.COMPANY } }, { name: { startsWith: PREFIX } }] } }),
    deals: await db.deal.count({ where: { OR: [{ id: { in: ids.DEAL } }, { title: { startsWith: PREFIX } }] } }),
    tasks: await db.task.count({
      where: { OR: [{ id: { in: ids.task } }, { relatedEntityId: { in: allIds } }, { personId: { in: ids.PERSON } }] },
    }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: allIds } } }),
    activityEvents: await db.activityEvent.count({ where: { entityId: { in: allIds } } }),
  };
  await db.$disconnect();
  console.log(
    `[d-cleanup] ${PREFIX}: deleted persons=${ids.PERSON.length} companies=${ids.COMPANY.length} ` +
      `deals=${ids.DEAL.length} tasks=${ids.task.length} leftovers=${JSON.stringify(leftovers)}`
  );
  expect(leftovers).toEqual({ persons: 0, companies: 0, deals: 0, tasks: 0, customFieldValues: 0, activityEvents: 0 });
});

// ---------------------------------------------------------------------------
// 5. Page sweep (first, before this run adds records to the lists)
// ---------------------------------------------------------------------------

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
} as const;

const MAX_LOAD_MS = 3000;
const sweepPages: string[] = [];
const sweepTimings: string[] = [];

test("5.0 Sidebar-Navigation ermitteln, tote Menüpunkte / Chatbot-Eintrag prüfen", async () => {
  await page.goto("/dashboard");
  const nav = page.getByRole("navigation", { name: "Hauptnavigation" }).first();
  const links = nav.getByRole("link");
  await expect(links.first()).toBeVisible();
  const entries = await links.evaluateAll((els) =>
    els.map((a) => ({ href: a.getAttribute("href") ?? "", label: a.textContent?.trim() ?? "" }))
  );
  note("nav", entries.map((e) => `${e.label} → ${e.href}`).join(", "));
  expect(entries.length).toBeGreaterThan(0);
  // The command palette additionally offers /settings (not in the sidebar).
  for (const href of [...entries.map((e) => e.href), "/settings"]) {
    if (!sweepPages.includes(href)) sweepPages.push(href);
  }

  // Every menu target must answer < 400 (redirects are followed).
  const dead: string[] = [];
  for (const href of sweepPages) {
    const res = await api.get(href);
    if (res.status() >= 400) dead.push(`${href} → ${res.status()}`);
  }
  expect(dead, "tote Menüpunkte").toEqual([]);

  // A chatbot / assistant entry anywhere in the shell must not be dead either.
  const chat = await page
    .locator("a, button")
    .filter({ hasText: /chat|bot\b|assistent|\bKI\b/i })
    .evaluateAll((els) => els.map((el) => `${el.tagName} "${el.textContent?.trim()}" ${el.getAttribute("href") ?? ""}`));
  note("chatbot", chat.length ? `Chatbot-Elemente: ${chat.join("; ")}` : "Kein Chatbot-Menüpunkt in Sidebar/TopBar vorhanden.");
  for (const entry of chat) {
    const href = /\s(\/\S*)$/.exec(entry)?.[1];
    if (href) expect((await api.get(href)).status(), `Chatbot-Link ${href}`).toBeLessThan(400);
  }
  expectClean();
});

for (const [vpName, viewport] of Object.entries(VIEWPORTS)) {
  test(`5.${vpName === "desktop" ? 1 : 2} Seiten-Sweep ${vpName} ${viewport.width}x${viewport.height}: <500, keine Konsolenfehler, ≤3 s, kein H-Scroll, Screenshot`, async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    expect(sweepPages.length).toBeGreaterThan(0);
    mkdirSync(SCREEN_DIR, { recursive: true });
    const ctx = await browser.newContext({
      baseURL: testInfo.project.use.baseURL,
      viewport,
      ...(vpName === "mobile" ? { isMobile: true, hasTouch: true } : {}),
    });
    const p = await ctx.newPage();
    track(p);
    await login(p);
    consoleErrors.length = 0;

    const problems: string[] = [];
    // href → sweep pages it was found on (needed to re-collect fresh detail-link samples).
    const internalLinks = new Map<string, Set<string>>();
    for (const path of sweepPages) {
      const res = await p.goto(path, { waitUntil: "load" });
      const status = res?.status() ?? 0;
      const loadMs = await p.evaluate(() => {
        const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        return Math.round(nav ? nav.loadEventEnd - nav.startTime : -1);
      });
      await p.waitForLoadState("networkidle");
      const overflow = await horizontalOverflow(p);
      const slug = path.replace(/^\//, "").replace(/\//g, "_") || "root";
      await p.screenshot({ path: `${SCREEN_DIR}/${slug}-${vpName}.png`, fullPage: true });
      sweepTimings.push(`${path} @${vpName}: HTTP ${status}, load ${loadMs} ms, overflow ${overflow}px`);
      note("sweep", `${path}: HTTP ${status}, load ${loadMs} ms, H-Overflow ${overflow}px`);

      if (status >= 400) problems.push(`${path}: HTTP ${status}`);
      if (new URL(p.url()).pathname === "/login") problems.push(`${path}: Redirect auf /login`);
      if (loadMs > MAX_LOAD_MS) problems.push(`${path}: Ladezeit ${loadMs} ms > ${MAX_LOAD_MS}`);
      // Mobile /contacts: page-level overflow is checked separately (#81).
      const knownOverflow = vpName === "mobile" && path === "/contacts";
      if (overflow > 0 && !knownOverflow) problems.push(`${path}: horizontales Scrollen ${overflow}px`);
      await expectSaneNumbers(p, path);
      expectNoLeak(await p.evaluate(() => document.body.innerText), path);

      for (const href of await p.locator("a[href^='/']").evaluateAll((els) => els.map((a) => a.getAttribute("href")!))) {
        if (!internalLinks.has(href)) internalLinks.set(href, new Set());
        internalLinks.get(href)!.add(path);
      }
    }

    // Dead in-page links. Static links: every one, strict. Detail routes (/x/:id): parallel specs
    // may delete their QA records between collecting and checking, so a 4xx sample only counts
    // if up to MAX_ID_SAMPLES samples of the same pattern – incl. ones freshly re-collected from
    // the source pages – are ALL >= 400.
    const MAX_ID_SAMPLES = 5;
    const ID_RE = /\/[a-z0-9]{20,}$/i;
    const patternOf = (href: string) => href.replace(ID_RE, "/:id");
    const byPattern = new Map<string, string[]>();
    for (const href of internalLinks.keys()) {
      const pattern = patternOf(href);
      byPattern.set(pattern, [...(byPattern.get(pattern) ?? []), href]);
    }
    const checked: string[] = [];
    const statusOf = async (href: string) => {
      checked.push(href);
      return (await ctx.request.get(href)).status();
    };
    for (const [pattern, hrefs] of byPattern) {
      if (!ID_RE.test(hrefs[0])) {
        const status = await statusOf(hrefs[0]);
        if (status >= 400) problems.push(`toter Link ${hrefs[0]} → ${status}`);
        continue;
      }
      const failed: string[] = [];
      let ok = false;
      for (const href of hrefs.slice(0, MAX_ID_SAMPLES)) {
        const status = await statusOf(href);
        if (status < 400) {
          ok = true;
          break;
        }
        failed.push(`${href} → ${status}`);
      }
      if (!ok) {
        // All initial samples failed: re-collect current links of this pattern from the pages
        // they came from; a link still rendered there must resolve.
        const sources = new Set(hrefs.flatMap((h) => [...internalLinks.get(h)!]));
        const fresh = new Set<string>();
        for (const src of sources) {
          await p.goto(src, { waitUntil: "load" });
          for (const href of await p.locator("a[href^='/']").evaluateAll((els) => els.map((a) => a.getAttribute("href")!))) {
            if (patternOf(href) === pattern) fresh.add(href);
          }
        }
        let freshChecked = 0;
        for (const href of [...fresh].slice(0, MAX_ID_SAMPLES)) {
          freshChecked++;
          const status = await statusOf(href);
          if (status < 400) {
            ok = true;
            break;
          }
          failed.push(`${href} → ${status} (neu gesammelt)`);
        }
        if (!ok && freshChecked === 0) {
          note("links", `${pattern}: alle Samples verschwunden (parallel gelöscht), kein Link mehr auf ${[...sources].join(", ")}`);
          ok = true;
        }
      }
      if (!ok) problems.push(`toter Link ${pattern}: alle Samples ≥400 – ${failed.join("; ")}`);
    }
    note("links", `geprüfte interne Links: ${checked.join(", ")}`);
    await ctx.close();
    expect(problems, problems.join("\n")).toEqual([]);
    expectClean();
  });
}

test("5.3 Mobil 390px /contacts: Kontakttabelle passt in den Viewport, kein H-Scroll (#81)", async ({ browser }, testInfo) => {
  // BUG: #81 (bekannt) – Kontakttabelle mobil zu breit, Erwartung: kein Seiten-H-Scroll bei 390px.
  test.fail(true, "Bekannt: Issue #81 mobile Kontakttabelle");
  const ctx = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    viewport: VIEWPORTS.mobile,
    isMobile: true,
    hasTouch: true,
  });
  const p = await ctx.newPage();
  await login(p);
  await p.goto("/contacts");
  await expect(p.getByRole("table")).toBeVisible();
  await p.waitForLoadState("networkidle");
  const overflow = await horizontalOverflow(p);
  const tableOverflow = await p.evaluate(() => {
    const t = document.querySelector("table");
    return t ? Math.max(0, t.getBoundingClientRect().right - window.innerWidth) : 0;
  });
  note("behavior", `/contacts mobil: Seiten-Overflow ${overflow}px, Tabelle ragt ${Math.round(tableOverflow)}px über den Viewport`);
  await ctx.close();
  expect(Math.max(overflow, tableOverflow)).toBeLessThanOrEqual(0);
});

// ---------------------------------------------------------------------------
// 1. Deal amounts
// ---------------------------------------------------------------------------

// ValidationRule on the live DB: amount > 50,000 requires decisionMaker.
const DM = { decisionMaker: `${PREFIX}-dm` };

type AmountCase = { label: string; body: string; expect: "4xx" | "saved" | "either"; stored?: number };
const dealBody = (amountJson: string, extra = "") =>
  `{"json":{"title":"${PREFIX}-amount-${rand()}","amount":${amountJson},"stage":"LEAD","customFields":${JSON.stringify(DM)}}${extra}}`;

const AMOUNT_CASES: AmountCase[] = [
  { label: "negativ (-1)", body: dealBody("-1"), expect: "4xx" },
  { label: "0", body: dealBody("0"), expect: "saved", stored: 0 },
  { label: "0.005", body: dealBody("0.005"), expect: "saved", stored: 0.005 },
  // Upper bound DEAL_AMOUNT_MAX = 1e12 (#89).
  { label: "1e12 (Obergrenze)", body: dealBody("1e12"), expect: "saved", stored: 1e12 },
  { label: "1e12 + 0.01", body: dealBody("1000000000000.01"), expect: "4xx" },
  { label: "1e15", body: dealBody("1e15"), expect: "4xx" },
  { label: "1e308", body: dealBody("1e308"), expect: "4xx" },
  { label: "1e309 (JSON → Infinity)", body: dealBody("1e309"), expect: "4xx" },
  { label: "Infinity via superjson", body: dealBody('"Infinity"', ',"meta":{"values":{"amount":["number"]}}'), expect: "4xx" },
  { label: "-Infinity via superjson", body: dealBody('"-Infinity"', ',"meta":{"values":{"amount":["number"]}}'), expect: "4xx" },
  { label: "NaN via superjson", body: dealBody('"NaN"', ',"meta":{"values":{"amount":["number"]}}'), expect: "4xx" },
  { label: 'String "100"', body: dealBody('"100"'), expect: "4xx" },
  { label: 'String "abc"', body: dealBody('"abc"'), expect: "4xx" },
  { label: "null", body: dealBody("null"), expect: "4xx" },
];

for (const c of AMOUNT_CASES) {
  test(`1. deal.create Betrag ${c.label} → ${c.expect === "4xx" ? "4xx" : "gespeichert/4xx"}, nie 5xx`, async () => {
    const res = await trpcRaw("deal.create", c.body);
    const id = rememberId("DEAL", res);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(500);
    expectNoLeak(res.text, c.label);
    note("behavior", `Betrag ${c.label}: HTTP ${res.status} ${res.error?.data?.code ?? ""} ${res.error?.message?.slice(0, 120) ?? ""}`);
    if (c.expect === "4xx") {
      expect4xx(res, c.label);
      expect(id).toBeUndefined();
    } else if (c.expect === "saved" || res.status === 200) {
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      const stored = await db.deal.findUniqueOrThrow({ where: { id } });
      expect(stored.amount).toBe(c.stored);
    }
    expectClean();
  });
}

test("1. UI: negativer Betrag im Deal-Dialog → saubere Fehlermeldung (kein Roh-JSON), nichts gespeichert", async () => {
  const title = `${PREFIX}-ui-neg-${rand()}`;
  await page.goto("/deals");
  await page.getByRole("button", { name: "Neuer Deal" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Titel").fill(title);
  // #89: the dialog shows the allowed range.
  await expect(dialog.getByText("0 bis 1.000.000.000.000 €")).toBeVisible();
  await dialog.getByLabel("Betrag (€)").fill("-5");
  const response = page.waitForResponse((r) => r.url().includes("/api/trpc/deal.create"));
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  expect((await response).status()).toBe(400);
  const toast = page.locator("[data-sonner-toast]").first();
  await expect(toast).toBeVisible();
  const msg = (await toast.innerText()).trim();
  note("behavior", `Toast bei -5 €: "${msg}"`);
  expect(msg).not.toMatch(/[[{]|"code"|too_small/);
  expectNoLeak(msg, "toast");
  expect(await db.deal.count({ where: { title } })).toBe(0);
  expectClean();
});

test("1. Pipeline (Kanban + Tabelle) und Dashboard nach den Beträgen: kein 5xx, kein NaN/Infinity/e+", async () => {
  // Make sure the extreme values exist for this check (the cases above may
  // have rejected 1e15 / 1e308 — then nothing extreme is shown).
  const deals = await db.deal.findMany({ where: { id: { in: [...created.DEAL] } }, select: { title: true, amount: true } });
  note("behavior", `QA-Deals in der Pipeline: ${deals.map((d) => d.amount).join(", ")}`);
  await page.goto("/deals");
  for (const d of deals) await expect(page.getByText(d.title, { exact: true }).first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectSaneNumbers(page, "Kanban");
  const kanbanOverflow = await horizontalOverflow(page);
  await page.getByRole("tab", { name: "Tabelle" }).click();
  for (const d of deals) await expect(page.getByRole("cell", { name: d.title, exact: true })).toBeVisible();
  await expectSaneNumbers(page, "Tabelle");
  const tableOverflow = await horizontalOverflow(page);
  const res = await page.goto("/dashboard");
  expect(res?.status()).toBeLessThan(500);
  await expectSaneNumbers(page, "Dashboard");
  note("behavior", `H-Overflow 1440px: Kanban ${kanbanOverflow}px, Tabelle ${tableOverflow}px`);
  const stats = await trpcGet("dashboard.stats");
  expect(stats.status, stats.text.slice(0, 300)).toBe(200);
  expect(Number.isFinite((stats.data as { wonDealsAmount: number }).wonDealsAmount)).toBe(true);
  expectClean();
});

test("1. Dashboard-Summe: 1e308 wird abgelehnt, Altdaten mit 1e308 führen nicht zu 5xx (#89)", async () => {
  // #89: amount hatte keine Obergrenze; zwei gewonnene 1e308-Deals ließen
  // SUM(float8) überlaufen → dashboard.stats und /dashboard 500 für ALLE.
  // Soll: create > 1e12 → 4xx; bereits gespeicherte Ausreißer (Altdaten, hier
  // direkt per DB angelegt) werden in der Summe ignoriert, nie 5xx.
  const ids: string[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      // Rejected by the amount limit, so no workflow / webhook / ERP export runs (#106 would otherwise apply).
      const r = await createDeal({ title: `${PREFIX}-won-max-${i}`, amount: 1e308, stage: "CLOSED_WON", customFields: DM });
      const id = (r.data as { id?: string } | undefined)?.id;
      if (id) ids.push(id);
      note("behavior", `deal.create 1e308 CLOSED_WON: HTTP ${r.status} – ${formatMsg(r)}`);
      expect.soft(r.status, r.text.slice(0, 300)).toBeGreaterThanOrEqual(400);
      expect.soft(r.status, r.text.slice(0, 300)).toBeLessThan(500);
      expect.soft(r.error?.message ?? "", "deutsche Meldung zur Obergrenze").toMatch(/1\.000\.000\.000\.000/);
      expectNoLeak(r.text, "deal.create 1e308");
    }
    // Legacy rows from before the limit: written straight to the DB (QA prefix).
    for (let i = 0; i < 2; i++) {
      const legacy = await db.deal.create({
        data: { title: `${PREFIX}-legacy-max-${i}`, amount: 1e308, stage: "CLOSED_WON" },
        select: { id: true },
      });
      ids.push(legacy.id);
      created.DEAL.add(legacy.id);
    }
    const stats = await trpcGet("dashboard.stats");
    note("behavior", `dashboard.stats: HTTP ${stats.status} ${stats.error?.message?.slice(0, 160) ?? JSON.stringify(stats.data)}`);
    const res = await page.goto("/dashboard");
    const pageText = await page.evaluate(() => document.body.innerText);
    note("behavior", `/dashboard: HTTP ${res?.status()} – "${pageText.replace(/\s+/g, " ").slice(0, 200)}"`);
    expectNoLeak(stats.text, "dashboard.stats");
    expectNoLeak(pageText, "/dashboard");
    expect(stats.status, stats.text.slice(0, 300)).toBe(200);
    const data = stats.data as { wonDealsAmount: number; wonDealsExcludedCount?: number };
    expect(Number.isFinite(data.wonDealsAmount)).toBe(true);
    expect(data.wonDealsAmount).toBeLessThan(1e300);
    expect(data.wonDealsExcludedCount ?? 0).toBeGreaterThanOrEqual(2);
    expect(res?.status()).toBe(200);
    await expect(page.getByText("Gewonnen (Summe)")).toBeVisible();
    await expectSaneNumbers(page, "Dashboard");
  } finally {
    // Remove at once — without the fix the overflow breaks the shared dashboard for everyone.
    for (const id of ids) await deleteNow("DEAL", id);
  }
  expectClean();
});

// ---------------------------------------------------------------------------
// 2. Inputs for companies, deals, tasks
// ---------------------------------------------------------------------------

type Entity = "company" | "deal" | "task";
const ENTITIES: Entity[] = ["company", "deal", "task"];

function createEntity(entity: Entity, value: string) {
  if (entity === "company") return createCompany({ name: value });
  if (entity === "deal") return createDeal({ title: value, amount: 1, stage: "LEAD" });
  return createTask({ title: value });
}

async function storedText(entity: Entity, id: string) {
  if (entity === "company") return (await db.company.findUniqueOrThrow({ where: { id } })).name;
  if (entity === "deal") return (await db.deal.findUniqueOrThrow({ where: { id } })).title;
  return (await db.task.findUniqueOrThrow({ where: { id } })).title;
}

const WS_BUG = "BUG (analog #86): Name/Titel nur aus Whitespace wird gespeichert (z.string().min(1) ohne trim)";

const INPUT_CASES: { label: string; value: () => string; expect: "4xx" | "saved"; bug?: string }[] = [
  { label: "leer", value: () => "", expect: "4xx" },
  { label: "nur Leerzeichen", value: () => "   ", expect: "4xx", bug: WS_BUG },
  { label: "Tab/Newline", value: () => "\t\n ", expect: "4xx", bug: WS_BUG },
  { label: "5.000 Zeichen", value: () => `${PREFIX}-` + "L".repeat(5000 - PREFIX.length - 1), expect: "saved" },
  { label: "SQL DROP TABLE", value: () => `${PREFIX} '; DROP TABLE "Company";--`, expect: "saved" },
  { label: "SQL OR 1=1", value: () => `${PREFIX} ' OR 1=1--`, expect: "saved" },
  { label: "Emoji/Umlaute", value: () => `${PREFIX} Größe Ärger Øre 😀🚀 日本 ß`, expect: "saved" },
];

/** Values that got stored, per entity — rendered in the UI check below. */
const storedValues: Record<Entity, string[]> = { company: [], deal: [], task: [] };

for (const entity of ENTITIES) {
  for (const c of INPUT_CASES) {
    test(`2. ${entity}.create ${c.label} → ${c.expect === "4xx" ? "4xx" : "exakt gespeichert"}, nie 5xx`, async () => {
      // BUG: see WS_BUG, Erwartung: BAD_REQUEST für whitespace-only.
      if (c.bug) test.fail(true, c.bug);
      const value = c.value();
      const res = await createEntity(entity, value);
      expect(res.status, res.text.slice(0, 300)).toBeLessThan(500);
      expectNoLeak(res.text, c.label);
      const id = (res.data as { id?: string } | undefined)?.id;
      expectClean();
      if (res.status === 200) note("behavior", `${entity} ${JSON.stringify(value.slice(0, 40))}: HTTP 200 gespeichert`);
      if (c.expect === "4xx") {
        expect4xx(res, c.label);
        expect(res.error?.data?.code).toBe("BAD_REQUEST");
        return;
      }
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      expect(await storedText(entity, id!)).toBe(value);
      storedValues[entity].push(value);
    });
  }
}

test("2. SQL-Strings: Tabellen intakt, Suche mit SQL-Strings → 200 (company.list)", async () => {
  expect(await db.company.count()).toBeGreaterThan(0);
  for (const term of [`'; DROP TABLE "Company";--`, "' OR 1=1--"]) {
    const res = await trpcGet("company.list", { search: term });
    expect(res.status, res.text.slice(0, 200)).toBe(200);
    const rows = res.data as { name: string }[];
    expect(rows.every((r) => r.name.toLowerCase().includes(term.toLowerCase()))).toBe(true);
  }
  expectClean();
});

test("2. UI: gespeicherte Firmen-/Deal-/Task-Werte werden exakt als Text gerendert, kein 5xx/Konsolenfehler", async () => {
  await page.goto("/contacts");
  await page.getByRole("tab", { name: "Firmen" }).click();
  for (const v of storedValues.company) await expect(page.getByRole("cell", { name: v, exact: true })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const companyOverflow = await horizontalOverflow(page);

  await page.goto("/deals");
  for (const v of storedValues.deal) await expect(page.getByText(v, { exact: true }).first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  const dealOverflow = await horizontalOverflow(page);

  await page.goto(`/contacts/${anchorPersonId}`);
  for (const v of storedValues.task) await expect(page.getByText(v, { exact: true }).first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  const taskOverflow = await horizontalOverflow(page);
  note("behavior", `H-Overflow 1440px mit 5.000-Zeichen-Werten: Firmen ${companyOverflow}px, Deals ${dealOverflow}px, Person/Tasks ${taskOverflow}px`);
  expectClean();
});

test("2. UI-XSS Firma: <script>alert(1)</script> im Namen → als Text, kein Dialog, kein <script>", async () => {
  const name = `${PREFIX}-${rand()} <script>alert(1)</script><img src=x onerror=alert(1)>`;
  await page.goto("/contacts");
  await page.getByRole("tab", { name: "Firmen" }).click();
  await page.getByRole("button", { name: "Neue Firma" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.getByText("Firma erstellt.")).toBeVisible();
  const stored = await db.company.findFirstOrThrow({ where: { name } });
  created.COMPANY.add(stored.id);
  await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole("tab", { name: "Firmen" }).click();
  await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
  expect(await injectedScripts(page)).toBe(0);
  expect(await page.locator("img[src='x']").count()).toBe(0);
  expectClean();
});

test("2. UI-XSS Deal: <script>alert(1)</script> im Titel → als Text (Kanban + Tabelle), kein Dialog", async () => {
  const title = `${PREFIX}-${rand()} <script>alert(1)</script><img src=x onerror=alert(1)>`;
  await page.goto("/deals");
  await page.getByRole("button", { name: "Neuer Deal" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Titel").fill(title);
  await dialog.getByLabel("Betrag (€)").fill("12.5");
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.getByText("Deal erstellt.")).toBeVisible();
  const stored = await db.deal.findFirstOrThrow({ where: { title } });
  created.DEAL.add(stored.id);
  expect(stored.amount).toBe(12.5);
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Tabelle" }).click();
  await expect(page.getByRole("cell", { name: title, exact: true })).toBeVisible();
  expect(await injectedScripts(page)).toBe(0);
  expect(await page.locator("img[src='x']").count()).toBe(0);
  expectClean();
});

test("2. UI-XSS Task: <script>alert(1)</script> als Aufgabe an QA-Person → als Text, kein Dialog", async () => {
  const title = `${PREFIX}-${rand()} <script>alert(1)</script>`;
  await page.goto(`/contacts/${anchorPersonId}`);
  const input = page.getByPlaceholder("Neue Aufgabe…");
  await input.fill(title);
  const response = page.waitForResponse((r) => r.url().includes("/api/trpc/task.create"));
  await input.press("Enter");
  expect((await response).status()).toBe(200);
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  const stored = await db.task.findFirstOrThrow({ where: { title, personId: anchorPersonId } });
  created.task.add(stored.id);
  await page.reload();
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  expect(await injectedScripts(page)).toBe(0);
  expectClean();
});

const DATE_BUG =
  "BUG: Fälligkeit außerhalb des Prisma/PostgreSQL-Bereichs → HTTP 500 mit Prisma-Interna (`Invalid prisma.task.create()`)";

const DATE_CASES: { label: string; dueDate: unknown; meta: boolean; expect: "4xx" | "either"; bug?: string }[] = [
  { label: '"not-a-date" (superjson Date)', dueDate: "not-a-date", meta: true, expect: "4xx" },
  // V8 rolls 2026-02-30 over to 2026-03-02 before zod sees it — documented only.
  { label: '"2026-02-30" (superjson Date)', dueDate: "2026-02-30T00:00:00.000Z", meta: true, expect: "either" },
  { label: '"" (superjson Date)', dueDate: "", meta: true, expect: "4xx" },
  { label: "ISO-String ohne Date-Meta", dueDate: "2026-12-24T10:00:00.000Z", meta: false, expect: "4xx" },
  { label: "Zahl (Timestamp)", dueDate: 1_798_000_000_000, meta: false, expect: "4xx" },
  { label: "Objekt", dueDate: { year: 2026 }, meta: false, expect: "4xx" },
  { label: "Jahr 275760 (JS-Max)", dueDate: "+275760-09-13T00:00:00.000Z", meta: true, expect: "either", bug: DATE_BUG },
  { label: "Jahr -271821 (JS-Min)", dueDate: "-271821-04-20T00:00:00.000Z", meta: true, expect: "either", bug: DATE_BUG },
  { label: "Jahr 10000", dueDate: "+010000-01-01T00:00:00.000Z", meta: true, expect: "either", bug: DATE_BUG },
  { label: "Jahr 0000", dueDate: "0000-01-01T00:00:00.000Z", meta: true, expect: "either" },
];

for (const c of DATE_CASES) {
  test(`2. task.create Fälligkeit ${c.label} → ${c.expect === "4xx" ? "4xx" : "gespeichert/4xx"}, nie 5xx`, async () => {
    // BUG: see DATE_BUG, Erwartung: 4xx BAD_REQUEST (Datumsbereich in zod begrenzen), keine Interna.
    if (c.bug) test.fail(true, c.bug);
    const res = await createTask(
      { title: `${PREFIX}-due-${rand()}`, dueDate: c.dueDate },
      c.meta ? { values: { dueDate: ["Date"] } } : undefined
    );
    note("behavior", `dueDate ${c.label}: HTTP ${res.status} ${res.error?.data?.code ?? ""} ${res.error?.message?.slice(0, 160) ?? ""}`);
    expect(res.status, res.text.slice(0, 300)).toBeLessThan(500);
    expectNoLeak(res.text, c.label);
    if (c.expect === "4xx") expect4xx(res, c.label);
    if (res.status === 200) {
      const stored = await db.task.findUniqueOrThrow({ where: { id: (res.data as { id: string }).id } });
      note("behavior", `gespeichert als ${stored.dueDate?.toISOString()}`);
      expect(stored.dueDate?.toISOString()).toBe(new Date(c.dueDate as string).toISOString());
    }
    expectClean();
  });
}

test("2. Person-Detail mit extremen Fälligkeiten lädt ohne 5xx/Konsolenfehler", async () => {
  const res = await page.goto(`/contacts/${anchorPersonId}`);
  expect(res?.status()).toBeLessThan(500);
  await expect(page.getByText("Offene Aufgaben")).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect((await trpcGet("task.listForEntity", { entityType: "PERSON", entityId: anchorPersonId })).status).toBe(200);
  expectClean();
});

// ---------------------------------------------------------------------------
// 3. Duplicates
// ---------------------------------------------------------------------------

test("3. Zwei Personen mit identischer E-Mail → 409 CONFLICT mit Klartext, kein P2002", async () => {
  const mail = qaEmail();
  const first = await createPerson({ firstName: `${PREFIX}-dup1`, lastName: "Dup", email: mail });
  expect(first.status, first.text).toBe(200);
  const second = await createPerson({ firstName: `${PREFIX}-dup2`, lastName: "Dup", email: mail });
  expect4xx(second, "Duplikat-E-Mail");
  expect(second.status).toBe(409);
  expect(second.error?.data?.code).toBe("CONFLICT");
  expect(second.error?.message).toBe("E-Mail existiert bereits.");
  expect(await db.person.count({ where: { email: mail } })).toBe(1);
  expectClean();
});

test("3. Personen-E-Mail nur in Groß-/Kleinschreibung verschieden → Verhalten dokumentieren", async () => {
  const local = `qa+${rand()}`;
  const lower = `${local}@example.com`;
  const upper = `${local.toUpperCase()}@EXAMPLE.COM`;
  createdEmails.add(upper);
  const a = await createPerson({ firstName: `${PREFIX}-case1`, lastName: "Dup", email: lower });
  const b = await createPerson({ firstName: `${PREFIX}-case2`, lastName: "Dup", email: upper });
  expect(a.status).toBe(200);
  expect(b.status, b.text).toBeLessThan(500);
  expectNoLeak(b.text, "case-E-Mail");
  const count = await db.person.count({ where: { email: { equals: lower, mode: "insensitive" } } });
  note("behavior", `E-Mail ${"<lower>"} vs. ${"<UPPER>"}: zweiter Create HTTP ${b.status}; Personen mit der Adresse: ${count}`);
  expectClean();
});

test("3. UI: Person mit bereits vergebener E-Mail anlegen → verständliche Meldung, keine Rohfehler", async () => {
  const mail = qaEmail();
  expect((await createPerson({ firstName: `${PREFIX}-uidup`, lastName: "Dup", email: mail })).status).toBe(200);
  await page.goto("/contacts");
  await page.getByRole("button", { name: "Neuer Kontakt" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Vorname").fill(`${PREFIX}-uidup2`);
  await dialog.getByLabel("Nachname").fill("Dup");
  await dialog.getByLabel("E-Mail").fill(mail);
  const response = page.waitForResponse((r) => r.url().includes("/api/trpc/person.create"));
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  expect((await response).status()).toBe(409);
  await expect(page.getByText("E-Mail existiert bereits.")).toBeVisible();
  expectNoLeak(await page.evaluate(() => document.body.innerText), "UI Duplikat");
  expect(await db.person.count({ where: { email: mail } })).toBe(1);
  expectClean();
});

test("3. Zwei Firmen mit identischem Namen → Verhalten dokumentieren (kein 5xx)", async () => {
  const name = `${PREFIX}-samename`;
  const a = await createCompany({ name });
  const b = await createCompany({ name });
  expect(a.status).toBe(200);
  expect(b.status, b.text).toBeLessThan(500);
  expectNoLeak(b.text, "Firmenname doppelt");
  note("behavior", `Firmenname doppelt: zweiter Create HTTP ${b.status}; Firmen mit dem Namen: ${await db.company.count({ where: { name } })}`);
  expectClean();
});

test("3. Zwei Firmen mit identischer Domain → 409 CONFLICT mit Klartext, kein P2002", async () => {
  const domain = `qa-d-${TS}-${rand()}.example.com`;
  const a = await createCompany({ name: `${PREFIX}-dom1`, domain });
  expect(a.status, a.text).toBe(200);
  const b = await createCompany({ name: `${PREFIX}-dom2`, domain });
  expect4xx(b, "Domain doppelt");
  expect(b.status).toBe(409);
  expect(b.error?.message).toBe("Domain existiert bereits.");
  // Variation: upper case / trailing whitespace — documented only.
  const c = await createCompany({ name: `${PREFIX}-dom3`, domain: domain.toUpperCase() });
  const d = await createCompany({ name: `${PREFIX}-dom4`, domain: ` ${domain} ` });
  expect(c.status, c.text).toBeLessThan(500);
  expect(d.status, d.text).toBeLessThan(500);
  note("behavior", `Domain GROSS: HTTP ${c.status}; Domain mit Leerzeichen: HTTP ${d.status}`);
  expectClean();
});

test("3. Firma per update auf bereits vergebene Domain → 409, kein 5xx", async () => {
  const domain = `qa-d-${TS}-${rand()}.example.com`;
  expect((await createCompany({ name: `${PREFIX}-upd1`, domain })).status).toBe(200);
  const other = await createCompany({ name: `${PREFIX}-upd2` });
  const res = await trpcPost("company.update", { id: (other.data as { id: string }).id, domain });
  expect4xx(res, "update Domain doppelt");
  expect(res.status).toBe(409);
  expectClean();
});

// ---------------------------------------------------------------------------
// 4. Concurrent edits / double submits
// ---------------------------------------------------------------------------

test("4. Zwei Kontexte ändern dieselbe Deal-Stage gleichzeitig (tRPC) → kein 5xx, Endzustand konsistent", async ({ browser }, testInfo) => {
  const { ctx: ctxB } = await newLoggedInContext(browser, testInfo.project.use.baseURL);
  try {
    const deal = await createDeal({ title: `${PREFIX}-race-stage`, amount: 10, stage: "LEAD" });
    const id = (deal.data as { id: string }).id;
    // Only non-won stages: CLOSED_WON would fire the win workflow (webhook).
    const stages = ["QUALIFIED", "PROPOSAL", "NEGOTIATION"];
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        trpcPost("deal.update", { id, stage: stages[i % 3] }, undefined, i % 2 ? ctxB.request : api)
      )
    );
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
    const stored = await db.deal.findUniqueOrThrow({ where: { id } });
    expect(stages).toContain(stored.stage);
    expect(stored.closedAt).toBeNull();
    const kanban = await trpcGet("deal.kanbanBoard");
    const columns = (kanban.data as { stage: string; deals: { id: string }[] }[]).filter((c) => c.deals.some((d) => d.id === id));
    expect(columns.map((c) => c.stage)).toEqual([stored.stage]);
  } finally {
    await ctxB.close();
  }
  expectClean();
});

test("4. Zwei Kontexte bearbeiten dieselbe Firma gleichzeitig (verschiedene Felder) → beide Änderungen erhalten", async ({ browser }, testInfo) => {
  const { ctx: ctxB } = await newLoggedInContext(browser, testInfo.project.use.baseURL);
  try {
    const company = await createCompany({ name: `${PREFIX}-race-company` });
    const id = (company.data as { id: string }).id;
    const [a, b] = await Promise.all([
      trpcPost("company.update", { id, industry: `${PREFIX}-industry` }),
      trpcPost("company.update", { id, website: `https://qa-d-${TS}.example.com` }, undefined, ctxB.request),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const stored = await db.company.findUniqueOrThrow({ where: { id } });
    expect(stored.industry).toBe(`${PREFIX}-industry`);
    expect(stored.website).toBe(`https://qa-d-${TS}.example.com`);
    // Same field from both sides, 10x: last write wins, never a mixed value.
    const names = Array.from({ length: 10 }, (_, i) => `${PREFIX}-race-company-${i}`);
    const results = await Promise.all(
      names.map((name, i) => trpcPost("company.update", { id, name }, undefined, i % 2 ? ctxB.request : api))
    );
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(names).toContain((await db.company.findUniqueOrThrow({ where: { id } })).name);
  } finally {
    await ctxB.close();
  }
  expectClean();
});

test("4. Lost Update: veraltete Kanban-Ansicht überschreibt fremde Stage-Änderung ohne Hinweis", async ({ browser }, testInfo) => {
  // BUG (P2-Kandidat): keine Konflikterkennung (Version/updatedAt) bei deal.update; Kontext A
  // überschreibt mit veralteter Ansicht die Stage-Änderung von B stillschweigend.
  // Erwartung: A sieht die Änderung vorher (Live-Refresh) ODER bekommt einen Konflikt-Hinweis.
  test.fail(true, "BUG: Lost Update bei paralleler Stage-Änderung ohne Hinweis (P2-Kandidat)");
  const title = `${PREFIX}-lost-update`;
  const deal = await createDeal({ title, amount: 10, stage: "LEAD" });
  const id = (deal.data as { id: string }).id;
  const { ctx: ctxB, p: pageB } = await newLoggedInContext(browser, testInfo.project.use.baseURL);
  try {
    const card = (p: Page) => p.locator("[data-slot='card']").filter({ hasText: title });
    await page.goto("/deals");
    await pageB.goto("/deals");
    await expect(card(page).getByRole("combobox")).toHaveText(/Lead/);
    await expect(card(pageB).getByRole("combobox")).toHaveText(/Lead/);

    await card(pageB).getByRole("combobox").click();
    await pageB.getByRole("option", { name: "Qualifiziert" }).click();
    await expect(pageB.getByText("Stage aktualisiert.")).toBeVisible();
    expect((await db.deal.findUniqueOrThrow({ where: { id } })).stage).toBe("QUALIFIED");

    const aSawUpdate = /Qualifiziert/.test((await card(page).getByRole("combobox").textContent()) ?? "");
    await card(page).getByRole("combobox").click();
    const response = page.waitForResponse((r) => r.url().includes("/api/trpc/deal.update"));
    await page.getByRole("option", { name: "Angebot" }).click();
    const status = (await response).status();
    expect(status).toBeLessThan(500);
    const finalStage = (await db.deal.findUniqueOrThrow({ where: { id } })).stage;
    note("behavior", `A sah B's Änderung vorher: ${aSawUpdate}; A's Update HTTP ${status}; Endzustand ${finalStage}`);
    expectClean();
    expect(aSawUpdate || finalStage === "QUALIFIED", "B's Änderung ging ohne Hinweis verloren").toBe(true);
  } finally {
    await ctxB.close();
  }
});

test("4. Doppel-Submits: identisches create 5x parallel (Firma, Deal, Task, Person) → kein 5xx", async () => {
  const company = await Promise.all(Array.from({ length: 5 }, () => createCompany({ name: `${PREFIX}-dbl-company` })));
  const deal = await Promise.all(
    Array.from({ length: 5 }, () => createDeal({ title: `${PREFIX}-dbl-deal`, amount: 5, stage: "LEAD" }))
  );
  const task = await Promise.all(Array.from({ length: 5 }, () => createTask({ title: `${PREFIX}-dbl-task` })));
  const mail = qaEmail();
  const person = await Promise.all(
    Array.from({ length: 5 }, () => createPerson({ firstName: `${PREFIX}-dbl-person`, lastName: "Dup", email: mail }))
  );
  const statuses = (rs: TrpcResult[]) => rs.map((r) => r.status).sort().join(",");
  note(
    "behavior",
    `5x parallel: Firma [${statuses(company)}] Deal [${statuses(deal)}] Task [${statuses(task)}] Person gleiche E-Mail [${statuses(person)}]`
  );
  for (const r of [...company, ...deal, ...task, ...person]) {
    expect(r.status, r.text.slice(0, 200)).toBeLessThan(500);
    expectNoLeak(r.text, "Doppel-Submit");
  }
  expect(person.filter((r) => r.status === 200)).toHaveLength(1);
  expect(person.filter((r) => r.status === 409)).toHaveLength(4);
  expect(await db.person.count({ where: { email: mail } })).toBe(1);
  expectClean();
});

test("4. UI: Doppelklick auf 'Erstellen' (Neue Firma) legt genau eine Firma an", async () => {
  // BUG (P2-Kandidat): der Button wird erst nach dem Re-Render über `create.isPending` gesperrt –
  // der zweite Klick eines Doppelklicks sendet ein zweites company.create (2 Firmen).
  // Erwartung: genau eine Firma (Button sofort sperren / Submit-Guard bzw. Idempotenz).
  test.fail(true, "BUG: Doppelklick auf 'Erstellen' legt die Firma doppelt an (P2-Kandidat)");
  const name = `${PREFIX}-dblclick-${rand()}`;
  await page.goto("/contacts");
  await page.getByRole("tab", { name: "Firmen" }).click();
  await page.getByRole("button", { name: "Neue Firma" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: "Erstellen" }).dblclick();
  await expect(page.getByText("Firma erstellt.").first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  const rows = await db.company.findMany({ where: { name }, select: { id: true } });
  rows.forEach((r) => created.COMPANY.add(r.id));
  note("behavior", `Doppelklick: ${rows.length} Firma(en) angelegt`);
  expect(rows).toHaveLength(1);
  expectClean();
});

// ---------------------------------------------------------------------------
// 6. tRPC robustness
// ---------------------------------------------------------------------------

const ROBUST_CASES: { label: string; path: string; body: string; contentType?: string }[] = [
  { label: "kaputtes JSON", path: "company.create", body: '{"json":{"name":"QA-D-broken"' },
  { label: "kein JSON (Text)", path: "deal.create", body: "das ist kein json", contentType: "text/plain" },
  { label: "leerer Body", path: "task.create", body: "" },
  { label: "JSON-Array statt Objekt", path: "company.create", body: "[1,2,3]" },
  { label: "fehlende Felder (deal.create {})", path: "deal.create", body: '{"json":{}}' },
  { label: "ohne superjson-Hülle", path: "company.create", body: '{"name":"QA-D-nowrap"}' },
  { label: "falscher Typ title:123 (task.create)", path: "task.create", body: '{"json":{"title":123}}' },
  { label: "falscher Typ id:5 (company.update)", path: "company.update", body: '{"json":{"id":5,"name":"x"}}' },
  { label: "ungültige Stage (deal.update)", path: "deal.update", body: '{"json":{"id":"qa-d-nonexistent","stage":"WON_BIG"}}' },
  { label: "unbekannte ID (deal.update)", path: "deal.update", body: '{"json":{"id":"qa-d-nonexistent","title":"x"}}' },
  { label: "unbekannte ID (company.update)", path: "company.update", body: '{"json":{"id":"qa-d-nonexistent","name":"x"}}' },
  { label: "unbekannte ID (task.toggleDone)", path: "task.toggleDone", body: '{"json":{"id":"qa-d-nonexistent","done":true}}' },
  { label: "unbekannte Firma als FK (deal.create)", path: "deal.create", body: '{"json":{"title":"QA-D-fk","amount":1,"companyId":"qa-d-nonexistent"}}' },
  { label: "unbekannte Person als FK (task.create)", path: "task.create", body: '{"json":{"title":"QA-D-fk","personId":"qa-d-nonexistent"}}' },
  { label: "superjson-Meta bigint mit Müll", path: "deal.create", body: '{"json":{"title":"QA-D-meta","amount":"abc"},"meta":{"values":{"amount":["bigint"]}}}' },
  { label: "superjson-Meta unbekannter Typ", path: "company.create", body: '{"json":{"name":"QA-D-meta"},"meta":{"values":{"name":["no-such-type"]}}}' },
  { label: "unbekannte Prozedur", path: "company.nope", body: '{"json":{}}' },
  { label: "unbekannter Router", path: "chatbot.ask", body: '{"json":{"q":"hi"}}' },
  { label: "Query per POST (company.list)", path: "company.list", body: '{"json":{}}' },
];

for (const c of ROBUST_CASES) {
  test(`6. tRPC ${c.label} → 4xx, nie 5xx, keine Interna`, async () => {
    const res = await trpcRaw(c.path, c.body, api, c.contentType);
    rememberId(c.path.startsWith("deal") ? "DEAL" : c.path.startsWith("task") ? "task" : "COMPANY", res);
    note("behavior", `${c.path} ${c.label}: HTTP ${res.status} ${res.error?.data?.code ?? ""} ${res.error?.message?.slice(0, 120) ?? ""}`);
    expect4xx(res, c.label);
    expectClean();
  });
}

test("6. tRPC Mutation per GET (company.create) → 405, nie 5xx", async () => {
  const res = await trpcGet("company.create", { name: `${PREFIX}-get` });
  rememberId("COMPANY", res);
  expect4xx(res, "GET auf Mutation");
  expectClean();
});

test("6. tRPC Batch mit unbekannter Prozedur → kein 5xx, keine Interna", async () => {
  const input = encodeURIComponent(JSON.stringify({ 0: { json: {} }, 1: { json: {} } }));
  const res = await api.get(`/api/trpc/company.list,nope.nope?batch=1&input=${input}`);
  const text = await res.text();
  note("behavior", `Batch company.list,nope.nope: HTTP ${res.status()}`);
  expect(res.status()).toBeLessThan(500);
  expectNoLeak(text, "Batch");
  expectClean();
});

const BIG = "X".repeat(2 * 1024 * 1024);

test("6. tRPC sehr großer Body (~2 MB), ungültige Eingabe (deal.create ohne amount) → 4xx, nie 5xx", async () => {
  const res = await trpcRaw("deal.create", JSON.stringify({ json: { title: `${PREFIX}-big-${BIG}` } }));
  rememberId("DEAL", res);
  note("behavior", `2 MB ungültiger deal.create: HTTP ${res.status} ${res.error?.data?.code ?? ""}`);
  expect4xx(res, "2 MB ungültig");
  expectClean();
});

test("6. tRPC sehr großer Body (~2 MB), gültige Form (company.create, Name 2 MB) → 4xx oder gespeichert, nie 5xx", async () => {
  // BUG: kein Längenlimit für company.name; der Index auf Company.name kann den Wert nicht
  // aufnehmen (PostgreSQL 54000 "index row requires … bytes") → HTTP 500 mit Prisma-Interna.
  // Erwartung: 4xx BAD_REQUEST (z.string().max(…)) bzw. 413, keine Interna im Body.
  test.fail(true, "BUG: company.create mit sehr langem Namen → 500 + Prisma/PostgreSQL-Interna");
  const res = await createCompany({ name: `${PREFIX}-big-${BIG}` });
  note("behavior", `2 MB company.create: HTTP ${res.status} ${res.error?.data?.code ?? ""} ${res.error?.message?.slice(0, 200) ?? ""}`);
  const id = (res.data as { id?: string } | undefined)?.id;
  // Remove right away: a 2 MB name in the shared company list.
  if (id) await deleteNow("COMPANY", id);
  expect(res.status, res.text.slice(0, 300)).toBeLessThan(500);
  expectNoLeak(res.text.slice(0, 5000), "2 MB gültig");
  expectClean();
});

// ---------------------------------------------------------------------------
// 7. Login robustness (only non-existent qa+… addresses)
// ---------------------------------------------------------------------------

async function anonymousRequest(baseURL: string | undefined) {
  return playwrightRequest.newContext({ baseURL });
}

test("7. UI: unbekannte qa+-Adresse mit falschem Passwort → saubere Meldung, kein 5xx", async ({ browser }, testInfo) => {
  const ctx = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  const p = await ctx.newPage();
  track(p);
  await p.goto("/login");
  await p.locator("#email").fill(qaEmail());
  await p.locator("#password").fill(`wrong-${rand()}`);
  const response = p.waitForResponse((r) => r.url().includes("/api/trpc/auth.login"));
  await p.getByRole("button", { name: "Anmelden" }).click();
  expect((await response).status()).toBe(401);
  await expect(p.getByText("E-Mail oder Passwort ist falsch.")).toBeVisible();
  expect(new URL(p.url()).pathname).toBe("/login");
  expectNoLeak(await p.evaluate(() => document.body.innerText), "Login-Fehler");
  await ctx.close();
  expectClean();
});

test("7. UI: leere Felder → kein Request, bleibt auf /login", async ({ browser }, testInfo) => {
  const ctx = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  const p = await ctx.newPage();
  track(p);
  let loginRequests = 0;
  p.on("request", (r) => {
    if (r.url().includes("/api/trpc/auth.login")) loginRequests++;
  });
  await p.goto("/login");
  await p.getByRole("button", { name: "Anmelden" }).click();
  await p.locator("#email").fill(qaEmail());
  await p.getByRole("button", { name: "Anmelden" }).click();
  await p.waitForTimeout(500);
  expect(loginRequests).toBe(0);
  expect(new URL(p.url()).pathname).toBe("/login");
  expect(await p.locator("#email:invalid, #password:invalid").count()).toBeGreaterThan(0);
  await ctx.close();
  expectClean();
});

test("7. UI: 5.000-Zeichen-Passwort für unbekannte qa+-Adresse → saubere Meldung, kein 5xx", async ({ browser }, testInfo) => {
  const ctx = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  const p = await ctx.newPage();
  track(p);
  await p.goto("/login");
  await p.locator("#email").fill(qaEmail());
  await p.locator("#password").fill("P".repeat(5000));
  const response = p.waitForResponse((r) => r.url().includes("/api/trpc/auth.login"));
  await p.getByRole("button", { name: "Anmelden" }).click();
  expect((await response).status()).toBe(401);
  await expect(p.getByText("E-Mail oder Passwort ist falsch.")).toBeVisible();
  await ctx.close();
  expectClean();
});

const LOGIN_API_CASES: { label: string; input: unknown }[] = [
  { label: "leere Felder", input: { email: "", password: "" } },
  { label: "leeres Passwort", input: { email: "qa+empty@example.com", password: "" } },
  { label: "ungültige E-Mail", input: { email: "kein-at", password: "x" } },
  { label: "fehlende Felder", input: {} },
  { label: "falsche Typen", input: { email: 1, password: true } },
  { label: "5.000-Zeichen-Passwort", input: { email: "qa+long@example.com", password: "P".repeat(5000) } },
  { label: "5.000-Zeichen-E-Mail", input: { email: `qa+${"a".repeat(4980)}@example.com`, password: "x" } },
  { label: "SQL in E-Mail", input: { email: "qa+' OR 1=1--@example.com", password: "' OR 1=1--" } },
];

for (const c of LOGIN_API_CASES) {
  test(`7. auth.login ${c.label} → 4xx mit sauberer Meldung, nie 5xx`, async () => {
    const anon = await anonymousRequest(test.info().project.use.baseURL);
    const res = await trpcPost("auth.login", c.input, undefined, anon);
    await anon.dispose();
    note("behavior", `auth.login ${c.label}: HTTP ${res.status} ${res.error?.data?.code ?? ""}`);
    expect4xx(res, c.label);
    expect(res.text).not.toContain("passwordHash");
    expectClean();
  });
}

test("7. Brute-Force: 20 Fehlversuche gegen unbekannte qa+-Adresse → Rate-Limit (429) erwartet", async () => {
  // BUG (P2-Kandidat): auth.login hat kein Rate-Limit / keine Sperre; 20 Fehlversuche in Folge
  // werden alle mit 401 beantwortet. Erwartung: spätestens nach N Versuchen 429 TOO_MANY_REQUESTS.
  test.fail(true, "BUG: kein Rate-Limit beim Login (P2-Kandidat)");
  const target = qaEmail();
  const anon = await anonymousRequest(test.info().project.use.baseURL);
  const statuses: number[] = [];
  try {
    for (let i = 0; i < 20; i++) {
      const res = await trpcPost("auth.login", { email: target, password: `wrong-${i}-${rand()}` }, undefined, anon);
      statuses.push(res.status);
      expectNoLeak(res.text, `Versuch ${i + 1}`);
    }
  } finally {
    await anon.dispose();
  }
  note("behavior", `20 Fehlversuche: ${statuses.join(",")}`);
  expect(statuses.every((s) => s < 500)).toBe(true);
  expectClean();
  expect(statuses).toContain(429);
});
