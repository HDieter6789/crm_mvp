import { PrismaClient } from "@prisma/client";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import {
  SipgateApiError,
  SipgateConfigError,
  type SipgateHistoryEntry,
} from "../../../src/server/integrations/sipgate/client";
import { syncSipgateHistory } from "../../../src/server/integrations/sipgate/sync";
import { sipgateRouter } from "../../../src/server/api/routers/sipgate";

// Live test area B: sipgate history sync.
//
// 1) UI/E2E against the running server (BASE_URL). The server-side sync hits
//    the REAL sipgate account, whose history is empty — so it only proves the
//    round trip works (toast, no 5xx), it never creates rows.
// 2) Logic tests in the test process: syncSipgateHistory() with a real
//    PrismaClient on the LIVE database and a stubbed globalThis.fetch for
//    https://api.sipgate.com/v2/history (fixture, honours limit/offset; every
//    other URL goes to the original fetch).
//
// Data: persons "QA-B-<ts>" (qa+<rand>@example.com) with fictitious numbers
// +49 30 99999 <n><rrr> / +49 171 99999 <n><rrr>; beforeAll verifies no
// foreign person has one of them. Every fixture id starts with
// "qa-b-<ts>-". afterAll deletes strictly by ID: SipgateCallLog → Call →
// Person. The real sipgate API is only ever read via GET /v2/history.
//
// Format comparison with the official API (swagger
// https://api.sipgate.com/v2/swagger.json, HistoryEntryResponse, and
// sipgate-io/sipgateio-node lib/history/history.types.ts):
//  - `type` is an UPPER-CASE enum CALL | VOICEMAIL | SMS | FAX. Until #60
//    sync.ts compared `entry.type !== "call"`, so every real call was
//    counted as skippedNonCall; it now compares case-insensitively (see
//    "i)" tests below).
//  - `direction` is INCOMING | OUTGOING | MISSED_INCOMING | MISSED_OUTGOING,
//    not "incoming" | "outgoing". Since #60 a MISSED_* direction marks the
//    call as missed and decides incoming vs outgoing.
//  - `status` is NOPICKUP | BUSY | PICKUP | FORWARD (swagger); the node lib
//    additionally has `callStatus` (SUCCESS, FAILURE, REJECTED, REJECTED_DND,
//    VOICEMAIL_NO_MESSAGE, BUSY_ON_BUSY, BUSY, MISSED). "MISSED"/"NOANSWER"
//    as `status` values are not documented but still honoured as legacy;
//    NOPICKUP/BUSY count as missed since #60.
//  - `duration` is not part of the swagger schema, only of the node lib
//    (CALL + VOICEMAIL, unit undocumented). `incoming`, `source`, `target`,
//    `id`, `created` (ISO date-time) match.
//  - Not modelled by the client: sourceAlias, targetAlias, lastModified,
//    connectionIds, read, archived, note, endpoints, starred, labels,
//    callId, recordings (CALL), recordingUrl/transcription (VOICEMAIL).
//    `responder` exists in neither source.
//  - Envelope { items, totalCount } and limit/offset paging match; the API
//    default limit is 10, max 1000 (client always sends limit=50).

const TS = Date.now();
const PREFIX = `QA-B-${TS}`;
const SG_PREFIX = `qa-b-${TS}-`;
const rand = () => Math.random().toString(36).slice(2, 10);
const HISTORY_URL = "https://api.sipgate.com/v2/history";

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

function withConnectionLimit(url: string | undefined) {
  if (!url) return url;
  return url + (url.includes("?") ? "&" : "?") + "connection_limit=3";
}

const db = new PrismaClient({ datasources: { db: { url: withConnectionLimit(process.env.DATABASE_URL) } } });

const created = {
  personIds: new Set<string>(),
  callIds: new Set<string>(),
};

// Browser-side problems collected over the UI tests.
const consoleErrors: string[] = [];
const serverErrors: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;
let qaUserId = "";

// Three random digits shared by all numbers of this run (re-rolled in
// beforeAll on collision with a foreign person).
let rrr = "";
const numbers = {
  // national digits after the country code, used for the collision check
  national: (n: number, area = "30") => `${area}99999${n}${rrr}`,
  e164: (n: number, area = "30") => `+49${area}99999${n}${rrr}`,
};

