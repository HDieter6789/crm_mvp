import fs from "node:fs";
import type { Deal, PrismaClient as PrismaClientType } from "@prisma/client";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { describeErpExportLog, exportDealToErp } from "../../../src/server/erp/exportDeal";

// Live test area A2: sequences, smart views, workflows, data model (custom
// fields + validation rules), lead scoring, documents/timeline and the ERP
// export against a running server (BASE_URL) backed by the LIVE database.
// Every record created here carries the per-run prefix QA-A2-<ts> (or is
// attached to such a record) and is removed again in afterAll — strictly
// filtered by the IDs/prefix of this run, never anything else.
//
// Global objects (workflows, validation rules) only match records whose
// name/title contains this run's prefix, so they can never fire on foreign
// data while the run is in progress.

const TS = Date.now();
const PREFIX = `QA-A2-${TS}`;
// fieldKey must match /^[a-zA-Z][a-zA-Z0-9_]*$/ — no dashes allowed.
const CF_PREFIX = `qaA2_${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);

// Local webhook catcher (scripts/webhook-catcher.mjs, loopback-only, logs to
// WEBHOOK_LOG): start with `npm run qa:catcher -- --ttl 3600 &` before the run,
// stop with `npm run qa:catcher:stop` afterwards.
const WEBHOOK_LOG = "/tmp/webhook-catcher.log";
const WF_WEBHOOK_URL = "http://127.0.0.1:4999/qa-wf";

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
  personIds: new Set<string>(),
  dealIds: new Set<string>(),
  taskIds: new Set<string>(),
  sequenceIds: new Set<string>(),
  smartViewIds: new Set<string>(),
  workflowIds: new Set<string>(),
  customFieldIds: new Set<string>(),
  validationRuleIds: new Set<string>(),
  documentIds: new Set<string>(),
};
const personEmails: string[] = [];

// Browser-side problems collected over the whole run.
const consoleErrors: string[] = [];
const serverErrors: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;
let qaUserId = "";

// Shared test data.
const lead = { id: "", firstName: PREFIX, lastName: "Lead", email: `qa+${rand()}@example.com` };
const svAlpha = { id: "", firstName: `${PREFIX}-SV-Alpha`, lastName: "SV" };
const svBeta = { id: "", firstName: `${PREFIX}-SV-Beta`, lastName: "SV" };
const numPerson = { id: "", firstName: `${PREFIX}-Num`, lastName: "SV", jobTitle: "4711" };
const sequence = { id: "", name: `${PREFIX} Sequenz` };
const wfDeal = { id: "", title: `${PREFIX} WF-Deal` };
const erpDeal = { id: "", title: `${PREFIX} ERP-Deal`, amount: 4321.5 };
const workflow = { id: "", name: `${PREFIX} WF Gewinn`, taskTitle: `${PREFIX} WF-Task` };

const CF_TYPES = ["TEXT", "NUMBER", "DATE", "BOOLEAN", "RELATION", "FORMULA"] as const;
type CfType = (typeof CF_TYPES)[number];
const CF_LABELS: Record<CfType, string> = {
  TEXT: `${PREFIX} CF Text`,
  NUMBER: `${PREFIX} CF Zahl`,
  DATE: `${PREFIX} CF Datum`,
  BOOLEAN: `${PREFIX} CF Bool`,
  RELATION: `${PREFIX} CF Relation`,
  FORMULA: `${PREFIX} CF Formel`,
};
const cfIds = {} as Record<CfType, string>;
const cfKey = (type: CfType) => `${CF_PREFIX}_${type.toLowerCase()}`;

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

/** Form field wrapper (`<Label>` + control) — the labels have no htmlFor. */
function field(label: string, root: Page | Locator = page): Locator {
  return root.locator("div.space-y-1\\.5").filter({ has: page.getByText(label, { exact: true }) });
}

function card(text: string): Locator {
  return page.locator('[data-slot="card"]').filter({ hasText: text });
}

async function choose(combobox: Locator, option: string) {
  await combobox.click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

function kanbanColumn(stage: Stage): Locator {
  return page
    .locator('div[class*="min-w-[220px]"]')
    .filter({ has: page.locator("h3", { hasText: new RegExp(`^${STAGE_LABELS[stage]}$`) }) });
}

function dealCard(title: string): Locator {
  return page.locator('[data-slot="card"]').filter({ hasText: title });
}

function webhookLines(path: string, needle: string) {
  if (!fs.existsSync(WEBHOOK_LOG)) return [];
  return fs
    .readFileSync(WEBHOOK_LOG, "utf8")
    .split("\n")
    .filter((l) => l.includes(` POST ${path} `) && l.includes(needle));
}

async function createPerson(p: { firstName: string; lastName: string; jobTitle?: string }) {
  const mail = `qa+${rand()}@example.com`;
  personEmails.push(mail);
  const res = await trpcMutation("person.create", { ...p, email: mail });
  expect(res.status, res.error?.message).toBe(200);
  const id = (res.data as { id: string }).id;
  created.personIds.add(id);
  return id;
}

async function createDeal(title: string, amount: number, extra: Record<string, unknown> = {}) {
  const res = await trpcMutation("deal.create", { title, amount, ...extra });
  expect(res.status, res.error?.message).toBe(200);
  const id = (res.data as { id: string }).id;
  created.dealIds.add(id);
  return id;
}

async function setStage(id: string, stage: Stage) {
  const res = await trpcMutation("deal.update", { id, stage });
  return res;
}

async function createActivity(type: string, entityType: string, entityId: string, payload: Record<string, unknown>) {
  return trpcMutation("activityEvent.create", { type, entityType, entityId, payload });
}

// ---------------------------------------------------------------------------
// setup / teardown
// ---------------------------------------------------------------------------

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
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
  qaUserId = user!.id;
});

test.afterAll(async () => {
  await context?.close();

  // Re-discover everything carrying this run's prefix (UI-created records
  // whose IDs we might not have captured), then delete strictly by ID.
  const [people, deals, sequences, views, workflows, fields, rules] = await Promise.all([
    db.person.findMany({
      where: { OR: [{ firstName: { startsWith: PREFIX } }, { email: { in: [lead.email, ...personEmails] } }] },
      select: { id: true },
    }),
    db.deal.findMany({ where: { title: { startsWith: PREFIX } }, select: { id: true } }),
    db.sequence.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.smartView.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.workflowDefinition.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.customFieldDefinition.findMany({
      where: { OR: [{ label: { startsWith: PREFIX } }, { fieldKey: { startsWith: CF_PREFIX } }] },
      select: { id: true },
    }),
    db.validationRule.findMany({ where: { description: { startsWith: PREFIX } }, select: { id: true } }),
  ]);
  people.forEach((p) => created.personIds.add(p.id));
  deals.forEach((d) => created.dealIds.add(d.id));
  sequences.forEach((s) => created.sequenceIds.add(s.id));
  views.forEach((v) => created.smartViewIds.add(v.id));
  workflows.forEach((w) => created.workflowIds.add(w.id));
  fields.forEach((f) => created.customFieldIds.add(f.id));
  rules.forEach((r) => created.validationRuleIds.add(r.id));

  const personIds = [...created.personIds];
  const dealIds = [...created.dealIds];
  const sequenceIds = [...created.sequenceIds];
  const fieldIds = [...created.customFieldIds];
  const entityIds = [...personIds, ...dealIds];

  const where = {
    tasks: {
      OR: [
        { id: { in: [...created.taskIds] } },
        { personId: { in: personIds } },
        { relatedEntityId: { in: entityIds } },
        { title: { startsWith: PREFIX } },
      ],
    },
    calls: { OR: [{ personId: { in: personIds } }, { dealId: { in: dealIds } }] },
    enrollments: { OR: [{ sequenceId: { in: sequenceIds } }, { personId: { in: personIds } }] },
    sequences: { OR: [{ id: { in: sequenceIds } }, { name: { startsWith: PREFIX } }] },
    smartViews: { OR: [{ id: { in: [...created.smartViewIds] } }, { name: { startsWith: PREFIX } }] },
    workflows: { OR: [{ id: { in: [...created.workflowIds] } }, { name: { startsWith: PREFIX } }] },
    validationRules: {
      OR: [{ id: { in: [...created.validationRuleIds] } }, { description: { startsWith: PREFIX } }],
    },
    customFieldValues: { OR: [{ entityId: { in: entityIds } }, { fieldDefinitionId: { in: fieldIds } }] },
    customFields: {
      OR: [{ id: { in: fieldIds } }, { label: { startsWith: PREFIX } }, { fieldKey: { startsWith: CF_PREFIX } }],
    },
    documents: {
      OR: [
        { id: { in: [...created.documentIds] } },
        { entityId: { in: entityIds } },
        { entityId: { startsWith: PREFIX } },
        { filename: { startsWith: PREFIX } },
      ],
    },
    activityEvents: { OR: [{ entityId: { in: entityIds } }, { entityId: { startsWith: PREFIX } }] },
    erpExportLogs: { dealId: { in: dealIds } },
    onboardingProjects: { dealId: { in: dealIds } },
    deals: { OR: [{ id: { in: dealIds } }, { title: { startsWith: PREFIX } }] },
    persons: { OR: [{ id: { in: personIds } }, { firstName: { startsWith: PREFIX } }] },
  };

  // Order matters: children before parents (FKs without cascade).
  await db.task.deleteMany({ where: where.tasks });
  await db.call.deleteMany({ where: where.calls });
  await db.sequenceEnrollment.deleteMany({ where: where.enrollments });
  await db.sequence.deleteMany({ where: where.sequences }); // steps cascade
  await db.smartView.deleteMany({ where: where.smartViews });
  await db.workflowDefinition.deleteMany({ where: where.workflows });
  await db.validationRule.deleteMany({ where: where.validationRules });
  await db.customFieldValue.deleteMany({ where: where.customFieldValues });
  await db.customFieldDefinition.deleteMany({ where: where.customFields });
  await db.document.deleteMany({ where: where.documents });
  await db.activityEvent.deleteMany({ where: where.activityEvents });
  await db.erpExportLog.deleteMany({ where: where.erpExportLogs });
  await db.onboardingProject.deleteMany({ where: where.onboardingProjects });
  await db.deal.deleteMany({ where: where.deals });
  await db.person.deleteMany({ where: where.persons });

  const leftovers = {
    tasks: await db.task.count({ where: where.tasks }),
    calls: await db.call.count({ where: where.calls }),
    enrollments: await db.sequenceEnrollment.count({ where: where.enrollments }),
    sequences: await db.sequence.count({ where: where.sequences }),
    sequenceSteps: await db.sequenceStep.count({ where: { sequenceId: { in: sequenceIds } } }),
    smartViews: await db.smartView.count({ where: where.smartViews }),
    workflows: await db.workflowDefinition.count({ where: where.workflows }),
    validationRules: await db.validationRule.count({ where: where.validationRules }),
    customFieldValues: await db.customFieldValue.count({ where: where.customFieldValues }),
    customFields: await db.customFieldDefinition.count({ where: where.customFields }),
    documents: await db.document.count({ where: where.documents }),
    activityEvents: await db.activityEvent.count({ where: where.activityEvents }),
    erpExportLogs: await db.erpExportLog.count({ where: where.erpExportLogs }),
    onboardingProjects: await db.onboardingProject.count({ where: where.onboardingProjects }),
    deals: await db.deal.count({ where: where.deals }),
    persons: await db.person.count({ where: where.persons }),
  };
  await db.$disconnect();

  console.log(
    `[a2-cleanup] ${PREFIX}: deleted persons=${personIds.length} deals=${dealIds.length} ` +
      `sequences=${sequenceIds.length} smartViews=${created.smartViewIds.size} workflows=${created.workflowIds.size} ` +
      `customFields=${fieldIds.length} validationRules=${created.validationRuleIds.size}; ` +
      `leftovers=${JSON.stringify(leftovers)}`
  );
  expect(Object.values(leftovers).every((n) => n === 0), JSON.stringify(leftovers)).toBe(true);
});

// ---------------------------------------------------------------------------
// Testpersonen
// ---------------------------------------------------------------------------

test("Setup: QA-Lead über UI anlegen, weitere QA-Personen per tRPC", async () => {
  await page.goto("/contacts");
  await page.getByRole("button", { name: "Neuer Kontakt" }).click();
  const dialog = page.getByRole("dialog");
  const inputs = dialog.getByRole("textbox");
  await inputs.nth(0).fill(lead.firstName);
  await inputs.nth(1).fill(lead.lastName);
  await inputs.nth(2).fill(lead.email);
  await dialog.getByRole("button", { name: "Erstellen" }).click();
  await expect(page.getByText("Kontakt erstellt.")).toBeVisible();

  const row = await db.person.findUnique({ where: { email: lead.email } });
  expect(row?.leadScore).toBe(0);
  lead.id = row!.id;
  created.personIds.add(lead.id);

  svAlpha.id = await createPerson(svAlpha);
  svBeta.id = await createPerson(svBeta);
  numPerson.id = await createPerson(numPerson);
});

// ---------------------------------------------------------------------------
// 1. Sequenzen
// ---------------------------------------------------------------------------

test("Sequenz: anlegen über UI mit 2 Schritten → sichtbar → nach Reload persistiert", async () => {
  await page.goto("/sequences");
  await expect(page.getByRole("heading", { name: "Sequenzen", level: 1 })).toBeVisible();
  await field("Name").getByRole("textbox").fill(sequence.name);

  const stepRows = page.locator('div[class*="sm:grid-cols-[100px_140px_1fr_auto]"]');
  await stepRows.nth(0).getByRole("textbox").fill(`${PREFIX} Erstkontakt per E-Mail`);
  await page.getByRole("button", { name: "Schritt hinzufügen" }).click();
  await expect(stepRows).toHaveCount(2);
  await stepRows.nth(1).getByRole("spinbutton").fill("3");
  await choose(stepRows.nth(1).getByRole("combobox"), "LINKEDIN");
  await stepRows.nth(1).getByRole("textbox").fill(`${PREFIX} LinkedIn-Nachricht`);
  await page.getByRole("button", { name: "Sequenz erstellen" }).click();
  await expect(page.getByText("Sequenz erstellt.")).toBeVisible();

  await expect(card(sequence.name)).toContainText("2 Schritte");
  const row = await db.sequence.findFirst({ where: { name: sequence.name }, include: { steps: true } });
  expect(row).not.toBeNull();
  sequence.id = row!.id;
  created.sequenceIds.add(sequence.id);
  expect(
    row!.steps.map((s) => [s.dayOffset, s.channel, s.content]).sort((a, b) => Number(a[0]) - Number(b[0]))
  ).toEqual([
    [0, "EMAIL", `${PREFIX} Erstkontakt per E-Mail`],
    [3, "LINKEDIN", `${PREFIX} LinkedIn-Nachricht`],
  ]);

  await page.reload();
  const c = card(sequence.name);
  await expect(c).toContainText("2 Schritte");
  await expect(c).toContainText("Tag 0");
  await expect(c).toContainText("Tag 3");
  await expect(c).toContainText("LINKEDIN");
  await expect(c).toContainText("0 Kontakte eingeschrieben");
});

test("Sequenz: negativer Tag wird abgelehnt (UI)", async () => {
  await page.goto("/sequences");
  const name = `${PREFIX} Sequenz Negativ`;
  await field("Name").getByRole("textbox").fill(name);
  const stepRow = page.locator('div[class*="sm:grid-cols-[100px_140px_1fr_auto]"]').first();
  await stepRow.getByRole("spinbutton").fill("-1");
  await stepRow.getByRole("textbox").fill("x");
  await page.getByRole("button", { name: "Sequenz erstellen" }).click();
  // Fixed in #25: readable German message instead of the raw Zod JSON.
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Schritt 1 – Tag: muss ≥ 0 sein" }).first();
  await expect(toast).toBeVisible();
  await expect(toast).not.toContainText('"code"');
  expect(await db.sequence.count({ where: { name } })).toBe(0);
});

test("Sequenz: QA-Person einschreiben (tRPC) → Zähler in UI", async () => {
  note("missing-feature", "Keine UI zum Einschreiben von Kontakten in eine Sequenz (weder auf /sequences noch auf /contacts/[id]). Nur via tRPC sequence.enroll.");
  const res = await trpcMutation("sequence.enroll", { sequenceId: sequence.id, personId: lead.id });
  expect(res.status, res.error?.message).toBe(200);
  const enrollment = await db.sequenceEnrollment.findFirst({ where: { sequenceId: sequence.id } });
  expect(enrollment?.personId).toBe(lead.id);
  expect(enrollment?.status).toBe("ACTIVE");
  expect(enrollment?.currentStepIndex).toBe(0);

  await page.goto("/sequences");
  await expect(card(sequence.name)).toContainText("1 Kontakte eingeschrieben");
  note(
    "missing-feature",
    "Sequenz-Ausführung fehlt: src/server/jobs/sequenceWorker.ts wirft 'not implemented' — Schritte werden nie versendet, currentStepIndex bleibt 0."
  );
});

test("Sequenz: doppelte Einschreibung wird sauber abgelehnt (4xx statt 500)", async () => {
  // Fixed in #24: the @@unique([sequenceId, personId]) violation (P2002)
  // is reported as CONFLICT instead of HTTP 500.
  const res = await trpcMutation("sequence.enroll", { sequenceId: sequence.id, personId: lead.id });
  expect(res.status).toBe(409);
  expect(res.error?.data?.code).toBe("CONFLICT");
  expect(res.error?.message).toContain("bereits eingeschrieben");
  expect(await db.sequenceEnrollment.count({ where: { sequenceId: sequence.id } })).toBe(1);
});

test("Sequenz: Einschreibung unbekannter Person → 404 statt 500", async () => {
  // Fixed in #24: the FK violation (Prisma P2003) is mapped to NOT_FOUND.
  const res = await trpcMutation("sequence.enroll", { sequenceId: sequence.id, personId: `${PREFIX}-missing` });
  expect(res.status).toBe(404);
  expect(res.error?.message).toBe("Person nicht gefunden.");
  const noSeq = await trpcMutation("sequence.enroll", { sequenceId: `${PREFIX}-missing`, personId: lead.id });
  expect(noSeq.status).toBe(404);
  expect(noSeq.error?.message).toBe("Sequenz nicht gefunden.");
});

test("Sequenz: bearbeiten / löschen / Einschreibung pausieren", async () => {
  note(
    "missing-feature",
    "Sequenzen: kein Bearbeiten, kein Löschen, kein Pausieren/Beenden einer Einschreibung (weder UI noch tRPC). Aufräumen per Prisma in afterAll."
  );
  for (const proc of ["sequence.update", "sequence.delete", "sequence.unenroll"]) {
    const res = await trpcMutation(proc, { id: sequence.id });
    expect(res.status, proc).toBe(404);
  }
});

// ---------------------------------------------------------------------------
// 5. Lead Scoring + 6. Timeline
// ---------------------------------------------------------------------------

test("Lead Score: Aktivitäten erhöhen den Score gemäß aktiver Regeln → UI zeigt Wert", async () => {
  note("missing-feature", "Keine UI zum Erfassen von Aktivitäten (Notiz, E-Mail …) auf /contacts/[id]. Events nur via tRPC activityEvent.create.");
  const rules = await db.leadScoreRule.findMany({ where: { isActive: true } });
  const points = (type: string) => rules.filter((r) => r.eventType === type).reduce((s, r) => s + r.points, 0);

  const steps: [string, Record<string, unknown>][] = [
    ["EMAIL", { subject: `${PREFIX} Angebot gesendet` }],
    ["CALL", { text: `${PREFIX} Telefonat` }],
    ["PAGE_VIEW", { url: "https://example.com/qa-a2/pricing" }],
    ["FORM_SUBMIT", { formName: `${PREFIX} Kontaktformular` }],
    ["NOTE", { text: `${PREFIX} Notiz ohne Punkte` }],
  ];
  let expected = 0;
  for (const [type, payload] of steps) {
    const res = await createActivity(type, "PERSON", lead.id, payload);
    expect(res.status, `${type}: ${res.error?.message ?? ""}`).toBe(200);
    expected += points(type);
    const row = await db.person.findUnique({ where: { id: lead.id } });
    expect(row?.leadScore, `after ${type}`).toBe(expected);
  }
  expect(expected).toBeGreaterThan(0);
  note("lead-score", `Score nach EMAIL+CALL+PAGE_VIEW+FORM_SUBMIT+NOTE = ${expected}`);

  await page.goto(`/contacts/${lead.id}`);
  const scoreRow = page.locator("div.flex.justify-between").filter({ hasText: "Lead Score" });
  await expect(scoreRow).toContainText(String(expected));

  await page.goto("/contacts");
  await page.getByPlaceholder("Suche nach Name oder E-Mail…").fill(lead.email);
  await expect(page.getByRole("row").filter({ hasText: lead.email })).toContainText(String(expected));
});

test("Timeline: Events auf /contacts/[id] sichtbar und filterbar", async () => {
  await page.goto(`/contacts/${lead.id}`);
  const timeline = page
    .locator("div.space-y-4")
    .filter({ has: page.getByRole("heading", { name: "Aktivitäts-Timeline" }) })
    .last();
  await expect(timeline.getByText(`${PREFIX} Angebot gesendet`)).toBeVisible();
  await expect(timeline.getByText(`${PREFIX} Kontaktformular`)).toBeVisible();
  await expect(timeline.getByText(`${PREFIX} Notiz ohne Punkte`)).toBeVisible();
  await expect(timeline.getByText("https://example.com/qa-a2/pricing")).toBeVisible();
  await expect(timeline.locator("ol > li")).toHaveCount(5);

  await choose(timeline.getByRole("combobox"), "E-Mails");
  await expect(timeline.locator("ol > li")).toHaveCount(1);
  await expect(timeline.getByText(`${PREFIX} Angebot gesendet`)).toBeVisible();

  await choose(timeline.getByRole("combobox"), "Formulare");
  await expect(timeline.locator("ol > li")).toHaveCount(1);
  await expect(timeline.getByText(`${PREFIX} Kontaktformular`)).toBeVisible();

  const list = await trpcQuery("activityEvent.listForEntity", { entityType: "PERSON", entityId: lead.id });
  expect((list.data as unknown[]).length).toBe(5);
});

test("Lead Score: geloggter Anruf (Power Dialer → call.create) erhöht den Score", async () => {
  // Fixed in #30: call.create writes one CALL ActivityEvent (payload.callId)
  // and recalculates Person.leadScore in the same transaction.
  const rules = await db.leadScoreRule.findMany({ where: { isActive: true, eventType: "CALL" } });
  const callPoints = rules.reduce((s, r) => s + r.points, 0);
  expect(callPoints, "active CALL rule").toBeGreaterThan(0);
  const before = (await db.person.findUnique({ where: { id: lead.id } }))!.leadScore;
  const res = await trpcMutation("calls.create", { personId: lead.id, direction: "OUTBOUND", durationSeconds: 30 });
  expect(res.status, res.error?.message).toBe(200);
  const callId = (res.data as { id: string }).id;
  const after = (await db.person.findUnique({ where: { id: lead.id } }))!.leadScore;
  expect(after).toBe(before + callPoints);

  // Exactly one event per call — no double counting.
  const events = await db.activityEvent.findMany({
    where: { entityType: "PERSON", entityId: lead.id, type: "CALL", payload: { path: ["callId"], equals: callId } },
  });
  expect(events).toHaveLength(1);

  // The timeline shows the call once (the scoring event is hidden behind the Call row).
  const timeline = await trpcQuery("person.getTimeline", lead.id);
  const items = timeline.data as { id: string; kind: string; payload: { callId?: string } }[];
  expect(items.filter((i) => i.id === callId || i.payload?.callId === callId)).toHaveLength(1);

  // Unknown person → NOT_FOUND, nothing written.
  const missing = `${PREFIX}-missing-call-person`;
  const bad = await trpcMutation("calls.create", { personId: missing, direction: "OUTBOUND" });
  expect(bad.status).toBe(404);
  expect(bad.error?.data?.code).toBe("NOT_FOUND");
  expect(await db.call.count({ where: { personId: missing } })).toBe(0);
  expect(await db.activityEvent.count({ where: { entityId: missing } })).toBe(0);
});

test("Activity: Event für unbekannte Person → 404, kein verwaistes Event", async () => {
  // Fixed in #31: the target entity is checked before the event is written
  // (PERSON, COMPANY and DEAL) → NOT_FOUND, nothing persisted.
  for (const entityType of ["PERSON", "COMPANY", "DEAL"]) {
    const missing = `${PREFIX}-missing-${entityType.toLowerCase()}`;
    const res = await createActivity("NOTE", entityType, missing, { text: "orphan" });
    expect(res.status, entityType).toBe(404);
    expect(res.error?.data?.code).toBe("NOT_FOUND");
    expect(await db.activityEvent.count({ where: { entityId: missing } }), entityType).toBe(0);
  }
});

// ---------------------------------------------------------------------------
// 2. Smart Views
// ---------------------------------------------------------------------------

test("Smart View: anlegen über UI (firstName contains …) → Dialer zeigt genau die QA-Treffer", async () => {
  const name = `${PREFIX} SV Dialer`;
  await page.goto("/smart-views");
  await expect(page.getByRole("heading", { name: "Smart Views", level: 1 })).toBeVisible();
  await field("Name").getByRole("textbox").fill(name);
  await field("Feld").getByRole("textbox").fill("firstName");
  await choose(field("Operator").getByRole("combobox"), "contains");
  await field("Wert").getByRole("textbox").fill(`${PREFIX}-SV-`);
  await page.getByRole("switch").click();
  await page.getByRole("button", { name: "Smart View erstellen" }).click();
  await expect(page.getByText("Smart View erstellt.")).toBeVisible();

  const view = await db.smartView.findFirst({ where: { name } });
  expect(view).not.toBeNull();
  created.smartViewIds.add(view!.id);
  expect(view!.isPowerDialerList).toBe(true);
  expect(view!.filterConfig).toEqual({
    conditions: [{ field: "firstName", operator: "contains", value: `${PREFIX}-SV-` }],
  });

  const results = await trpcQuery("smartView.getResults", view!.id);
  expect(results.status).toBe(200);
  const ids = (results.data as { people: { id: string }[] }).people.map((p) => p.id).sort();
  expect(ids).toEqual([svAlpha.id, svBeta.id].sort());

  await page.reload();
  const c = card(name);
  await expect(c).toContainText("Power Dialer");
  await expect(c).toContainText("PERSON");
  await c.getByRole("button", { name: "Dialer starten" }).click();
  const bar = page.locator("div.fixed.inset-x-0.bottom-0");
  await expect(bar).toContainText("Lead 1 von 2");
  await expect(bar).toContainText(/QA-A2-\d+-SV-(Alpha|Beta) SV/);
  await bar.getByRole("button", { name: "Überspringen" }).click();
  await expect(bar).toContainText("Lead 2 von 2");
  await bar.getByRole("button", { name: "Überspringen" }).click();
  await expect(bar).toContainText("abgeschlossen");
  await bar.getByRole("button", { name: "Schließen" }).click();
  await expect(bar).toHaveCount(0);
  note("missing-feature", "Smart Views: keine Ergebnisliste in der UI (nur via Power-Dialer sichtbar), kein Bearbeiten, kein Löschen, nur eine Bedingung im UI.");
});

test("Smart View: zwei Bedingungen (tRPC, UND) mit leadScore > 0 → nur QA-Lead", async () => {
  const res = await trpcMutation("smartView.create", {
    name: `${PREFIX} SV Score`,
    entityType: "PERSON",
    filterConfig: {
      conditions: [
        { field: "firstName", operator: "contains", value: PREFIX },
        { field: "leadScore", operator: "greaterThan", value: 0 },
      ],
    },
  });
  expect(res.status, res.error?.message).toBe(200);
  const id = (res.data as { id: string }).id;
  created.smartViewIds.add(id);

  const results = await trpcQuery("smartView.getResults", id);
  const ids = (results.data as { people: { id: string }[] }).people.map((p) => p.id);
  expect(ids).toEqual([lead.id]);

  await page.goto("/smart-views");
  await expect(card(`${PREFIX} SV Score`)).toBeVisible();
  note("performance", "smartView.getResults lädt ALLE Personen (findMany ohne where) und filtert in JS — skaliert nicht.");
});

test("Smart View: numerisch aussehender Text-Wert (jobTitle equals 4711) über UI", async () => {
  // Fixed in #26: the form keeps values of text fields as strings
  // (previously `jobTitle equals "4711"` was stored as the number 4711 and
  // never matched the string column).
  const name = `${PREFIX} SV Num`;
  await page.goto("/smart-views");
  await field("Name").getByRole("textbox").fill(name);
  await field("Feld").getByRole("textbox").fill("jobTitle");
  await choose(field("Operator").getByRole("combobox"), "equals");
  await field("Wert").getByRole("textbox").fill("4711");
  await page.getByRole("button", { name: "Smart View erstellen" }).click();
  await expect(page.getByText("Smart View erstellt.")).toBeVisible();
  await expect.poll(async () => (await db.smartView.findFirst({ where: { name } }))?.id).toBeTruthy();
  const view = await db.smartView.findFirst({ where: { name } });
  created.smartViewIds.add(view!.id);
  expect(view!.filterConfig).toEqual({ conditions: [{ field: "jobTitle", operator: "equals", value: "4711" }] });

  const results = await trpcQuery("smartView.getResults", view!.id);
  const ids = (results.data as { people: { id: string }[] }).people.map((p) => p.id);
  expect(ids).toContain(numPerson.id);
});

test("Smart View: entityType DEAL liefert gefilterte Deals", async () => {
  // Fixed in #26: getResults filters deals/companies for DEAL/COMPANY views.
  const dealId = await createDeal(`${PREFIX} SV-Deal`, 10);
  const otherDealId = await createDeal(`${PREFIX} SV-Other`, 10);
  const res = await trpcMutation("smartView.create", {
    name: `${PREFIX} SV Deals`,
    entityType: "DEAL",
    filterConfig: { conditions: [{ field: "title", operator: "contains", value: `${PREFIX} SV-Deal` }] },
  });
  expect(res.status).toBe(200);
  const id = (res.data as { id: string }).id;
  created.smartViewIds.add(id);
  const results = await trpcQuery("smartView.getResults", id);
  expect(results.status).toBe(200);
  const data = results.data as { deals: { id: string }[]; people: unknown[]; companies: unknown[] };
  expect(data.deals.map((d) => d.id)).toEqual([dealId]);
  expect(data.deals.map((d) => d.id)).not.toContain(otherDealId);
  expect(data.people).toEqual([]);
  expect(data.companies).toEqual([]);

  // Power-Dialer lists only make sense for people.
  const dialer = await trpcMutation("smartView.create", {
    name: `${PREFIX} SV Deals Dialer`,
    entityType: "DEAL",
    filterConfig: { conditions: [] },
    isPowerDialerList: true,
  });
  if (dialer.status === 200) created.smartViewIds.add((dialer.data as { id: string }).id);
  expect(dialer.status).toBe(400);
});

test("Smart View: unbekannte ID → 404 statt 500", async () => {
  // Fixed in #26: P2025 from findUniqueOrThrow is mapped to NOT_FOUND.
  const res = await trpcQuery("smartView.getResults", `${PREFIX}-missing`);
  expect(res.status).toBe(404);
  expect(res.error?.data?.code).toBe("NOT_FOUND");
});

test("Smart View: löschen", async () => {
  note("missing-feature", "Keine Löschfunktion für Smart Views (weder UI noch tRPC). Aufräumen per Prisma in afterAll.");
  const res = await trpcMutation("smartView.delete", { id: [...created.smartViewIds][0] });
  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// 3. Workflows
// ---------------------------------------------------------------------------

test("Workflow: anlegen über UI (assignTask + createRecord + sendWebhook) → nach Reload persistiert", async () => {
  await page.goto("/workflows");
  await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
  await field("Name").getByRole("textbox").fill(workflow.name);

  // Condition 1 is pre-filled: stage equals CLOSED_WON. Add title contains
  // <prefix> so this active workflow can only ever match QA deals.
  const condRows = page.locator('div[class*="grid-cols-[1fr_160px_1fr_auto]"]');
  await expect(condRows.nth(0).getByPlaceholder("Feld (z. B. stage)")).toHaveValue("stage");
  await page.getByRole("button", { name: "Bedingung hinzufügen" }).click();
  await condRows.nth(1).getByPlaceholder("Feld (z. B. stage)").fill("title");
  await choose(condRows.nth(1).getByRole("combobox"), "contains");
  await condRows.nth(1).getByPlaceholder("Wert").fill(`${PREFIX} WF-`);

  const actionRows = page.locator('div[class*="grid-cols-[180px_1fr_auto]"]');
  await actionRows
    .nth(0)
    .getByRole("textbox")
    .fill(JSON.stringify({ title: workflow.taskTitle, assignedToId: qaUserId }));
  await page.getByRole("button", { name: "Aktion hinzufügen" }).click();
  await choose(actionRows.nth(1).getByRole("combobox"), "createRecord");
  await actionRows.nth(1).getByRole("textbox").fill('{"model":"OnboardingProject"}');
  await page.getByRole("button", { name: "Aktion hinzufügen" }).click();
  await choose(actionRows.nth(2).getByRole("combobox"), "sendWebhook");
  await actionRows.nth(2).getByRole("textbox").fill(JSON.stringify({ url: WF_WEBHOOK_URL }));

  await page.getByRole("button", { name: "Workflow erstellen" }).click();
  await expect(page.getByText("Workflow erstellt.")).toBeVisible();

  const row = await db.workflowDefinition.findFirst({ where: { name: workflow.name } });
  expect(row).not.toBeNull();
  workflow.id = row!.id;
  created.workflowIds.add(workflow.id);
  expect(row!.isActive).toBe(true);
  expect(row!.triggerEntity).toBe("DEAL");
  expect(row!.triggerEvent).toBe("STATUS_CHANGED");
  expect(row!.conditions).toEqual([
    { field: "stage", operator: "equals", value: "CLOSED_WON" },
    { field: "title", operator: "contains", value: `${PREFIX} WF-` },
  ]);
  expect(row!.actions).toEqual([
    { type: "assignTask", config: { title: workflow.taskTitle, assignedToId: qaUserId } },
    { type: "createRecord", config: { model: "OnboardingProject" } },
    { type: "sendWebhook", config: { url: WF_WEBHOOK_URL } },
  ]);

  await page.reload();
  const c = card(workflow.name);
  await expect(c).toContainText("DEAL · STATUS_CHANGED");
  await expect(c).toContainText("2 Bedingung(en)");
  await expect(c).toContainText("3 Aktion(en)");
  await expect(c.getByRole("switch")).toBeChecked();
});

test("Workflow: QA-Deal → CLOSED_WON erzeugt Task, Onboarding-Projekt und Webhook-POST", async () => {
  wfDeal.id = await createDeal(wfDeal.title, 1000, { personId: lead.id });

  // Not matching (stage CLOSED_LOST) → nothing happens.
  const lost = await setStage(wfDeal.id, "CLOSED_LOST");
  expect(lost.status).toBe(200);
  expect(await db.task.count({ where: { relatedEntityId: wfDeal.id } })).toBe(0);
  expect(webhookLines("/qa-wf", wfDeal.id)).toHaveLength(0);

  const won = await setStage(wfDeal.id, "CLOSED_WON");
  expect(won.status, won.error?.message).toBe(200);

  const tasks = await db.task.findMany({ where: { relatedEntityType: "DEAL", relatedEntityId: wfDeal.id } });
  tasks.forEach((t) => created.taskIds.add(t.id));
  expect(tasks.map((t) => [t.title, t.assignedToId])).toEqual([[workflow.taskTitle, qaUserId]]);

  const projects = await db.onboardingProject.findMany({ where: { dealId: wfDeal.id } });
  expect(projects.map((p) => p.name)).toEqual([`Onboarding: ${wfDeal.title}`]);

  await expect.poll(() => webhookLines("/qa-wf", wfDeal.id).length).toBe(1);
  const line = webhookLines("/qa-wf", wfDeal.id)[0];
  const payload = JSON.parse(line.slice(line.indexOf("{")));
  expect(payload.entity).toBe("DEAL");
  expect(payload.entityId).toBe(wfDeal.id);
  expect(payload.after.title).toBe(wfDeal.title);
  expect(payload.after.stage).toBe("CLOSED_WON");

  note(
    "missing-feature",
    "createRecord unterstützt nur model=OnboardingProject (andere Modelle: nur console.warn). Nur DEAL/STATUS_CHANGED wird je ausgelöst — PERSON/COMPANY-Trigger sind in der UI wählbar, feuern aber nie."
  );
});

test("Workflow: deaktivieren über UI-Switch → feuert nicht mehr", async () => {
  await page.goto("/workflows");
  await card(workflow.name).getByRole("switch").click();
  await expect.poll(async () => (await db.workflowDefinition.findUnique({ where: { id: workflow.id } }))?.isActive).toBe(false);
  await page.reload();
  await expect(card(workflow.name).getByRole("switch")).not.toBeChecked();

  for (const stage of ["NEGOTIATION", "CLOSED_WON"] as const) {
    expect((await setStage(wfDeal.id, stage)).status).toBe(200);
  }
  expect(await db.task.count({ where: { relatedEntityId: wfDeal.id } })).toBe(1);
  expect(await db.onboardingProject.count({ where: { dealId: wfDeal.id } })).toBe(1);
  expect(webhookLines("/qa-wf", wfDeal.id)).toHaveLength(1);
  note("missing-feature", "Workflows: kein Bearbeiten, kein Löschen (weder UI noch tRPC). Nur toggleActive. Aufräumen per Prisma in afterAll.");
  expect((await trpcMutation("workflow.delete", { id: workflow.id })).status).toBe(404);
});

test("Workflow: fehlschlagende Aktion bricht Deal-Update nicht inkonsistent ab (ERP-Export erfolgt)", async () => {
  // Was BUG (P1): deal.update writes the new stage first, then runs workflows and
  // only afterwards the ERP export — without a transaction or per-action
  // error isolation. A failing action (here assignTask with an unknown
  // assignedToId → FK violation) makes the request fail with HTTP 500 while
  // the deal is already persisted as CLOSED_WON, and the ERP export is
  // skipped entirely: a won deal never reaches the ERP. Fixed in #23: each
  // action is isolated in the engine and the ERP export runs independently.
  const res = await trpcMutation("workflow.create", {
    name: `${PREFIX} WF Fehler`,
    triggerEntity: "DEAL",
    triggerEvent: "STATUS_CHANGED",
    conditions: [{ field: "title", operator: "contains", value: `${PREFIX} WF-Fehler` }],
    actions: [{ type: "assignTask", config: { title: `${PREFIX} nie`, assignedToId: `${PREFIX}-no-such-user` } }],
  });
  expect(res.status).toBe(200);
  const wfId = (res.data as { id: string }).id;
  created.workflowIds.add(wfId);

  try {
    const dealId = await createDeal(`${PREFIX} WF-Fehler Deal`, 10);
    const won = await setStage(dealId, "CLOSED_WON");
    const stored = await db.deal.findUnique({ where: { id: dealId } });
    const logs = await db.erpExportLog.count({ where: { dealId } });
    note("wf-error", `status=${won.status} storedStage=${stored?.stage} erpLogs=${logs}`);
    expect(won.status).toBe(200);
    expect(logs).toBe(1);
  } finally {
    expect((await trpcMutation("workflow.toggleActive", { id: wfId, isActive: false })).status).toBe(200);
  }
});

test("Workflow: sendWebhook-URL wird validiert (keine internen Ziele / SSRF)", async () => {
  // Fixed in #22: sendWebhook URLs are validated on create (scheme, no
  // credentials, no loopback/private/link-local targets unless listed in
  // WEBHOOK_ALLOWED_HOSTS) and again at runtime after DNS resolution.
  // Created INACTIVE with an impossible condition; it never fires.
  const res = await trpcMutation("workflow.create", {
    name: `${PREFIX} WF SSRF-Probe`,
    triggerEntity: "DEAL",
    triggerEvent: "STATUS_CHANGED",
    conditions: [{ field: "title", operator: "equals", value: `${PREFIX}-never` }],
    actions: [{ type: "sendWebhook", config: { url: "http://127.0.0.1:5432/" } }],
    isActive: false,
  });
  if (res.status === 200) created.workflowIds.add((res.data as { id: string }).id);
  expect(res.status).toBe(400);
});

test("Workflow: unbekannter Aktionstyp wird beim Anlegen abgelehnt", async () => {
  // Fixed in #27: action types are restricted to the actionRegistry (unknown
  // types used to be stored and silently skipped at runtime), and each
  // type's config is validated.
  const res = await trpcMutation("workflow.create", {
    name: `${PREFIX} WF Unbekannt`,
    triggerEntity: "DEAL",
    triggerEvent: "STATUS_CHANGED",
    conditions: [{ field: "title", operator: "equals", value: `${PREFIX}-never` }],
    actions: [{ type: "qaUnknownAction", config: {} }],
    isActive: false,
  });
  if (res.status === 200) created.workflowIds.add((res.data as { id: string }).id);
  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// 4. Datenmodell: Custom Fields + Validierungsregeln
// ---------------------------------------------------------------------------

test("Custom Fields: alle 6 Typen über /settings/data-model anlegen → in Tabelle", async () => {
  await page.goto("/settings/data-model");
  await expect(page.getByRole("heading", { name: "Datenmodell", level: 1 })).toBeVisible();
  for (const type of CF_TYPES) {
    await page.getByPlaceholder("z. B. decisionMaker").fill(cfKey(type));
    await page.getByPlaceholder("z. B. Entscheider").fill(CF_LABELS[type]);
    await choose(field("Typ").getByRole("combobox"), type);
    await choose(field("Gilt für").getByRole("combobox"), "PERSON");
    await page.getByRole("button", { name: "Feld erstellen" }).click();
    const row = page.getByRole("row").filter({ hasText: cfKey(type) });
    await expect(row).toBeVisible();
    await expect(row).toContainText(CF_LABELS[type]);
    await expect(row).toContainText(type);
    await expect(row).toContainText("PERSON");
  }
  const defs = await db.customFieldDefinition.findMany({ where: { fieldKey: { startsWith: CF_PREFIX } } });
  expect(defs).toHaveLength(6);
  for (const d of defs) {
    created.customFieldIds.add(d.id);
    cfIds[d.type as CfType] = d.id;
  }
  note(
    "missing-feature",
    "Datenmodell-UI: kein Bearbeiten/Löschen von Feldern, keine Eingabe für formulaExpression (FORMULA) oder Ziel-Entität (RELATION config)."
  );
});

test("Custom Fields: Werte aller Typen auf /contacts/[id] setzen → nach Reload persistiert", async () => {
  await page.goto(`/contacts/${lead.id}`);
  const panel = page.locator('[data-slot="card"]').filter({ hasText: "Benutzerdefinierte Felder" });
  const input = (type: CfType) => field(CF_LABELS[type], panel).locator("input");

  const values: Record<Exclude<CfType, "BOOLEAN">, string> = {
    TEXT: `${PREFIX} Textwert`,
    NUMBER: "42.5",
    DATE: "2026-12-24",
    RELATION: svAlpha.id,
    FORMULA: "manuell",
  };
  for (const [type, value] of Object.entries(values) as [CfType, string][]) {
    await input(type).fill(value);
    await input(type).blur();
    await expect
      .poll(async () => db.customFieldValue.count({ where: { fieldDefinitionId: cfIds[type], entityId: lead.id } }))
      .toBe(1);
  }
  await panel
    .locator("div.flex.items-center.justify-between")
    .filter({ has: page.getByText(CF_LABELS.BOOLEAN, { exact: true }) })
    .getByRole("switch")
    .click();
  await expect
    .poll(async () => (await db.customFieldValue.findFirst({ where: { fieldDefinitionId: cfIds.BOOLEAN, entityId: lead.id } }))?.valueBoolean)
    .toBe(true);

  await page.reload();
  await expect(input("TEXT")).toHaveValue(values.TEXT);
  await expect(input("NUMBER")).toHaveValue("42.5");
  await expect(input("DATE")).toHaveValue("2026-12-24");
  await expect(input("RELATION")).toHaveValue(svAlpha.id);
  await expect(
    panel
      .locator("div.flex.items-center.justify-between")
      .filter({ has: page.getByText(CF_LABELS.BOOLEAN, { exact: true }) })
      .getByRole("switch")
  ).toBeChecked();

  const res = await trpcQuery("customField.getValuesForEntity", { entityType: "PERSON", entityId: lead.id });
  type Row = { definition: { id: string }; value: Record<string, unknown> | null };
  const byId = new Map((res.data as Row[]).map((r) => [r.definition.id, r.value]));
  expect(byId.get(cfIds.TEXT)?.valueText).toBe(values.TEXT);
  expect(byId.get(cfIds.NUMBER)?.valueNumber).toBe(42.5);
  expect(String(byId.get(cfIds.DATE)?.valueDate)).toMatch(/^2026-12-24T00:00:00/);
  expect(byId.get(cfIds.BOOLEAN)?.valueBoolean).toBe(true);
  expect(byId.get(cfIds.RELATION)?.valueText).toBe(svAlpha.id);
  note(
    "missing-feature",
    "RELATION wird als freier Text in valueText gespeichert (kein Picker, keine Existenzprüfung, valueJson ungenutzt); FORMULA ist frei editierbar und wird nie berechnet (Formel-Engine fehlt)."
  );
});

test("Custom Fields: ungültiger fieldKey → 400 mit verständlicher Meldung (tRPC)", async () => {
  const res = await trpcMutation("customField.createDefinition", {
    fieldKey: "1-ungültig",
    label: `${PREFIX} ungültig`,
    type: "TEXT",
    appliesToEntity: "PERSON",
  });
  expect(res.status).toBe(400);
  expect(res.error?.message).toContain("fieldKey muss mit einem Buchstaben beginnen");
});

test("Custom Fields: ungültiger fieldKey in der UI → lesbare Meldung statt Zod-JSON", async () => {
  // Fixed in #25: the toast used to show err.message verbatim, i.e. the raw
  // JSON-serialized Zod issue array ('[{"origin":"string",…}]').
  await page.goto("/settings/data-model");
  await page.getByPlaceholder("z. B. decisionMaker").fill("1-ungültig");
  await page.getByPlaceholder("z. B. Entscheider").fill(`${PREFIX} ungültig`);
  await page.getByRole("button", { name: "Feld erstellen" }).click();
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "fieldKey muss" }).first();
  await expect(toast).toBeVisible();
  await expect(toast).not.toContainText('"code"');
  await expect(toast).toContainText("fieldKey muss mit einem Buchstaben beginnen und darf nur Buchstaben, Zahlen und _ enthalten.");
  await expect(toast).not.toContainText("[");
});

test("Custom Fields: doppelter fieldKey → 409/400 statt 500", async () => {
  // Fixed in #28: @@unique([fieldKey, appliesToEntity, customObjectId])
  // never fires for built-in entities (customObjectId NULL → distinct in
  // Postgres), so the duplicate was accepted. Now checked in code → 409.
  const res = await trpcMutation("customField.createDefinition", {
    fieldKey: cfKey("TEXT"),
    label: `${PREFIX} CF Text Duplikat`,
    type: "TEXT",
    appliesToEntity: "PERSON",
  });
  if (res.status === 200) created.customFieldIds.add((res.data as { id: string }).id);
  note("cf-duplicate", `status=${res.status}`);
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(res.status).toBeLessThan(500);
});

test("Custom Fields: BOOLEAN-Wert \"false\" (String) wird als false gespeichert", async () => {
  // Fixed in #28: upsertValue used Boolean(input.value) — the string
  // "false" (and "0") became true.
  const res = await trpcMutation("customField.upsertValue", {
    fieldDefinitionId: cfIds.BOOLEAN,
    entityType: "PERSON",
    entityId: svBeta.id,
    value: "false",
  });
  expect(res.status).toBe(200);
  const row = await db.customFieldValue.findFirst({ where: { fieldDefinitionId: cfIds.BOOLEAN, entityId: svBeta.id } });
  expect(row?.valueBoolean).toBe(false);
});

test("Custom Fields: NUMBER mit Nicht-Zahl → 400", async () => {
  // Fixed in #28: upsertValue used Number(input.value) without validation —
  // "abc" became NaN.
  const res = await trpcMutation("customField.upsertValue", {
    fieldDefinitionId: cfIds.NUMBER,
    entityType: "PERSON",
    entityId: svBeta.id,
    value: "abc",
  });
  note("cf-number", `status=${res.status}`);
  expect(res.status).toBe(400);
});

test("Custom Fields: DATE mit ungültigem Datum → 400 statt 500", async () => {
  // Fixed in #28: new Date("kein-datum") → Invalid Date → Prisma threw → 500.
  const res = await trpcMutation("customField.upsertValue", {
    fieldDefinitionId: cfIds.DATE,
    entityType: "PERSON",
    entityId: svBeta.id,
    value: "kein-datum",
  });
  note("cf-date", `status=${res.status}`);
  expect(res.status).toBe(400);
});

test("Validierungsregel PERSON (requiresField jobTitle): API + UI zeigen errorMessage", async () => {
  note("missing-feature", "Validierungsregeln: keine UI (weder Anlegen, Liste, Aktivieren/Deaktivieren noch Löschen); tRPC hat nur list/create.");
  const errorMessage = "Für QA-Validierungskontakte muss die Position (jobTitle) angegeben werden.";
  const res = await trpcMutation("validationRule.create", {
    entityType: "PERSON",
    description: `${PREFIX} Regel Jobtitel`,
    ruleExpression: [{ field: "firstName", operator: "contains", value: `${PREFIX}-VR` }],
    requiresField: "jobTitle",
    errorMessage,
  });
  expect(res.status, res.error?.message).toBe(200);
  const ruleId = (res.data as { id: string }).id;
  created.validationRuleIds.add(ruleId);

  try {
    const bad = await trpcMutation("person.create", { firstName: `${PREFIX}-VR`, lastName: "Regel" });
    expect(bad.status).toBe(400);
    expect(bad.error?.message).toBe(errorMessage);

    // UI: the "Neuer Kontakt" dialog has no jobTitle field → rule message as toast.
    await page.goto("/contacts");
    await page.getByRole("button", { name: "Neuer Kontakt" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").nth(0).fill(`${PREFIX}-VR-UI`);
    await dialog.getByRole("textbox").nth(1).fill("Regel");
    await dialog.getByRole("button", { name: "Erstellen" }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: errorMessage })).toBeVisible();
    await expect(dialog).toBeVisible();
    expect(await db.person.count({ where: { firstName: `${PREFIX}-VR-UI` } })).toBe(0);
    await page.keyboard.press("Escape");

    const ok = await trpcMutation("person.create", {
      firstName: `${PREFIX}-VR`,
      lastName: "Regel",
      jobTitle: "QA-Tester",
      email: `qa+${rand()}@example.com`,
    });
    expect(ok.status, ok.error?.message).toBe(200);
    const pid = (ok.data as { id: string }).id;
    created.personIds.add(pid);

    const clear = await trpcMutation("person.update", { id: pid, jobTitle: "" });
    expect(clear.status).toBe(400);
    expect(clear.error?.message).toBe(errorMessage);
    expect((await db.person.findUnique({ where: { id: pid } }))?.jobTitle).toBe("QA-Tester");
  } finally {
    // No toggle/delete API: deactivate our own rule directly so it cannot
    // affect later steps.
    await db.validationRule.update({ where: { id: ruleId }, data: { isActive: false } });
  }
});

test("Validierungsregel DEAL ohne requiresField: Update über Grenzwert wird blockiert", async () => {
  const errorMessage = "QA: Deals dieses Typs dürfen 1.000 € nicht überschreiten.";
  const res = await trpcMutation("validationRule.create", {
    entityType: "DEAL",
    description: `${PREFIX} Regel Deal-Limit`,
    ruleExpression: [
      { field: "title", operator: "contains", value: `${PREFIX} VR-Deal` },
      { field: "amount", operator: "greaterThan", value: 1000 },
    ],
    errorMessage,
  });
  expect(res.status, res.error?.message).toBe(200);
  const ruleId = (res.data as { id: string }).id;
  created.validationRuleIds.add(ruleId);
  try {
    const dealId = await createDeal(`${PREFIX} VR-Deal`, 500);
    const up = await trpcMutation("deal.update", { id: dealId, amount: 2000 });
    expect(up.status).toBe(400);
    expect(up.error?.message).toBe(errorMessage);
    expect((await db.deal.findUnique({ where: { id: dealId } }))?.amount).toBe(500);

    const create = await trpcMutation("deal.create", { title: `${PREFIX} VR-Deal gross`, amount: 1500 });
    expect(create.status).toBe(400);
    expect(create.error?.message).toBe(errorMessage);

    // UI: the deals dialog surfaces the same message.
    await page.goto("/deals");
    await page.getByRole("button", { name: "Neuer Deal" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill(`${PREFIX} VR-Deal UI`);
    await dialog.getByRole("spinbutton").fill("1500");
    await dialog.getByRole("button", { name: "Erstellen" }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: errorMessage })).toBeVisible();
    expect(await db.deal.count({ where: { title: `${PREFIX} VR-Deal UI` } })).toBe(0);
    await page.keyboard.press("Escape");
  } finally {
    await db.validationRule.update({ where: { id: ruleId }, data: { isActive: false } });
  }
});

test("Validierungsregel PERSON mit Custom Field als requiresField ist erfüllbar", async () => {
  // Fixed in #29: person.create/update validated only core columns —
  // unlike deal.ts they neither accepted `customFields` nor loaded persisted
  // CustomFieldValues, so a PERSON rule whose requiresField is a custom field
  // could never be satisfied. Now shared with deal.ts (and company.ts).
  const pid = await createPerson({ firstName: `${PREFIX}-VRCF`, lastName: "Regel" });
  const set = await trpcMutation("customField.upsertValue", {
    fieldDefinitionId: cfIds.TEXT,
    entityType: "PERSON",
    entityId: pid,
    value: "gesetzt",
  });
  expect(set.status).toBe(200);

  const res = await trpcMutation("validationRule.create", {
    entityType: "PERSON",
    description: `${PREFIX} Regel CF`,
    ruleExpression: [{ field: "firstName", operator: "contains", value: `${PREFIX}-VRCF` }],
    requiresField: cfKey("TEXT"),
    errorMessage: "QA: Custom-Text-Feld ist Pflicht.",
  });
  expect(res.status).toBe(200);
  const ruleId = (res.data as { id: string }).id;
  created.validationRuleIds.add(ruleId);
  try {
    const up = await trpcMutation("person.update", { id: pid, jobTitle: "egal" });
    expect(up.status, up.error?.message).toBe(200);
  } finally {
    await db.validationRule.update({ where: { id: ruleId }, data: { isActive: false } });
  }
});

// ---------------------------------------------------------------------------
// 6. Dokumente
// ---------------------------------------------------------------------------

test("Dokument: an QA-Person anhängen (tRPC) → listForEntity", async () => {
  note("missing-feature", "Dokumente: keine UI (kein Upload, keine Liste auf /contacts/[id]), kein echter Upload (nur externe URL), kein Löschen.");
  const res = await trpcMutation("document.create", {
    filename: `${PREFIX} Angebot.pdf`,
    externalUrl: "https://example.com/qa-a2/angebot.pdf",
    entityType: "PERSON",
    entityId: lead.id,
  });
  expect(res.status, res.error?.message).toBe(200);
  const doc = res.data as { id: string; uploadedById: string };
  created.documentIds.add(doc.id);
  expect(doc.uploadedById).toBe(qaUserId);

  const list = await trpcQuery("document.listForEntity", { entityType: "PERSON", entityId: lead.id });
  expect((list.data as { filename: string }[]).map((d) => d.filename)).toEqual([`${PREFIX} Angebot.pdf`]);

  const invalid = await trpcMutation("document.create", {
    filename: `${PREFIX} kaputt.pdf`,
    externalUrl: "kein link",
    entityType: "PERSON",
    entityId: lead.id,
  });
  expect(invalid.status).toBe(400);

  expect((await trpcMutation("document.delete", { id: doc.id })).status).toBe(404);
});

test("Dokument: javascript:-URL wird abgelehnt", async () => {
  // Fixed in #32 (latent XSS): externalUrl used z.string().url(), which
  // accepts any scheme — "javascript:alert(1)" was stored. Only http(s) now.
  const res = await trpcMutation("document.create", {
    filename: `${PREFIX} xss.pdf`,
    externalUrl: "javascript:alert(document.cookie)",
    entityType: "PERSON",
    entityId: lead.id,
  });
  if (res.status === 200) created.documentIds.add((res.data as { id: string }).id);
  expect(res.status).toBe(400);
});

test("Dokument: unbekannte Ziel-Entität wird abgelehnt", async () => {
  // Fixed in #32: document.create did not check that entityId exists →
  // orphaned documents (polymorphic link, no FK — integrity is enforced in
  // the service layer per schema.prisma).
  const res = await trpcMutation("document.create", {
    filename: `${PREFIX} verwaist.pdf`,
    externalUrl: "https://example.com/qa-a2/verwaist.pdf",
    entityType: "DEAL",
    entityId: `${PREFIX}-missing-deal`,
  });
  if (res.status === 200) created.documentIds.add((res.data as { id: string }).id);
  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// 7. ERP-Export
// ---------------------------------------------------------------------------

test("ERP: QA-Deal über Kanban auf CLOSED_WON → ErpExportLog SENT + Payload an /erp", async () => {
  erpDeal.id = await createDeal(erpDeal.title, erpDeal.amount, { personId: lead.id });
  const note1 = await createActivity("NOTE", "DEAL", erpDeal.id, { text: `${PREFIX} Deal-Notiz` });
  expect(note1.status).toBe(200);
  const events = await trpcQuery("activityEvent.listForEntity", { entityType: "DEAL", entityId: erpDeal.id });
  expect((events.data as unknown[]).length).toBe(1);
  note("missing-feature", "Deal-Timeline (activityEvent für DEAL) hat keine UI.");

  await page.goto("/deals");
  await expect(kanbanColumn("LEAD")).toBeVisible();
  await dealCard(erpDeal.title).getByRole("combobox").click();
  await page.getByRole("option", { name: STAGE_LABELS.CLOSED_WON, exact: true }).click();
  await expect(kanbanColumn("CLOSED_WON").locator('[data-slot="card"]').filter({ hasText: erpDeal.title })).toBeVisible();
  await expect.poll(async () => db.erpExportLog.count({ where: { dealId: erpDeal.id } })).toBe(1);

  const deal = await db.deal.findUnique({ where: { id: erpDeal.id } });
  const log = await db.erpExportLog.findFirst({ where: { dealId: erpDeal.id } });
  expect(log?.status).toBe("SENT");
  expect(log?.responseStatus).toBe(200);
  expect(log?.webhookUrl).toBe("http://127.0.0.1:4999/erp");
  expect(log?.sentAt).not.toBeNull();
  expect(log?.payloadJson).toEqual({
    dealId: erpDeal.id,
    title: erpDeal.title,
    amount: erpDeal.amount,
    stage: "CLOSED_WON",
    companyId: null,
    personId: lead.id,
    closedAt: deal!.closedAt!.toISOString(),
  });

  await expect.poll(() => webhookLines("/erp", `"dealId":"${erpDeal.id}"`).length).toBe(1);
  const line = webhookLines("/erp", `"dealId":"${erpDeal.id}"`)[0];
  expect(JSON.parse(line.slice(line.indexOf("{")))).toEqual(log!.payloadJson);

  await page.reload();
  await expect(kanbanColumn("CLOSED_WON").locator('[data-slot="card"]').filter({ hasText: erpDeal.title })).toBeVisible();
});

test("ERP (Unit, Fake-DB): ohne ERP_WEBHOOK_URL Log FAILED „nicht konfiguriert“, kein HTTP; Fehlerfälle → FAILED", async () => {
  // Pure unit check of src/server/erp/exportDeal.ts — no live DB, no server.
  const calls: { op: string; data: Record<string, unknown> }[] = [];
  const fakeDb = {
    erpExportLog: {
      // No earlier SENT/in-flight export for this deal (idempotency check, #9).
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        calls.push({ op: "create", data });
        return { id: "log-1" };
      },
      update: async ({ data }: { data: Record<string, unknown> }) => {
        calls.push({ op: "update", data });
        return { id: "log-1" };
      },
    },
  } as unknown as PrismaClientType;
  const deal = {
    id: "deal-unit",
    title: `${PREFIX} Unit`,
    amount: 1,
    stage: "CLOSED_WON",
    companyId: null,
    personId: null,
    closedAt: new Date("2026-12-08T10:00:00Z"),
  } as unknown as Deal;

  const savedUrl = process.env.ERP_WEBHOOK_URL;
  const savedFetch = globalThis.fetch;
  const fetched: string[] = [];
  try {
    // 1) no URL configured
    delete process.env.ERP_WEBHOOK_URL;
    globalThis.fetch = (async (url: string) => {
      fetched.push(url);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    await exportDealToErp(fakeDb, deal);
    expect(fetched).toEqual([]);
    expect(calls).toEqual([
      {
        op: "create",
        // Fixed in #35: not PENDING ("waiting") but FAILED without send
        // attempt → retried on the next CLOSED_WON once the URL is set.
        data: expect.objectContaining({ dealId: "deal-unit", webhookUrl: null, status: "FAILED" }),
      },
    ]);
    expect(
      describeErpExportLog({ status: "FAILED", webhookUrl: null, sentAt: null, responseStatus: null })
    ).toBe("Fehlgeschlagen: ERP_WEBHOOK_URL nicht konfiguriert");

    // 2) URL configured, receiver answers 500 → FAILED + responseStatus
    calls.length = 0;
    process.env.ERP_WEBHOOK_URL = "http://erp.invalid/unit";
    globalThis.fetch = (async (url: string) => {
      fetched.push(url);
      return new Response("err", { status: 500 });
    }) as typeof fetch;
    await exportDealToErp(fakeDb, deal);
    expect(calls[1]).toEqual({
      op: "update",
      data: expect.objectContaining({ status: "FAILED", responseStatus: 500 }),
    });

    // 3) network error → FAILED, no throw
    calls.length = 0;
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    await exportDealToErp(fakeDb, deal);
    expect(calls[1]).toEqual({ op: "update", data: expect.objectContaining({ status: "FAILED" }) });
  } finally {
    globalThis.fetch = savedFetch;
    if (savedUrl === undefined) delete process.env.ERP_WEBHOOK_URL;
    else process.env.ERP_WEBHOOK_URL = savedUrl;
  }
});

// ---------------------------------------------------------------------------
// Seiten: Ladezeit, Screenshots 1440/390, Konsole
// ---------------------------------------------------------------------------

for (const path of ["/sequences", "/smart-views", "/workflows", "/settings"]) {
  const slug = path.slice(1);
  test(`Seite ${path}: < 3 s, Überschrift, Screenshots 1440/390`, async () => {
    const results: Record<number, { status?: number; ms: number; overflow: number }> = {};
    for (const width of [1440, 390]) {
      const ctx = await context.browser()!.newContext({
        baseURL: test.info().project.use.baseURL,
        viewport: { width, height: width === 390 ? 844 : 900 },
        storageState: await context.storageState(),
      });
      try {
        const p = await ctx.newPage();
        track(p);
        const start = Date.now();
        const res = await p.goto(path);
        await expect(p.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await p.waitForLoadState("networkidle");
        const ms = Date.now() - start;
        const overflow = await p.evaluate(() => document.documentElement.scrollWidth);
        await p.screenshot({ path: `/tmp/qa-a2-${slug}-${width}.png`, fullPage: true });
        if (path === "/settings") {
          // Fixed in #33: /settings is an overview linking every settings page.
          await expect(p.getByRole("heading", { name: "Einstellungen", level: 1 })).toBeVisible();
          for (const href of ["/settings/data-model", "/settings/integrations"]) {
            await expect(p.locator(`main a[href="${href}"]`)).toBeVisible();
          }
          await p.locator('main a[href="/settings/data-model"]').click();
          await expect(p).toHaveURL(/\/settings\/data-model$/);
          await expect(p.getByRole("heading", { name: "Datenmodell", level: 1 })).toBeVisible();
          await p.waitForLoadState("networkidle");
          await p.screenshot({ path: `/tmp/qa-a2-settings-data-model-${width}.png`, fullPage: true });
        }
        results[width] = { status: res?.status(), ms, overflow };
      } finally {
        await ctx.close();
      }
    }
    note("page", `${path}: ${JSON.stringify(results)}`);
    for (const width of [1440, 390]) {
      expect(results[width].status, `status ${path} @${width}`).toBeLessThan(400);
      expect(results[width].ms, `load ${path} @${width}`).toBeLessThan(3000);
      expect(results[width].overflow, `horizontal overflow ${path} @${width}`).toBeLessThanOrEqual(width + 1);
    }
  });
}

for (const path of ["/workflows", "/smart-views", "/sequences"]) {
  test(`Layout ${path} @390/1440: Formularfelder nicht abgeschnitten, kein horizontales Scrollen`, async () => {
    // #34: at 390 px the workflow condition/action rows kept their fixed
    // desktop columns, so fields were squeezed to a few px and cut off.
    for (const width of [390, 1440]) {
      const ctx = await context.browser()!.newContext({
        baseURL: test.info().project.use.baseURL,
        viewport: { width, height: width === 390 ? 844 : 900 },
        storageState: await context.storageState(),
      });
      try {
        const p = await ctx.newPage();
        track(p);
        await p.goto(path);
        await expect(p.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await p.waitForLoadState("networkidle");
        await p.screenshot({ path: `/tmp/qa-layout${path.replace("/", "-")}-${width}.png`, fullPage: true });

        const problems = await p.evaluate((viewport) => {
          const out: string[] = [];
          const label = (el: Element) =>
            `${el.tagName.toLowerCase()}[${el.getAttribute("placeholder") ?? el.getAttribute("data-slot") ?? (el.textContent ?? "").trim().slice(0, 20)}]`;
          const doc = document.documentElement;
          if (doc.scrollWidth > viewport + 1) out.push(`page scrollWidth ${doc.scrollWidth} > ${viewport}`);
          const controls = document.querySelectorAll(
            'main input:not([type=hidden]), main textarea, main [data-slot="select-trigger"], main button'
          );
          for (const el of controls) {
            const r = el.getBoundingClientRect();
            // Not rendered, or a visually hidden form input (base-ui Select).
            if (r.width <= 1 || r.height <= 1) continue;
            if (r.left < -1 || r.right > viewport + 1) out.push(`${label(el)} outside viewport (${r.left}–${r.right})`);
            const cardEl = el.closest('[data-slot="card"]');
            if (cardEl) {
              const c = cardEl.getBoundingClientRect();
              if (r.left < c.left - 1 || r.right > c.right + 1) out.push(`${label(el)} wider than its card`);
            }
            if (el.matches("input:not([type=number]), textarea") && r.width < 100) {
              out.push(`${label(el)} only ${Math.round(r.width)}px wide`);
            }
            if (el.matches("input, textarea") && el.scrollWidth > el.clientWidth + 1) {
              out.push(`${label(el)} text cut off (${el.scrollWidth} > ${el.clientWidth})`);
            }
          }
          for (const v of document.querySelectorAll('main [data-slot="select-value"]')) {
            if (v.scrollWidth > v.clientWidth + 1) out.push(`select value "${v.textContent}" cut off`);
          }
          for (const t of document.querySelectorAll('main [data-slot="card-title"]')) {
            const c = t.closest('[data-slot="card"]')!.getBoundingClientRect();
            const r = t.getBoundingClientRect();
            if (r.right > c.right + 1 || t.scrollWidth > t.clientWidth + 1) out.push(`card title "${t.textContent}" overflows`);
          }
          return out;
        }, width);
        expect(problems, `${path} @${width}`).toEqual([]);
      } finally {
        await ctx.close();
      }
    }
  });
}

test("keine Konsolenfehler, keine pageerrors, keine HTTP-5xx im Browser", async () => {
  expect(consoleErrors, "console errors").toEqual([]);
  expect(serverErrors, "HTTP 5xx").toEqual([]);
});