type QaPerson = { key: string; id: string; phone: string; source: string; expectMatch: boolean };
const persons: Record<"plus" | "zero" | "doubleZero" | "mobile", QaPerson> = {
  plus: { key: "plus", id: "", phone: "", source: "", expectMatch: true },
  zero: { key: "zero", id: "", phone: "", source: "", expectMatch: true },
  doubleZero: { key: "doubleZero", id: "", phone: "", source: "", expectMatch: true },
  mobile: { key: "mobile", id: "", phone: "", source: "", expectMatch: true },
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function track(p: Page) {
  p.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(text)) return;
    consoleErrors.push(`${p.url()}: ${text}`);
  });
  p.on("pageerror", (err) => consoleErrors.push(`${p.url()}: pageerror ${err.message}`));
  p.on("response", (res) => {
    if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });
}

type TrpcResult = { status: number; data: unknown; error: { message?: string; data?: { code?: string } } | null };

async function trpcGet(req: APIRequestContext, path: string, input?: unknown): Promise<TrpcResult> {
  const url =
    input === undefined
      ? `/api/trpc/${path}`
      : `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const res = await req.get(url, { maxRedirects: 0 });
  const body = await res.json().catch(() => null);
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

async function trpcPost(req: APIRequestContext, path: string, input?: unknown): Promise<TrpcResult> {
  const res = await req.post(`/api/trpc/${path}`, {
    data: input === undefined ? {} : { json: input },
    maxRedirects: 0,
  });
  const body = await res.json().catch(() => null);
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

function note(type: string, description: string) {
  test.info().annotations.push({ type, description });
}

let seq = 0;
/** Fixture entry in the shape the client currently expects; `over` may add official fields. */
function entry(over: Partial<SipgateHistoryEntry> & Record<string, unknown> = {}): SipgateHistoryEntry {
  seq += 1;
  return {
    id: `${SG_PREFIX}${seq}`,
    type: "call",
    direction: "incoming",
    incoming: true,
    status: "ANSWERED",
    source: persons.plus.source,
    target: "+4930999990000",
    // Distinct, second-precise timestamps so mirrored Calls can be found by createdAt.
    created: new Date(TS - seq * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    duration: 42,
    ...over,
  } as SipgateHistoryEntry;
}

type StubResponder = (limit: number, offset: number) => Response;
let stubCalls: string[] = [];

/** Stubs fetch for the sipgate history URL only; returns a restore function. */
function stubHistory(items: unknown[] | StubResponder) {
  const original = globalThis.fetch;
  stubCalls = [];
  const responder: StubResponder =
    typeof items === "function"
      ? items
      : (limit, offset) =>
          Response.json({ items: items.slice(offset, offset + limit), totalCount: items.length });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(HISTORY_URL)) return original(input, init);
    stubCalls.push(url);
    const u = new URL(url);
    return responder(Number(u.searchParams.get("limit") ?? 10), Number(u.searchParams.get("offset") ?? 0));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function syncWith(items: unknown[]) {
  const restore = stubHistory(items);
  try {
    return await syncSipgateHistory(db);
  } finally {
    restore();
  }
}

async function logsFor(ids: string[]) {
  const logs = await db.sipgateCallLog.findMany({ where: { sipgateId: { in: ids } } });
  logs.forEach((l) => l.mirroredCallId && created.callIds.add(l.mirroredCallId));
  return logs;
}

function adminCaller() {
  return sipgateRouter.createCaller({
    db,
    session: { userId: qaUserId || "qa-b", email: email ?? "qa", name: PREFIX, role: "ADMIN", tokenVersion: 0 },
  } as unknown as Parameters<typeof sipgateRouter.createCaller>[0]);
}

// ---------------------------------------------------------------------------
// setup / teardown
// ---------------------------------------------------------------------------

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");

  // Pick fictitious numbers no foreign person already has (digit-tail match,
  // so any formatting of the same number counts as a collision).
  const foreignDigits = (
    await db.person.findMany({ where: { phone: { not: null } }, select: { phone: true } })
  ).map((p) => (p.phone ?? "").replace(/\D/g, ""));
  for (let attempt = 0; ; attempt++) {
    rrr = String(100 + Math.floor(Math.random() * 900));
    const tails = [1, 2, 3, 5, 6, 8, 9].map((n) => numbers.national(n)).concat(numbers.national(4, "171"));
    if (!tails.some((t) => foreignDigits.some((d) => d.endsWith(t)))) break;
    if (attempt > 20) throw new Error("no free fictitious number found");
  }

  persons.plus.phone = `+49 30 99999 1${rrr}`;
  persons.plus.source = numbers.e164(1);
  persons.zero.phone = `030/99999 2${rrr}`;
  persons.zero.source = numbers.e164(2);
  persons.doubleZero.phone = `0049 (30) 99999-3${rrr}`;
  persons.doubleZero.source = numbers.e164(3);
  persons.mobile.phone = `+49-171-99999 4${rrr}`;
  persons.mobile.source = numbers.e164(4, "171");

  for (const p of Object.values(persons)) {
    const row = await db.person.create({
      data: { firstName: `${PREFIX}-${p.key}`, lastName: "Sipgate", email: `qa+${rand()}@example.com`, phone: p.phone },
      select: { id: true },
    });
    p.id = row.id;
    created.personIds.add(row.id);
  }

  context = await browser.newContext({ baseURL: testInfo.project.use.baseURL, viewport: { width: 1440, height: 900 } });
  page = await context.newPage();
  track(page);
  api = context.request;
  await page.goto("/login");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
  const user = await db.user.findUnique({ where: { email: email! }, select: { id: true } });
  qaUserId = user?.id ?? "";
});

test.afterAll(async () => {
  await context?.close();
  const personIds = [...created.personIds];
  // Re-discover by prefix as well (e.g. if a test aborted before tracking).
  (await db.person.findMany({ where: { firstName: { startsWith: PREFIX } }, select: { id: true } })).forEach((p) =>
    personIds.includes(p.id) ? null : personIds.push(p.id)
  );
  const logWhere = { OR: [{ sipgateId: { startsWith: SG_PREFIX } }, { personId: { in: personIds } }] };
  try {
    const logs = await db.sipgateCallLog.findMany({ where: logWhere, select: { id: true, mirroredCallId: true } });
    logs.forEach((l) => l.mirroredCallId && created.callIds.add(l.mirroredCallId));
    const callWhere = { OR: [{ id: { in: [...created.callIds] } }, { personId: { in: personIds } }] };

    await db.sipgateCallLog.deleteMany({ where: { id: { in: logs.map((l) => l.id) } } });
    await db.call.deleteMany({ where: callWhere });
    await db.person.deleteMany({ where: { id: { in: personIds } } });

    const leftovers = {
      sipgateCallLogs: await db.sipgateCallLog.count({ where: logWhere }),
      calls: await db.call.count({ where: callWhere }),
      persons: await db.person.count({
        where: { OR: [{ id: { in: personIds } }, { firstName: { startsWith: PREFIX } }] },
      }),
    };
    console.log(
      `[b-cleanup] ${PREFIX}: persons=${personIds.length} logs=${logs.length} calls=${created.callIds.size} ` +
        `leftovers=${JSON.stringify(leftovers)}`
    );
  } finally {
    await db.$disconnect();
  }
});

// ---------------------------------------------------------------------------
// 1) UI / E2E against the running server
// ---------------------------------------------------------------------------

test.describe("UI /settings/integrations", () => {
  test("lädt ohne console-error, Badge Konfiguriert, Sync → Erfolgs-Toast, kein 5xx", async () => {
    consoleErrors.length = 0;
    serverErrors.length = 0;
    await page.goto("/settings/integrations");
    await expect(page.getByRole("heading", { name: "Integrationen" })).toBeVisible();
    await expect(page.getByText("Konfiguriert", { exact: true })).toBeVisible();
    await page.screenshot({ path: "/tmp/qa-b-integrations.png", fullPage: true });

    // Server-side sync against the REAL (empty) sipgate account: GET only.
    const syncResponse = page.waitForResponse((r) => r.url().includes("/api/trpc/sipgate.sync"));
    await page.getByRole("button", { name: "Jetzt synchronisieren" }).click();
    const res = await syncResponse;
    expect(res.status()).toBe(200);
    await expect(page.getByText(/^Synchronisiert: \d+ Einträge abgerufen/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Jetzt synchronisieren" })).toBeEnabled();
    await page.screenshot({ path: "/tmp/qa-b-integrations-synced.png", fullPage: true });

    expect(consoleErrors, consoleErrors.join("\n")).toEqual([]);
    expect(serverErrors, serverErrors.join("\n")).toEqual([]);
  });

  test("mobil 390px ohne horizontales Overflow", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.goto("/settings/integrations");
      await expect(page.getByRole("heading", { name: "Integrationen" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Jetzt synchronisieren" })).toBeVisible();
      await page.screenshot({ path: "/tmp/qa-b-integrations-mobile.png", fullPage: true });
      const overflow = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(overflow.scroll, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.client);
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  });

  test("ohne Login: Redirect auf /login, sipgate.* → 401 ohne Daten", async ({ browser, baseURL }) => {
    const anon = await browser.newContext({ baseURL });
    try {
      const p = await anon.newPage();
      await p.goto("/settings/integrations");
      expect(new URL(p.url()).pathname).toBe("/login");
      await p.screenshot({ path: "/tmp/qa-b-anon-redirect.png" });

      const results: [string, TrpcResult][] = [
        ["sipgate.sync", await trpcPost(anon.request, "sipgate.sync")],
        ["sipgate.recentLogs", await trpcGet(anon.request, "sipgate.recentLogs")],
        ["sipgate.stats", await trpcGet(anon.request, "sipgate.stats")],
      ];
      for (const [path, res] of results) {
        expect(res.status, path).toBe(401);
        expect(res.error?.data?.code, path).toBe("UNAUTHORIZED");
        expect(res.data, path).toBeUndefined();
      }
    } finally {
      await anon.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2) sync logic with stubbed sipgate API on the live DB
// ---------------------------------------------------------------------------

test.describe("a) Zuordnung Telefonnummer → Person", () => {
  let matchIds: Record<string, string> = {};
  let matchResult: Awaited<ReturnType<typeof syncSipgateHistory>> | undefined;

  test("Sync mit allen Formaten läuft durch", async () => {
    const entries = Object.values(persons).map((p) => entry({ source: p.source }));
    matchIds = Object.fromEntries(Object.values(persons).map((p, i) => [p.key, entries[i].id]));
    matchResult = await syncWith(entries);
    expect(matchResult.fetched).toBe(4);
    expect(await logsFor(Object.values(matchIds))).toHaveLength(4);
  });

  const cases: [keyof typeof persons, string, boolean][] = [
    ["plus", "+49 30 …", false],
    // Bug: normalizePhoneNumber keeps the national trunk prefix "0" / the
    // international prefix "00" — "03099999…" / "004930…" never equal "+4930…".
    ["zero", "030/…", true],
    ["doubleZero", "0049 (30) …-…", true],
    ["mobile", "+49-171-…", false],
  ];
  for (const [key, label, knownBug] of cases) {
    test(`Format "${label}" wird der Person zugeordnet`, async () => {
      test.fail(knownBug, "Bug #61 (B-1): 0…/0049… werden nicht auf +49… normalisiert (sync.ts normalizePhoneNumber)");
      expect(matchResult, "matching sync ran").toBeDefined();
      const [log] = await logsFor([matchIds[key]]);
      expect(log?.personId).toBe(persons[key].id);
      expect(log?.mirroredCallId).toBeTruthy();
    });
  }
});

test.describe("b) Unzugeordnete Nummern", () => {
  test('"+4930999…", "anonymous", leere source → kein Absturz, personId null', async () => {
    const entries = [
      entry({ source: numbers.e164(5) }),
      entry({ source: "anonymous", duration: 0, status: undefined }),
      entry({ source: "" }),
    ];
    const res = await syncWith(entries);
    expect(res.unmatched).toBe(3);
    const logs = await logsFor(entries.map((e) => e.id));
    expect(logs).toHaveLength(3);
    for (const l of logs) {
      expect(l.personId).toBeNull();
      expect(l.mirroredCallId).toBeNull();
    }
    const anon = logs.find((l) => l.counterpartRaw === "anonymous");
    // "anonymous" normalizes to "" — stored as empty E.164, not null.
    note("info", `anonymous → counterpartE164=${JSON.stringify(anon?.counterpartE164)}`);
  });
});

test.describe("c) Idempotenz", () => {
  test("2x Sync → keine Duplikate, zweiter Lauf alreadySynced = Anzahl Calls", async () => {
    const entries = [
      entry({ source: persons.plus.source }),
      entry({ source: numbers.e164(6) }),
      // outgoing: counterpart is `target`
      entry({ incoming: false, direction: "outgoing", source: "+4930999990000", target: persons.mobile.source }),
    ];
    const ids = entries.map((e) => e.id);
    const first = await syncWith(entries);
    expect(first).toMatchObject({ fetched: 3, alreadySynced: 0, matchedToPerson: 2, unmatched: 1 });
    const second = await syncWith(entries);
    expect(second).toMatchObject({ fetched: 3, alreadySynced: 3, matchedToPerson: 0, unmatched: 0 });

    const logs = await logsFor(ids);
    expect(logs).toHaveLength(3);
    const outgoing = logs.find((l) => l.sipgateId === ids[2]);
    expect(outgoing?.direction).toBe("OUTGOING");
    expect(outgoing?.personId).toBe(persons.mobile.id);
    for (const [i, p] of [persons.plus, persons.mobile].entries()) {
      const createdAt = new Date(entries[i === 0 ? 0 : 2].created);
      expect(await db.call.count({ where: { personId: p.id, createdAt } })).toBe(1);
    }
  });
});

test.describe("d) Parallele Syncs", () => {
  test("Promise.all([sync, sync]) → kein Fehler, keine Duplikate", async () => {
    // Bug #62 (B-2): findUnique-then-create is not atomic; both runs see "not
    // synced", both create a mirrored Call, the second log insert hits the
    // sipgateId unique constraint (P2002) and the whole sync throws, leaving
    // an orphan Call behind.
    test.fail(true, "Bug #62 (B-2): Race in syncSipgateHistory (P2002 + verwaister Call)");
    const entries = Array.from({ length: 5 }, () => entry({ source: persons.plus.source }));
    const restore = stubHistory(entries);
    let outcome: PromiseSettledResult<unknown>[] = [];
    try {
      // Deterministic interleaving: both runs must finish their "already
      // synced?" lookup for the first entry before either may write. Without
      // this barrier the race only hits sometimes (flaky expected-fail).
      let arrived = 0;
      let release!: () => void;
      const barrier = new Promise<void>((r) => (release = r));
      const racyDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== "sipgateCallLog") return Reflect.get(target, prop, receiver);
          const model = target.sipgateCallLog;
          return new Proxy(model, {
            get(m, mp, mr) {
              if (mp !== "findUnique") return Reflect.get(m, mp, mr);
              return async (args: Parameters<typeof model.findUnique>[0]) => {
                const res = await model.findUnique(args);
                if (args.where.sipgateId === entries[0].id) {
                  arrived += 1;
                  if (arrived >= 2) release();
                  await Promise.race([barrier, new Promise((r) => setTimeout(r, 5_000))]);
                }
                return res;
              };
            },
          });
        },
      }) as typeof db;
      outcome = await Promise.allSettled([syncSipgateHistory(racyDb), syncSipgateHistory(racyDb)]);
    } finally {
      restore();
      // Track Calls of this test even if no log points at them (orphans).
      const orphans = await db.call.findMany({
        where: { personId: persons.plus.id, createdAt: { in: entries.map((e) => new Date(e.created)) } },
        select: { id: true },
      });
      orphans.forEach((c) => created.callIds.add(c.id));
    }
    const errors = outcome
      .filter((o): o is PromiseRejectedResult => o.status === "rejected")
      .map((o) => String((o.reason as { code?: string })?.code ?? o.reason));
    note("parallel-errors", JSON.stringify(errors));

    const logs = await logsFor(entries.map((e) => e.id));
    expect(logs).toHaveLength(5);
    const calls = await db.call.count({
      where: { personId: persons.plus.id, createdAt: { in: entries.map((e) => new Date(e.created)) } },
    });
    note("parallel-calls", `mirrored Calls for 5 entries: ${calls}`);
    expect(errors, "no sync run may fail").toEqual([]);
    expect(calls).toBe(5);
  });
});

test.describe("e) Verpasste Anrufe", () => {
  const missed = () => [
    entry({ status: "MISSED", duration: 0 }),
    entry({ status: "NOANSWER", duration: 0 }),
    entry({ status: undefined, duration: 0 }),
  ];
  let entries: SipgateHistoryEntry[] = [];

  test("status MISSED/NOANSWER bzw. incoming duration 0 → Log.direction MISSED", async () => {
    entries = missed();
    await syncWith(entries);
    const logs = await logsFor(entries.map((e) => e.id));
    expect(logs).toHaveLength(3);
    for (const l of logs) {
      expect(l.direction, l.sipgateId).toBe("MISSED");
      expect(l.personId).toBe(persons.plus.id);
    }
  });

  test("gespiegelter Call am Kontakt ist als verpasst erkennbar", async () => {
    // Bug #65 (B-3): Call has no missed flag (direction is INBOUND|OUTBOUND only);
    // the mirrored Call is an "Eingehender Anruf, Dauer: 0s" in the timeline,
    // indistinguishable from a connected 0-second call.
    test.fail(true, "Bug #65 (B-3): Datenmodell Call kann 'verpasst' nicht abbilden");
    const logs = await logsFor(entries.map((e) => e.id));
    expect(logs).toHaveLength(3);
    for (const l of logs) {
      const call = await db.call.findUnique({ where: { id: l.mirroredCallId! } });
      expect(call).not.toBeNull();
      const looksMissed = (call!.direction as string) === "MISSED" || /verpasst/i.test(call!.summary ?? "");
      expect(looksMissed, `Call ${call!.id} direction=${call!.direction}`).toBe(true);
    }
  });
});

test.describe("f) Voicemail", () => {
  test("Voicemail einer bekannten Person ist am Kontakt sichtbar", async () => {
    // Bug #64 (B-4): sync.ts skips every non-"call" entry (skippedNonCall) — a
    // voicemail from a known contact leaves no trace in the CRM.
    test.fail(true, "Bug #64 (B-4): Voicemails werden übersprungen");
    const vm = [
      entry({ type: "voicemail", duration: 17, status: undefined }),
      entry({ type: "VOICEMAIL" as SipgateHistoryEntry["type"], duration: 9, status: undefined }),
    ];
    const res = await syncWith(vm);
    note("voicemail-result", JSON.stringify(res));
    for (const e of vm) {
      const [log] = await logsFor([e.id]);
      const call = await db.call.findFirst({
        where: { personId: persons.plus.id, createdAt: new Date(e.created), voicemailLeft: true },
      });
      if (call) created.callIds.add(call.id);
      expect(Boolean(log) || Boolean(call), `voicemail ${e.id} visible`).toBe(true);
    }
  });
});

test.describe("g) Timeline", () => {
  test("synchronisierter Anruf erscheint in person.getTimeline und auf der Detailseite", async () => {
    const e = entry({ source: persons.plus.source, duration: 137 });
    await syncWith([e]);
    const [log] = await logsFor([e.id]);
    expect(log?.mirroredCallId).toBeTruthy();

    const timeline = await trpcGet(api, "person.getTimeline", persons.plus.id);
    expect(timeline.status, timeline.error?.message).toBe(200);
    const items = timeline.data as { id: string; kind: string }[];
    expect(items.some((i) => i.id === log!.mirroredCallId && i.kind === "CALL")).toBe(true);

    await page.goto(`/contacts/${persons.plus.id}`);
    await expect(page.getByText("Dauer: 137s")).toBeVisible();
    await page.screenshot({ path: "/tmp/qa-b-timeline.png", fullPage: true });
  });
});

test.describe("h) Fehlerfälle", () => {
  test("ohne SIPGATE_PAT_* → SipgateConfigError mit verständlicher Meldung, tRPC PRECONDITION_FAILED", async () => {
    const saved = { id: process.env.SIPGATE_PAT_ID, token: process.env.SIPGATE_PAT_TOKEN };
    delete process.env.SIPGATE_PAT_ID;
    delete process.env.SIPGATE_PAT_TOKEN;
    const restore = stubHistory([]);
    try {
      const err = await syncSipgateHistory(db).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SipgateConfigError);
      expect((err as Error).message).toContain("SIPGATE_PAT_ID");
      expect(stubCalls, "no HTTP request without credentials").toEqual([]);

      const trpcErr = await adminCaller()
        .sync()
        .catch((e: unknown) => e);
      expect((trpcErr as { code?: string }).code).toBe("PRECONDITION_FAILED");
      expect((trpcErr as Error).message).toContain("Persönliche Zugänge");
    } finally {
      restore();
      if (saved.id !== undefined) process.env.SIPGATE_PAT_ID = saved.id;
      if (saved.token !== undefined) process.env.SIPGATE_PAT_TOKEN = saved.token;
    }
  });

  test("sipgate 401 → SipgateApiError status 401", async () => {
    const restore = stubHistory(() => new Response('{"error":"unauthorized"}', { status: 401, statusText: "Unauthorized" }));
    try {
      const err = await syncSipgateHistory(db).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SipgateApiError);
      expect((err as SipgateApiError).status).toBe(401);
    } finally {
      restore();
    }
  });

  test("sipgate 401 kommt als verständlicher TRPCError an, nicht INTERNAL_SERVER_ERROR", async () => {
    // Bug #63 (B-5): the router only maps SipgateConfigError; SipgateApiError
    // falls through crmProcedure as INTERNAL_SERVER_ERROR (HTTP 500), with
    // the raw English upstream message (incl. response body) as toast text.
    test.fail(true, "Bug #63 (B-5): SipgateApiError → INTERNAL_SERVER_ERROR");
    const restore = stubHistory(() => new Response('{"error":"unauthorized"}', { status: 401, statusText: "Unauthorized" }));
    try {
      const err = (await adminCaller()
        .sync()
        .catch((e: unknown) => e)) as { code?: string; message?: string };
      note("trpc-error", `${err.code}: ${err.message}`);
      expect(err.code).toBeDefined();
      expect(err.code).not.toBe("INTERNAL_SERVER_ERROR");
      // A 401 from sipgate must not look like "session expired" (UNAUTHORIZED).
      expect(err.code).not.toBe("UNAUTHORIZED");
    } finally {
      restore();
    }
  });

  test("fehlerhafte Einträge (created ungültig, source fehlt) brechen den Sync nicht ab", async () => {
    // Bug #66 (B-6): new Date("kaputt") → Prisma rejects the Invalid Date, a
    // missing source crashes normalizePhoneNumber (undefined.trim()) — one
    // bad item aborts the whole run, all later items stay unsynced.
    test.fail(true, "Bug #66 (B-6): ein defekter History-Eintrag bricht den gesamten Sync ab");
    const runs = [
      { label: "created ungültig", bad: entry({ source: numbers.e164(8), created: "kaputt" }) },
      { label: "source fehlt", bad: entry({ source: undefined as unknown as string }) },
    ].map((r) => ({ ...r, good: entry({ source: numbers.e164(9) }) }));
    const failures: string[] = [];
    for (const r of runs) {
      const err = await syncWith([r.bad, r.good]).then(
        () => null,
        (e: unknown) => e
      );
      const firstLine = err ? (String((err as Error).message).split("\n").find((l) => l.trim()) ?? "") : "";
      note(`bad-entry: ${r.label}`, err ? `${(err as Error).name}: ${firstLine.trim().slice(0, 200)}` : "no error");
      if (err) failures.push(r.label);
      if ((await logsFor([r.good.id])).length !== 1) failures.push(`${r.label}: valid entry not synced`);
    }
    expect(failures).toEqual([]);
  });
});

test.describe("i) Formatabgleich mit der offiziellen sipgate-API", () => {
  test("echte API (GET /v2/history) liefert { items, totalCount }", async () => {
    // Read-only: GET only, limit=1. Uses the real fetch (no stub installed).
    const id = process.env.SIPGATE_PAT_ID;
    const token = process.env.SIPGATE_PAT_TOKEN;
    test.skip(!id || !token, "SIPGATE_PAT_* not set");
    const res = await fetch(`${HISTORY_URL}?limit=1&offset=0`, {
      headers: { Authorization: `Basic ${Buffer.from(`${id}:${token}`).toString("base64")}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { type?: string; direction?: string }[]; totalCount: number };
    expect(Array.isArray(body.items)).toBe(true);
    expect(typeof body.totalCount).toBe("number");
    note("real-history", `totalCount=${body.totalCount}` + (body.items[0] ? ` type=${body.items[0].type} direction=${body.items[0].direction}` : ""));
  });

  test("Eintrag im offiziellen Format (type CALL, direction MISSED_INCOMING) wird synchronisiert", async () => {
    // Bug #60 (B-7) (P0): official enums are upper-case. sync.ts checks
    // `entry.type !== "call"` → every real call is skippedNonCall; the
    // feature can never sync anything from a real account.
    const official = (over: Record<string, unknown>) =>
      entry({
        type: "CALL",
        sourceAlias: "",
        targetAlias: "QA",
        lastModified: new Date(TS).toISOString(),
        connectionIds: ["p0"],
        read: false,
        archived: false,
        note: "",
        endpoints: [],
        starred: false,
        labels: [],
        callId: rand(),
        recordings: [],
        ...over,
      } as Record<string, unknown>);
    const answered = official({ direction: "INCOMING", status: "PICKUP", callStatus: "SUCCESS", duration: 30 });
    const missedCall = official({ direction: "MISSED_INCOMING", status: "NOPICKUP", callStatus: "MISSED", duration: 0 });
    const res = await syncWith([answered, missedCall]);
    note("official-result", JSON.stringify(res));
    expect(res.skippedNonCall).toBe(0);
    const logs = await logsFor([answered.id, missedCall.id]);
    expect(logs).toHaveLength(2);
    expect(logs.find((l) => l.sipgateId === answered.id)?.direction).toBe("INCOMING");
    expect(logs.find((l) => l.sipgateId === missedCall.id)?.direction).toBe("MISSED");
  });

  test("offizielles Format: MISSED_OUTGOING / BUSY / OUTGOING, VOICEMAIL übersprungen", async () => {
    const official = (over: Record<string, unknown>) => entry({ type: "CALL", ...over } as Record<string, unknown>);
    // outgoing: counterpart is `target`; `incoming` deliberately contradicts `direction`
    const missedOut = official({
      direction: "MISSED_OUTGOING", status: "NOPICKUP", incoming: true, duration: 0,
      source: "+4930999990000", target: persons.mobile.source,
    });
    const busy = official({ direction: "INCOMING", status: "BUSY", duration: 0 });
    const outgoing = official({
      direction: "OUTGOING", status: "PICKUP", incoming: false, duration: 12,
      source: "+4930999990000", target: persons.mobile.source,
    });
    const voicemail = entry({ type: "VOICEMAIL", direction: "INCOMING", status: undefined, duration: 5 });
    const res = await syncWith([missedOut, busy, outgoing, voicemail]);
    expect(res).toMatchObject({ fetched: 4, skippedNonCall: 1, matchedToPerson: 3 });
    const logs = await logsFor([missedOut.id, busy.id, outgoing.id]);
    const byId = (id: string) => logs.find((l) => l.sipgateId === id);
    expect(byId(missedOut.id)?.direction).toBe("MISSED");
    expect(byId(missedOut.id)?.personId).toBe(persons.mobile.id);
    expect(byId(busy.id)?.direction).toBe("MISSED");
    expect(byId(outgoing.id)?.direction).toBe("OUTGOING");
    const missedOutCall = await db.call.findUnique({ where: { id: byId(missedOut.id)!.mirroredCallId! } });
    expect(missedOutCall?.direction).toBe("OUTBOUND");
    expect(await logsFor([voicemail.id])).toHaveLength(0);
  });

  test("Paginierung: limit/offset werden respektiert", async () => {
    const entries = Array.from({ length: 53 }, () => entry({ source: numbers.e164(5) }));
    const res = await syncWith(entries);
    expect(res.fetched).toBe(53);
    expect(stubCalls.map((u) => new URL(u).searchParams.get("offset"))).toEqual(["0", "50"]);
    expect(await logsFor(entries.map((e) => e.id))).toHaveLength(53);
  });
});
