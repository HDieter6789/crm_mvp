import fs from "node:fs";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { PrismaClient } from "@prisma/client";

// Live test area A2, deepened (complements a2-extended.spec.ts): workflow
// condition boundaries, several workflows on one deal, stage changes through
// the kanban UI incl. won → lost → won, sendWebhook SSRF variants via the
// UI, ERP export idempotency, smart view operators per field type, custom
// fields on all entities incl. XSS labels, validation rule boundaries,
// sequences, lead scoring edge cases and the A2 pages at 1440/390 px.
//
// Runs against BASE_URL backed by the LIVE database. Every record carries
// the per-run prefix QA-A2D-<ts> (or hangs off such a record) and is removed
// in afterAll, strictly by ID/prefix. Active QA workflows always carry the
// condition `title contains <PREFIX>` so they can never fire on real deals.

const TS = Date.now();
const PREFIX = `QA-A2D-${TS}`;
// fieldKey must match /^[a-zA-Z][a-zA-Z0-9_]*$/.
const CF_PREFIX = `qaA2D_${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);

// Local webhook catcher on 127.0.0.1:4999 (the only allowlisted target),
// logging `<iso> POST <path> <json>` lines.
const WEBHOOK_LOG = "/tmp/webhook-catcher.log";
const HOOK_A = `/qa-a2d-${TS}-a`;
const HOOK_B = `/qa-a2d-${TS}-b`;
const hookUrl = (path: string) => `http://127.0.0.1:4999${path}`;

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

const created = {
  personIds: new Set<string>(),
  companyIds: new Set<string>(),
  dealIds: new Set<string>(),
  sequenceIds: new Set<string>(),
  smartViewIds: new Set<string>(),
  workflowIds: new Set<string>(),
  customFieldIds: new Set<string>(),
  validationRuleIds: new Set<string>(),
  leadScoreRuleIds: new Set<string>(),
};

const consoleErrors: string[] = [];
const serverErrors: string[] = [];
const dialogs: string[] = [];

let context: BrowserContext;
let page: Page;
let api: APIRequestContext;
let qaUserId = "";

// Global configuration at start — must be identical after cleanup.
type ConfigSnapshot = Record<string, string[]>;
let configBefore: ConfigSnapshot;

async function configSnapshot(): Promise<ConfigSnapshot> {
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();
  return {
    activeWorkflows: ids(await db.workflowDefinition.findMany({ where: { isActive: true }, select: { id: true } })),
    activeValidationRules: ids(await db.validationRule.findMany({ where: { isActive: true }, select: { id: true } })),
    leadScoreRules: ids(await db.leadScoreRule.findMany({ select: { id: true } })),
    customFields: ids(await db.customFieldDefinition.findMany({ select: { id: true } })),
  };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function track(p: Page, errors = consoleErrors, fivexx = serverErrors) {
  p.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // Deliberate 4xx (validation tests) are asserted explicitly.
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(text)) return;
    errors.push(`${p.url()}: ${text}`);
  });
  p.on("pageerror", (err) => errors.push(`${p.url()}: pageerror ${err.message}`));
  p.on("response", (res) => {
    if (res.status() >= 500) fivexx.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });
  p.on("dialog", async (d) => {
    dialogs.push(`${p.url()}: ${d.type()} ${d.message()}`);
    await d.dismiss().catch(() => {});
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

function toast(text: string | RegExp) {
  return page.locator("[data-sonner-toast]").filter({ hasText: text }).first();
}

function kanbanColumn(stage: Stage) {
  return page
    .locator('div[class*="min-w-[220px]"]')
    .filter({ has: page.locator("h3", { hasText: new RegExp(`^${STAGE_LABELS[stage]}$`) }) });
}

/** Moves a deal through the kanban card's stage select (not tRPC). */
async function moveOnKanban(title: string, stage: Stage) {
  await page.goto("/deals");
  const card = page.locator('[data-slot="card"]').filter({ hasText: title });
  await card.getByRole("combobox").click();
  const response = page.waitForResponse(
    (r) => r.url().includes("/api/trpc/deal.update") && r.request().method() === "POST"
  );
  await page.getByRole("option", { name: STAGE_LABELS[stage], exact: true }).click();
  expect((await response).status(), `deal.update → ${stage}`).toBe(200);
  await expect(kanbanColumn(stage).locator('[data-slot="card"]').filter({ hasText: title })).toBeVisible();
}

function webhookPayloads(path: string, needle = ""): Record<string, unknown>[] {
  if (!fs.existsSync(WEBHOOK_LOG)) return [];
  return fs
    .readFileSync(WEBHOOK_LOG, "utf8")
    .split("\n")
    .filter((l) => l.includes(` POST ${path} `) && l.includes(needle))
    .map((l) => JSON.parse(l.slice(l.indexOf("{"))) as Record<string, unknown>);
}

async function createPerson(firstName: string, extra: Record<string, unknown> = {}) {
  const res = await trpcMutation("person.create", {
    firstName,
    lastName: "SVD",
    email: `qa+${rand()}@example.com`,
    ...extra,
  });
  expect(res.status, res.error?.message).toBe(200);
  const id = (res.data as { id: string }).id;
  created.personIds.add(id);
  return id;
}

async function createCompany(name: string) {
  const res = await trpcMutation("company.create", { name });
  expect(res.status, res.error?.message).toBe(200);
  const id = (res.data as { id: string }).id;
  created.companyIds.add(id);
  return id;
}

async function createDeal(title: string, amount: number, extra: Record<string, unknown> = {}) {
  const res = await trpcMutation("deal.create", { title, amount, ...extra });
  expect(res.status, res.error?.message).toBe(200);
  const id = (res.data as { id: string }).id;
  created.dealIds.add(id);
  return id;
}

async function rulePoints(type: string) {
  const rules = await db.leadScoreRule.findMany({ where: { isActive: true, eventType: type as never } });
  return rules.reduce((s, r) => s + r.points, 0);
}

type DraftCondition = { field: string; operator: string; value: string };
type DraftAction = { type: string; config: unknown };

/** Fills the /workflows form (structured, not drag & drop) and submits it. */
async function submitWorkflowForm(name: string, conditions: DraftCondition[], actions: DraftAction[]) {
  await page.goto("/workflows");
  await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
  await page.locator("#workflow-name").fill(name);
  // One condition and one action are pre-filled.
  for (const [i, c] of conditions.entries()) {
    if (i > 0) await page.getByRole("button", { name: "Bedingung hinzufügen" }).click();
    await page.getByLabel(`Bedingung ${i + 1}: Feld`).fill(c.field);
    await page.getByRole("combobox", { name: `Bedingung ${i + 1}: Operator` }).click();
    await page.getByRole("option", { name: c.operator, exact: true }).click();
    await page.getByLabel(`Bedingung ${i + 1}: Wert`).fill(c.value);
  }
  for (const [i, a] of actions.entries()) {
    if (i > 0) await page.getByRole("button", { name: "Aktion hinzufügen" }).click();
    await page.getByRole("combobox", { name: `Aktion ${i + 1}: Typ` }).click();
    await page.getByRole("option", { name: a.type, exact: true }).click();
    await page.getByLabel(`Aktion ${i + 1}: Config (JSON)`).fill(JSON.stringify(a.config));
  }
  await page.getByRole("button", { name: "Workflow erstellen" }).click();
}

async function workflowIdByName(name: string) {
  await expect.poll(async () => (await db.workflowDefinition.findFirst({ where: { name } }))?.id).toBeTruthy();
  const id = (await db.workflowDefinition.findFirst({ where: { name } }))!.id;
  created.workflowIds.add(id);
  return id;
}

async function smartViewResults(id: string) {
  const res = await trpcQuery("smartView.getResults", id);
  expect(res.status, res.error?.message).toBe(200);
  return res.data as { people: { id: string }[]; deals: { id: string }[] };
}

async function createSmartView(name: string, conditions: { field: string; operator: string; value: unknown }[]) {
  const res = await trpcMutation("smartView.create", { name, entityType: "PERSON", filterConfig: { conditions } });
  expect(res.status, res.error?.message).toBe(200);
  const id = (res.data as { id: string }).id;
  created.smartViewIds.add(id);
  return id;
}

// ---------------------------------------------------------------------------
// setup / teardown
// ---------------------------------------------------------------------------

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  configBefore = await configSnapshot();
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

  // Re-discover by prefix (UI-created records), then delete strictly by ID/prefix.
  const [people, companies, deals, sequences, views, workflows, fields, rules, scoreRules] = await Promise.all([
    db.person.findMany({ where: { firstName: { startsWith: PREFIX } }, select: { id: true } }),
    db.company.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.deal.findMany({ where: { title: { startsWith: PREFIX } }, select: { id: true } }),
    db.sequence.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.smartView.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.workflowDefinition.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } }),
    db.customFieldDefinition.findMany({
      where: { OR: [{ label: { startsWith: PREFIX } }, { fieldKey: { startsWith: CF_PREFIX } }] },
      select: { id: true },
    }),
    db.validationRule.findMany({ where: { description: { startsWith: PREFIX } }, select: { id: true } }),
    db.leadScoreRule.findMany({ where: { description: { startsWith: PREFIX } }, select: { id: true } }),
  ]);
  people.forEach((p) => created.personIds.add(p.id));
  companies.forEach((c) => created.companyIds.add(c.id));
  deals.forEach((d) => created.dealIds.add(d.id));
  sequences.forEach((s) => created.sequenceIds.add(s.id));
  views.forEach((v) => created.smartViewIds.add(v.id));
  workflows.forEach((w) => created.workflowIds.add(w.id));
  fields.forEach((f) => created.customFieldIds.add(f.id));
  rules.forEach((r) => created.validationRuleIds.add(r.id));
  scoreRules.forEach((r) => created.leadScoreRuleIds.add(r.id));

  const personIds = [...created.personIds];
  const companyIds = [...created.companyIds];
  const dealIds = [...created.dealIds];
  const sequenceIds = [...created.sequenceIds];
  const fieldIds = [...created.customFieldIds];
  const entityIds = [...personIds, ...companyIds, ...dealIds];

  const where = {
    tasks: {
      OR: [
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
    leadScoreRules: {
      OR: [{ id: { in: [...created.leadScoreRuleIds] } }, { description: { startsWith: PREFIX } }],
    },
    customFieldValues: { OR: [{ entityId: { in: entityIds } }, { fieldDefinitionId: { in: fieldIds } }] },
    customFields: {
      OR: [{ id: { in: fieldIds } }, { label: { startsWith: PREFIX } }, { fieldKey: { startsWith: CF_PREFIX } }],
    },
    documents: { OR: [{ entityId: { in: entityIds } }, { filename: { startsWith: PREFIX } }] },
    activityEvents: { entityId: { in: entityIds } },
    erpExportLogs: { dealId: { in: dealIds } },
    onboardingProjects: { dealId: { in: dealIds } },
    deals: { OR: [{ id: { in: dealIds } }, { title: { startsWith: PREFIX } }] },
    persons: { OR: [{ id: { in: personIds } }, { firstName: { startsWith: PREFIX } }] },
    companies: { OR: [{ id: { in: companyIds } }, { name: { startsWith: PREFIX } }] },
  };

  // Children before parents (FKs without cascade).
  await db.task.deleteMany({ where: where.tasks });
  await db.call.deleteMany({ where: where.calls });
  await db.sequenceEnrollment.deleteMany({ where: where.enrollments });
  await db.sequence.deleteMany({ where: where.sequences }); // steps cascade
  await db.smartView.deleteMany({ where: where.smartViews });
  await db.workflowDefinition.deleteMany({ where: where.workflows });
  await db.validationRule.deleteMany({ where: where.validationRules });
  await db.leadScoreRule.deleteMany({ where: where.leadScoreRules });
  await db.customFieldValue.deleteMany({ where: where.customFieldValues });
  await db.customFieldDefinition.deleteMany({ where: where.customFields });
  await db.document.deleteMany({ where: where.documents });
  await db.activityEvent.deleteMany({ where: where.activityEvents });
  await db.erpExportLog.deleteMany({ where: where.erpExportLogs });
  await db.onboardingProject.deleteMany({ where: where.onboardingProjects });
  await db.deal.deleteMany({ where: where.deals });
  await db.person.deleteMany({ where: where.persons });
  await db.company.deleteMany({ where: where.companies });

  const leftovers = {
    tasks: await db.task.count({ where: where.tasks }),
    calls: await db.call.count({ where: where.calls }),
    enrollments: await db.sequenceEnrollment.count({ where: where.enrollments }),
    sequences: await db.sequence.count({ where: where.sequences }),
    sequenceSteps: await db.sequenceStep.count({ where: { sequenceId: { in: sequenceIds } } }),
    smartViews: await db.smartView.count({ where: where.smartViews }),
    workflows: await db.workflowDefinition.count({ where: where.workflows }),
    validationRules: await db.validationRule.count({ where: where.validationRules }),
    leadScoreRules: await db.leadScoreRule.count({ where: where.leadScoreRules }),
    customFieldValues: await db.customFieldValue.count({ where: where.customFieldValues }),
    customFields: await db.customFieldDefinition.count({ where: where.customFields }),
    documents: await db.document.count({ where: where.documents }),
    activityEvents: await db.activityEvent.count({ where: where.activityEvents }),
    erpExportLogs: await db.erpExportLog.count({ where: where.erpExportLogs }),
    onboardingProjects: await db.onboardingProject.count({ where: where.onboardingProjects }),
    deals: await db.deal.count({ where: where.deals }),
    persons: await db.person.count({ where: where.persons }),
    companies: await db.company.count({ where: where.companies }),
  };
  const configAfter = configBefore ? await configSnapshot() : undefined;
  await db.$disconnect();

  console.log(
    `[a2-deep-cleanup] ${PREFIX}: deleted persons=${personIds.length} companies=${companyIds.length} ` +
      `deals=${dealIds.length} sequences=${sequenceIds.length} smartViews=${created.smartViewIds.size} ` +
      `workflows=${created.workflowIds.size} customFields=${fieldIds.length} ` +
      `validationRules=${created.validationRuleIds.size} leadScoreRules=${created.leadScoreRuleIds.size}; ` +
      `leftovers=${JSON.stringify(leftovers)}`
  );
  expect(Object.values(leftovers).every((n) => n === 0), JSON.stringify(leftovers)).toBe(true);
  if (configBefore) expect(configAfter, "global configuration restored").toEqual(configBefore);
});

// ---------------------------------------------------------------------------
// 1. Workflows: boundaries, several workflows, kanban, won → lost → won
// ---------------------------------------------------------------------------

const wfA = { id: "", name: `${PREFIX} WF-A Großdeal`, task: `${PREFIX} WFA-Task` };
const wfB = { id: "", name: `${PREFIX} WF-B Jeder Gewinn`, task: `${PREFIX} WFB-Task` };
const SEED_TASK = "Kickoff-Call mit Kunde planen";
const wfDeals = {
  exact: { id: "", title: `${PREFIX} WFG-Exakt`, amount: 50000 },
  above: { id: "", title: `${PREFIX} WFG-Darueber`, amount: 50000.01 },
  below: { id: "", title: `${PREFIX} WFG-Darunter`, amount: 49999.99 },
};

test("Workflows: zwei aktive QA-Workflows über die UI anlegen (amount greaterThan 50000 / jeder Gewinn)", async () => {
  await submitWorkflowForm(
    wfA.name,
    [
      { field: "stage", operator: "equals", value: "CLOSED_WON" },
      { field: "amount", operator: "greaterThan", value: "50000" },
      { field: "title", operator: "contains", value: `${PREFIX} WFG-` },
    ],
    [
      { type: "assignTask", config: { title: wfA.task, assignedToId: qaUserId } },
      { type: "sendWebhook", config: { url: hookUrl(HOOK_A) } },
    ]
  );
  await expect(toast("Workflow erstellt.")).toBeVisible();
  wfA.id = await workflowIdByName(wfA.name);

  await submitWorkflowForm(
    wfB.name,
    [
      { field: "stage", operator: "equals", value: "CLOSED_WON" },
      { field: "title", operator: "contains", value: `${PREFIX} WFG-` },
    ],
    [
      { type: "assignTask", config: { title: wfB.task } },
      { type: "createRecord", config: { model: "OnboardingProject" } },
      { type: "sendWebhook", config: { url: hookUrl(HOOK_B) } },
    ]
  );
  await expect(toast("Workflow erstellt.")).toBeVisible();
  wfB.id = await workflowIdByName(wfB.name);

  const a = await db.workflowDefinition.findUniqueOrThrow({ where: { id: wfA.id } });
  expect(a.isActive).toBe(true);
  // "50000" from the text input is stored as a number for the numeric column (#26).
  expect(a.conditions).toEqual([
    { field: "stage", operator: "equals", value: "CLOSED_WON" },
    { field: "amount", operator: "greaterThan", value: 50000 },
    { field: "title", operator: "contains", value: `${PREFIX} WFG-` },
  ]);
  await page.reload();
  for (const wf of [wfA, wfB]) {
    await expect(page.getByRole("switch", { name: `Workflow „${wf.name}“ aktiv` })).toBeChecked();
  }
  note("missing-feature", "Workflows: weiterhin kein Bearbeiten/Löschen (UI+tRPC), nur Aktiv-Schalter (bekannt, #36).");
  expect((await trpcMutation("workflow.update", { id: wfA.id, name: "x" })).status).toBe(404);
  expect((await trpcMutation("workflow.delete", { id: wfA.id })).status).toBe(404);
});

test("Workflows: Grenzwerte 50000 / 50000.01 / 49999.99 per Kanban auf Gewonnen → Tasks, Onboarding, Webhooks", async () => {
  // > 50000 needs the decision maker (active seed validation rule) and also
  // matches the seed workflow "Onboarding bei Gewinn eines Großdeals".
  for (const d of Object.values(wfDeals)) {
    d.id = await createDeal(d.title, d.amount, d.amount > 50000 ? { customFields: { decisionMaker: `${PREFIX} DM` } } : {});
  }
  for (const d of Object.values(wfDeals)) await moveOnKanban(d.title, "CLOSED_WON");

  const tasksOf = async (dealId: string) =>
    (await db.task.findMany({ where: { relatedEntityType: "DEAL", relatedEntityId: dealId } })).map((t) => t.title).sort();

  // 50000 is NOT greater than 50000: only WF-B.
  expect(await tasksOf(wfDeals.exact.id)).toEqual([wfB.task]);
  expect(await tasksOf(wfDeals.below.id)).toEqual([wfB.task]);
  // 50000.01: WF-A, WF-B and the seed workflow.
  expect(await tasksOf(wfDeals.above.id)).toEqual([SEED_TASK, wfA.task, wfB.task].sort());
  const wfaTask = await db.task.findFirst({ where: { relatedEntityId: wfDeals.above.id, title: wfA.task } });
  expect(wfaTask?.assignedToId).toBe(qaUserId);

  // One onboarding project per deal, even though WF-B and the seed workflow both create one.
  for (const d of Object.values(wfDeals)) {
    expect(await db.onboardingProject.count({ where: { dealId: d.id } }), d.title).toBe(1);
  }

  await expect.poll(() => webhookPayloads(HOOK_B).length).toBe(3);
  await expect.poll(() => webhookPayloads(HOOK_A).length).toBe(1);
  const [payload] = webhookPayloads(HOOK_A);
  expect(payload.entity).toBe("DEAL");
  expect(payload.entityId).toBe(wfDeals.above.id);
  expect(new Date(String(payload.firedAt)).getTime()).not.toBeNaN();
  const after = payload.after as Record<string, unknown>;
  expect(after).toMatchObject({ id: wfDeals.above.id, title: wfDeals.above.title, amount: 50000.01, stage: "CLOSED_WON" });
  expect(after.closedAt).not.toBeNull();
  expect(webhookPayloads(HOOK_B).map((p) => p.entityId).sort()).toEqual(Object.values(wfDeals).map((d) => d.id).sort());

  // The ERP export runs for every win regardless of workflows.
  for (const d of Object.values(wfDeals)) {
    expect(await db.erpExportLog.count({ where: { dealId: d.id, status: "SENT" } }), d.title).toBe(1);
  }
});

test("Workflows: Hin und Her Gewonnen → Verloren → Gewonnen (Kanban) erzeugt keine Duplikate", async () => {
  const d = wfDeals.above;
  const counts = async () => ({
    tasks: await db.task.count({ where: { relatedEntityId: d.id } }),
    onboarding: await db.onboardingProject.count({ where: { dealId: d.id } }),
    hookA: webhookPayloads(HOOK_A, d.id).length,
    hookB: webhookPayloads(HOOK_B, d.id).length,
    erpLogs: await db.erpExportLog.count({ where: { dealId: d.id } }),
    erpPosts: webhookPayloads("/erp", `"dealId":"${d.id}"`).length,
  });
  const before = await counts();
  expect(before).toEqual({ tasks: 3, onboarding: 1, hookA: 1, hookB: 1, erpLogs: 1, erpPosts: 1 });
  const firstClosedAt = (await db.deal.findUniqueOrThrow({ where: { id: d.id } })).closedAt;

  await moveOnKanban(d.title, "CLOSED_LOST");
  expect((await db.deal.findUniqueOrThrow({ where: { id: d.id } })).stage).toBe("CLOSED_LOST");
  await moveOnKanban(d.title, "CLOSED_WON");
  // Give a (wrong) second webhook the chance to land before counting.
  await page.waitForTimeout(1000);
  expect(await counts()).toEqual(before);

  const deal = await db.deal.findUniqueOrThrow({ where: { id: d.id } });
  const log = await db.erpExportLog.findFirstOrThrow({ where: { dealId: d.id } });
  note(
    "won-lost-won",
    `Keine doppelten Tasks/Onboarding/Webhooks/ERP-Exporte. Deal.closedAt wird beim erneuten Gewinn neu gesetzt ` +
      `(${firstClosedAt?.toISOString()} → ${deal.closedAt?.toISOString()}), der ERP-Payload behält das erste closedAt ` +
      `(${(log.payloadJson as { closedAt: string }).closedAt}). Workflows laufen beim Rück-Gewinn gar nicht (auch neu ` +
      `angelegte Workflows nicht) — bewusst (deal.update: hasBeenClosedWon).`
  );
});

test("Workflows: deaktivierte QA-Workflows feuern nicht mehr (neuer Deal per Kanban)", async () => {
  for (const wf of [wfA, wfB]) {
    await page.goto("/workflows");
    await page.getByRole("switch", { name: `Workflow „${wf.name}“ aktiv` }).click();
    await expect.poll(async () => (await db.workflowDefinition.findUnique({ where: { id: wf.id } }))?.isActive).toBe(false);
  }
  const title = `${PREFIX} WFG-Nach-Deaktivierung`;
  const id = await createDeal(title, 10);
  await moveOnKanban(title, "CLOSED_WON");
  expect(await db.task.count({ where: { relatedEntityId: id } })).toBe(0);
  expect(await db.onboardingProject.count({ where: { dealId: id } })).toBe(0);
  await page.waitForTimeout(500);
  expect(webhookPayloads(HOOK_B, id)).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// 2. sendWebhook SSRF variants (UI)
// ---------------------------------------------------------------------------

const SSRF_NEVER = `${PREFIX} SSRF-nie`;

async function submitWebhookWorkflow(label: string, url: string) {
  const name = `${PREFIX} WF SSRF ${label}`;
  await submitWorkflowForm(
    name,
    [{ field: "title", operator: "contains", value: SSRF_NEVER }],
    [
      { type: "assignTask", config: { title: `${PREFIX} SSRF-Task` } },
      { type: "sendWebhook", config: { url } },
    ]
  );
  return name;
}

/** If a probe was (wrongly) accepted: register it and switch it off. */
async function disableIfCreated(name: string) {
  const row = await db.workflowDefinition.findFirst({ where: { name } });
  if (!row) return false;
  created.workflowIds.add(row.id);
  expect((await trpcMutation("workflow.toggleActive", { id: row.id, isActive: false })).status).toBe(200);
  return true;
}

const SSRF_REJECTED: [string, string, RegExp][] = [
  ["localhost", "http://localhost:4999/x", /Webhook-(URL|Ziel)/],
  ["falscher-Port", "http://127.0.0.1:4998/x", /Webhook-(URL|Ziel)/],
  ["metadata", "http://169.254.169.254/latest/meta-data/", /Webhook-(URL|Ziel)/],
  ["ipv6-loopback", "http://[::1]:4999/x", /Webhook-(URL|Ziel)/],
  ["https-localhost", "https://localhost:4999/x", /Webhook-Ziel „localhost“ ist nicht erlaubt/],
  ["https-metadata", "https://169.254.169.254/", /Webhook-Ziel „169\.254\.169\.254“ ist nicht erlaubt/],
  ["https-ipv6-loopback", "https://[::1]:4999/x", /Webhook-Ziel „::1“ ist nicht erlaubt/],
  ["https-ipv4-mapped", "https://[::ffff:127.0.0.1]:4999/x", /ist nicht erlaubt/],
  ["integer-falscher-Port", "http://2130706433:4998/x", /Webhook-(URL|Ziel)/],
  ["credentials", "http://user:pw@127.0.0.1:4999/x", /Webhook-URL darf keine Zugangsdaten enthalten/],
  ["file", "file:///etc/passwd", /Webhook-URL muss mit http:\/\/ oder https:\/\/ beginnen/],
  ["ftp", "ftp://127.0.0.1:4999/x", /Webhook-URL muss mit http:\/\/ oder https:\/\/ beginnen/],
  ["keine-URL", "kein link", /Webhook-URL ist keine gültige URL/],
];

test("sendWebhook SSRF: interne/ungültige Ziele werden in der UI mit lesbarer Meldung + Aktionsnummer abgelehnt", async () => {
  const messages: string[] = [];
  for (const [label, url, expected] of SSRF_REJECTED) {
    const name = await submitWebhookWorkflow(label, url);
    const t = toast("Aktion 2 (sendWebhook):");
    await expect(t, `${label}: ${url}`).toBeVisible();
    const text = (await t.textContent()) ?? "";
    messages.push(`${url} → ${text}`);
    expect(text, label).toMatch(expected);
    expect(text, label).not.toMatch(/"code"|\[\{|zod|Prisma/i);
    expect(text, label).not.toContain("Aktion 1");
    expect(await disableIfCreated(name), `${label} must not be stored`).toBe(false);
  }
  note("ssrf-messages", messages.join(" | "));
  // http:// targets other than the allowlist are rejected with the generic
  // production https rule (before the address check) — readable, but it hides
  // the real reason; the https:// probes above show the address check itself.
});

test("sendWebhook: exakt 127.0.0.1:4999 (WEBHOOK_ALLOWED_HOSTS) wird akzeptiert", async () => {
  const name = await submitWebhookWorkflow("erlaubt", hookUrl(`/qa-a2d-${TS}-ok`));
  await expect(toast("Workflow erstellt.")).toBeVisible();
  expect(await disableIfCreated(name)).toBe(true);
});

test("sendWebhook SSRF: Integer-/Hex-Schreibweise von 127.0.0.1 wird abgelehnt", async () => {
  // BUG (P2): http://2130706433:4999 and http://0x7f000001:4999 are accepted.
  // WHATWG URL normalizes both to 127.0.0.1:4999, i.e. the allowlisted host,
  // so no additional target is reachable — but the obfuscated URL is stored
  // as typed, hiding the real target from anyone reviewing the workflow.
  // Expected (task spec): rejected (or at least stored normalized).
  test.fail();
  const accepted: string[] = [];
  for (const [label, url] of [
    ["integer", "http://2130706433:4999/x"],
    ["hex", "http://0x7f000001:4999/x"],
  ] as const) {
    const name = await submitWebhookWorkflow(label, url);
    await expect(toast(/Workflow erstellt\.|Aktion 2 \(sendWebhook\):/)).toBeVisible();
    if (await disableIfCreated(name)) accepted.push(url);
  }
  note("ssrf-obfuscated", `akzeptiert: ${accepted.join(", ") || "keine"}`);
  expect(accepted).toEqual([]);
});

test("sendWebhook: leere URL wird beim Anlegen abgelehnt", async () => {
  // BUG (P2, Design-Frage): an empty url is accepted on purpose (the seed
  // workflow uses ""), so an active workflow is stored whose webhook action
  // is a silent no-op (only a server log warning). Expected (task spec):
  // rejected with "Aktion 2 (sendWebhook): …".
  test.fail();
  const name = await submitWebhookWorkflow("leer", "");
  await expect(toast(/Workflow erstellt\.|Aktion 2 \(sendWebhook\):/)).toBeVisible();
  const stored = await disableIfCreated(name);
  note("ssrf-empty", `leere URL gespeichert: ${stored}`);
  expect(stored).toBe(false);
});

// ---------------------------------------------------------------------------
// 3. ERP export via kanban, idempotency
// ---------------------------------------------------------------------------

test("ERP: Kanban → Gewonnen = genau 1 POST /erp mit korrektem Payload; Rückwechsel + erneut Gewonnen idempotent", async () => {
  const companyId = await createCompany(`${PREFIX} ERP-Firma`);
  const personId = await createPerson(`${PREFIX}-ERP`);
  const title = `${PREFIX} ERP-Kanban`;
  const id = await createDeal(title, 1234.56, { companyId, personId, stage: "NEGOTIATION" });
  const erpPosts = () => webhookPayloads("/erp", `"dealId":"${id}"`);

  await moveOnKanban(title, "CLOSED_WON");
  await expect.poll(() => erpPosts().length).toBe(1);
  const deal = await db.deal.findUniqueOrThrow({ where: { id } });
  const log = await db.erpExportLog.findFirstOrThrow({ where: { dealId: id } });
  const expectedPayload = {
    dealId: id,
    title,
    amount: 1234.56,
    stage: "CLOSED_WON",
    companyId,
    personId,
    closedAt: deal.closedAt!.toISOString(),
  };
  expect(log).toMatchObject({ status: "SENT", responseStatus: 200, webhookUrl: "http://127.0.0.1:4999/erp" });
  expect(log.payloadJson).toEqual(expectedPayload);
  expect(erpPosts()[0]).toEqual(expectedPayload);

  // won → Verhandlung → won, then won → lost → won: no second export.
  for (const via of ["NEGOTIATION", "CLOSED_LOST"] as const) {
    await moveOnKanban(title, via);
    await moveOnKanban(title, "CLOSED_WON");
  }
  await page.waitForTimeout(1000);
  const logs = await db.erpExportLog.findMany({ where: { dealId: id } });
  note("erp-idempotency", `ErpExportLog-Einträge nach 3× Gewonnen: ${logs.length} (${logs.map((l) => l.status).join(",")}); POSTs: ${erpPosts().length}`);
  expect(logs).toHaveLength(1);
  expect(erpPosts()).toHaveLength(1);
});

// ---------------------------------------------------------------------------
// 4. Smart Views
// ---------------------------------------------------------------------------

const SV = `${PREFIX}-SVD-`;
const svPeople = {
  mu1: { id: "", firstName: `${SV}Müller` },
  mu2: { id: "", firstName: `${SV}müller` },
  mu3: { id: "", firstName: `${SV}MÜLLER` },
  mue: { id: "", firstName: `${SV}Mueller` },
  pct: { id: "", firstName: `${SV}100%` },
  us: { id: "", firstName: `${SV}a_b` },
  ux: { id: "", firstName: `${SV}axb` },
  ap: { id: "", firstName: `${SV}O'Brien` },
  qt: { id: "", firstName: `${SV}Sag "Hi"` },
};
type SvKey = keyof typeof svPeople;
const svIds = (...keys: SvKey[]) => keys.map((k) => svPeople[k].id).sort();
const allSvKeys = Object.keys(svPeople) as SvKey[];
let emailPts = 0;
let formPts = 0;

test("Smart Views Setup: QA-Personen mit Umlauten/Sonderzeichen und Lead Score", async () => {
  for (const p of Object.values(svPeople)) p.id = await createPerson(p.firstName);
  emailPts = await rulePoints("EMAIL");
  formPts = await rulePoints("FORM_SUBMIT");
  expect(emailPts).toBeGreaterThan(0);
  expect(formPts).toBeGreaterThan(emailPts);
  for (const [key, type] of [["mu1", "EMAIL"], ["mu2", "FORM_SUBMIT"]] as const) {
    const res = await trpcMutation("activityEvent.create", {
      type,
      entityType: "PERSON",
      entityId: svPeople[key].id,
      payload: { text: `${PREFIX} SV-Score` },
    });
    expect(res.status).toBe(200);
  }
  expect((await db.person.findUniqueOrThrow({ where: { id: svPeople.mu1.id } })).leadScore).toBe(emailPts);
  expect((await db.person.findUniqueOrThrow({ where: { id: svPeople.mu2.id } })).leadScore).toBe(formPts);
});

test("Smart Views (UI): Umlaute + Groß/Klein — contains ist case-insensitiv, equals exakt", async () => {
  const cases: [string, string, string, SvKey[]][] = [
    ["contains-müller", "contains", `${SV}müller`, ["mu1", "mu2", "mu3"]],
    ["equals-Müller", "equals", `${SV}Müller`, ["mu1"]],
    // A SQL-LIKE implementation would treat % and _ as wildcards (cf. #85).
    ["contains-%", "contains", `${SV}%`, []],
    ["contains-a_b", "contains", `${SV}a_b`, ["us"]],
    ["contains-'", "contains", `${SV}O'B`, ["ap"]],
    ["contains-\"", "contains", `${SV}Sag "Hi"`, ["qt"]],
  ];
  for (const [label, operator, value, expected] of cases) {
    const name = `${PREFIX} SV ${label}`;
    await page.goto("/smart-views");
    await page.locator("#smart-view-name").fill(name);
    await page.locator("#smart-view-field").fill("firstName");
    await page.getByRole("combobox", { name: "Operator" }).click();
    await page.getByRole("option", { name: operator, exact: true }).click();
    await page.locator("#smart-view-value").fill(value);
    await page.getByRole("button", { name: "Smart View erstellen" }).click();
    await expect(toast("Smart View erstellt.")).toBeVisible();
    await expect.poll(async () => (await db.smartView.findFirst({ where: { name } }))?.id).toBeTruthy();
    const view = await db.smartView.findFirstOrThrow({ where: { name } });
    created.smartViewIds.add(view.id);
    expect(view.filterConfig, label).toEqual({ conditions: [{ field: "firstName", operator, value }] });
    const ids = (await smartViewResults(view.id)).people.map((p) => p.id).sort();
    expect(ids, label).toEqual(svIds(...expected));
  }
  await page.reload();
  // Names with quotes/% are rendered as text on the cards.
  await expect(page.locator('[data-slot="card-title"]').filter({ hasText: `${PREFIX} SV contains-"` })).toBeVisible();
});

test("Smart Views (tRPC, UND-verknüpft): jeder Operator für Text- und Zahlfeld", async () => {
  const scope = { field: "firstName", operator: "contains", value: SV };
  const others = (...not: SvKey[]) => allSvKeys.filter((k) => !not.includes(k));
  const cases: [string, { field: string; operator: string; value: unknown }, SvKey[]][] = [
    ["text equals", { field: "firstName", operator: "equals", value: `${SV}axb` }, ["ux"]],
    ["text notEquals", { field: "firstName", operator: "notEquals", value: `${SV}axb` }, others("ux")],
    ["text contains", { field: "firstName", operator: "contains", value: "MÜLL" }, ["mu1", "mu2", "mu3"]],
    ["lastName equals", { field: "lastName", operator: "equals", value: "SVD" }, allSvKeys],
    ["number equals", { field: "leadScore", operator: "equals", value: emailPts }, ["mu1"]],
    ["number equals (String)", { field: "leadScore", operator: "equals", value: String(emailPts) }, ["mu1"]],
    ["number notEquals", { field: "leadScore", operator: "notEquals", value: 0 }, ["mu1", "mu2"]],
    ["number greaterThan (Grenze)", { field: "leadScore", operator: "greaterThan", value: emailPts }, ["mu2"]],
    ["number greaterThan (Grenze-1)", { field: "leadScore", operator: "greaterThan", value: emailPts - 1 }, ["mu1", "mu2"]],
    ["number lessThan (Grenze)", { field: "leadScore", operator: "lessThan", value: emailPts }, others("mu1", "mu2")],
    ["number lessThan (Dezimal)", { field: "leadScore", operator: "lessThan", value: emailPts + 0.5 }, others("mu2")],
  ];
  for (const [label, cond, expected] of cases) {
    const id = await createSmartView(`${PREFIX} SV ${label}`, [scope, cond]);
    const ids = (await smartViewResults(id)).people.map((p) => p.id).sort();
    expect(ids, label).toEqual(svIds(...expected));
  }

  // Operators that make no sense for the field type match nothing (no error).
  const noMatch: [string, { field: string; operator: string; value: unknown }][] = [
    ["text greaterThan", { field: "firstName", operator: "greaterThan", value: "a" }],
    ["text lessThan", { field: "firstName", operator: "lessThan", value: "z" }],
    ["number contains", { field: "leadScore", operator: "contains", value: String(emailPts) }],
    ["null-Feld contains", { field: "phone", operator: "contains", value: "1" }],
    ["unbekanntes Feld", { field: "gibtsNicht", operator: "equals", value: "x" }],
  ];
  for (const [label, cond] of noMatch) {
    const id = await createSmartView(`${PREFIX} SV ${label}`, [scope, cond]);
    expect((await smartViewResults(id)).people, label).toEqual([]);
  }
  note(
    "smart-view-operators",
    "greaterThan/lessThan auf Text und contains auf Zahlen liefern stillschweigend 0 Treffer (keine Fehlermeldung beim Anlegen); unbekannte Feldnamen werden ebenso akzeptiert."
  );
});

test("Smart View: Filter auf Custom Field (PERSON TEXT) liefert die QA-Person", async () => {
  // BUG (P2): smartView.getResults evaluates conditions against the plain
  // Person row only (findMany without CustomFieldValues), so a condition on
  // a custom field's fieldKey never matches — the view is silently empty.
  // Workflows/validation rules resolve custom fields by fieldKey; smart views do not.
  test.fail();
  const def = await trpcMutation("customField.createDefinition", {
    fieldKey: `${CF_PREFIX}_svtext`,
    label: `${PREFIX} SV-Kundenstatus`,
    type: "TEXT",
    appliesToEntity: "PERSON",
  });
  expect(def.status, def.error?.message).toBe(200);
  const defId = (def.data as { id: string }).id;
  created.customFieldIds.add(defId);
  const set = await trpcMutation("customField.upsertValue", {
    fieldDefinitionId: defId,
    entityType: "PERSON",
    entityId: svPeople.mu1.id,
    value: "QA-Gold",
  });
  expect(set.status).toBe(200);

  const id = await createSmartView(`${PREFIX} SV Custom Field`, [
    { field: "firstName", operator: "contains", value: SV },
    { field: `${CF_PREFIX}_svtext`, operator: "equals", value: "QA-Gold" },
  ]);
  const ids = (await smartViewResults(id)).people.map((p) => p.id);
  note("smart-view-custom-field", `Treffer: ${ids.length} (erwartet 1)`);
  expect(ids).toEqual([svPeople.mu1.id]);
});

test("Smart View: leere Bedingungsliste liefert alle Personen (dokumentiert)", async () => {
  const id = await createSmartView(`${PREFIX} SV leer`, []);
  const [results, total] = await Promise.all([smartViewResults(id), db.person.count()]);
  expect(results.people.length).toBe(total);
  expect(results.people.map((p) => p.id)).toEqual(expect.arrayContaining(svIds(...allSvKeys)));
  note(
    "smart-view-empty",
    `Leere Bedingungsliste = alle ${total} Personen (evaluateConditions([]) === true). Als Power-Dialer-Liste würde damit die gesamte Kontaktliste angewählt — keine Warnung/Sperre.`
  );
});

// ---------------------------------------------------------------------------
// 5. Datenmodell
// ---------------------------------------------------------------------------

const XSS_LABEL = `<script>alert(1)</script> 🚀 Ümlaut`;
const xssFields = {
  PERSON: { id: "", key: `${CF_PREFIX}_xssP`, label: `${PREFIX} P ${XSS_LABEL}` },
  COMPANY: { id: "", key: `${CF_PREFIX}_xssC`, label: `${PREFIX} C ${XSS_LABEL}` },
  DEAL: { id: "", key: `${CF_PREFIX}_xssD`, label: `${PREFIX} D ${XSS_LABEL}` },
};
const dm = { personId: "", companyId: "", dealId: "" };

test("Datenmodell: TEXT-Felder für PERSON/COMPANY/DEAL über UI, Label mit <script> + Emoji escaped", async () => {
  await page.goto("/settings/data-model");
  await expect(page.getByRole("heading", { name: "Datenmodell", level: 1 })).toBeVisible();
  const card = page.locator('[data-slot="card"]').filter({ hasText: "Neues Feld" });
  for (const [entity, f] of Object.entries(xssFields)) {
    await page.getByPlaceholder("z. B. decisionMaker").fill(f.key);
    await page.getByPlaceholder("z. B. Entscheider").fill(f.label);
    // Typ stays TEXT (default); "Gilt für" is the second select.
    await card.getByRole("combobox").nth(1).click();
    await page.getByRole("option", { name: entity, exact: true }).click();
    await page.getByRole("button", { name: "Feld erstellen" }).click();
    const row = page.getByRole("row").filter({ hasText: f.key });
    await expect(row).toBeVisible();
    await expect(row.getByRole("cell").first()).toHaveText(f.label);
    await expect(row).toContainText(entity);
    const def = await db.customFieldDefinition.findFirstOrThrow({ where: { fieldKey: f.key } });
    expect(def).toMatchObject({ label: f.label, type: "TEXT", appliesToEntity: entity });
    f.id = def.id;
    created.customFieldIds.add(def.id);
  }
  // No <script> element was created from the label.
  expect(await page.locator("main script").count()).toBe(0);
  expect(dialogs).toEqual([]);
});

test("Datenmodell: Felder erscheinen auf Kontakt-/Firmen-/Deal-Detailseite; TEXT mit 5.000 Zeichen persistiert", async () => {
  dm.companyId = await createCompany(`${PREFIX} DM-Firma`);
  dm.personId = await createPerson(`${PREFIX}-DM`);
  dm.dealId = await createDeal(`${PREFIX} DM-Deal`, 10);
  // Emoji only at the start, so slicing cannot split a surrogate pair.
  const value5000 = (`${PREFIX} 🙂 ` + "ÄöüßЖ漢字 x".repeat(1000)).slice(0, 5000);
  expect(value5000.length).toBe(5000);

  const targets = [
    { entity: "PERSON", url: `/contacts/${dm.personId}`, id: dm.personId, f: xssFields.PERSON },
    { entity: "COMPANY", url: `/companies/${dm.companyId}`, id: dm.companyId, f: xssFields.COMPANY },
    { entity: "DEAL", url: `/deals/${dm.dealId}`, id: dm.dealId, f: xssFields.DEAL },
  ] as const;
  for (const t of targets) {
    await page.goto(t.url);
    const input = page.getByLabel(t.f.label, { exact: true });
    await expect(input, t.entity).toBeVisible();
    // Fields of the other entities must not show up here.
    for (const other of Object.values(xssFields).filter((o) => o !== t.f)) {
      await expect(page.getByText(other.label, { exact: true })).toHaveCount(0);
    }
    await input.fill(value5000);
    await input.blur();
    await expect
      .poll(async () => (await db.customFieldValue.findFirst({ where: { fieldDefinitionId: t.f.id, entityId: t.id } }))?.valueText?.length, {
        message: t.entity,
      })
      .toBe(5000);
    const stored = await db.customFieldValue.findFirstOrThrow({ where: { fieldDefinitionId: t.f.id, entityId: t.id } });
    // Stored character-exact (UTF-16 length, incl. surrogate pairs).
    expect(stored.valueText === value5000, `${t.entity} value round trip`).toBe(true);
    await page.reload();
    await expect(page.getByLabel(t.f.label, { exact: true })).toHaveValue(value5000);
  }
  expect(dialogs).toEqual([]);
});

test("Datenmodell: SELECT-Typ wird nicht unterstützt → 400, nichts gespeichert", async () => {
  note("missing-feature", "Custom Field Typ SELECT (Auswahlliste mit Optionen) existiert nicht (weder Schema-Enum noch UI) — ungültige Option daher nicht testbar.");
  const res = await trpcMutation("customField.createDefinition", {
    fieldKey: `${CF_PREFIX}_select`,
    label: `${PREFIX} Auswahl`,
    type: "SELECT",
    appliesToEntity: "PERSON",
    config: { options: ["A", "B"] },
  });
  if (res.status === 200) created.customFieldIds.add((res.data as { id: string }).id);
  expect(res.status).toBe(400);
  expect(await db.customFieldDefinition.count({ where: { fieldKey: `${CF_PREFIX}_select` } })).toBe(0);
  await page.goto("/settings/data-model");
  await page.locator('[data-slot="card"]').filter({ hasText: "Neues Feld" }).getByRole("combobox").first().click();
  await expect(page.getByRole("option")).toHaveText(["TEXT", "NUMBER", "DATE", "BOOLEAN", "RELATION", "FORMULA"]);
  await page.keyboard.press("Escape");
});

test("Validierungsregeln: Grenzwerte greaterThan/lessThan (QA-Regeln) und Seed-Regel 50000 vs 50000.01 (UI)", async () => {
  const gtMsg = `${PREFIX}: Betrag über 1000 verboten.`;
  const ltMsg = `${PREFIX}: Betrag unter 10 verboten.`;
  const scope = { field: "title", operator: "contains", value: `${PREFIX} VRB` };
  const ruleIds: string[] = [];
  for (const [description, cond, errorMessage] of [
    [`${PREFIX} Regel gt 1000`, { field: "amount", operator: "greaterThan", value: 1000 }, gtMsg],
    [`${PREFIX} Regel lt 10`, { field: "amount", operator: "lessThan", value: 10 }, ltMsg],
  ] as const) {
    const res = await trpcMutation("validationRule.create", {
      entityType: "DEAL",
      description,
      ruleExpression: [scope, cond],
      errorMessage,
    });
    expect(res.status, res.error?.message).toBe(200);
    const id = (res.data as { id: string }).id;
    ruleIds.push(id);
    created.validationRuleIds.add(id);
  }
  try {
    const attempt = async (amount: number) =>
      trpcMutation("deal.create", { title: `${PREFIX} VRB ${amount}`, amount });
    const results: Record<string, number> = {};
    for (const amount of [1000, 1000.01, 10, 9.99]) {
      const res = await attempt(amount);
      results[String(amount)] = res.status;
      if (res.status === 200) created.dealIds.add((res.data as { id: string }).id);
    }
    expect(results).toEqual({ "1000": 200, "1000.01": 400, "10": 200, "9.99": 400 });
    expect((await attempt(1000.01)).error?.message).toBe(gtMsg);
    expect((await attempt(9.99)).error?.message).toBe(ltMsg);

    // Seed rule (amount > 50000 requires decisionMaker) through the UI dialog.
    const seedRule = await db.validationRule.findFirst({
      where: { isActive: true, entityType: "DEAL", requiresField: "decisionMaker" },
    });
    expect(seedRule, "seed validation rule active").not.toBeNull();
    for (const [amount, ok] of [["50000.01", false], ["50000", true]] as const) {
      const title = `${PREFIX} Seedregel ${amount}`;
      await page.goto("/deals");
      await page.getByRole("button", { name: "Neuer Deal" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Titel").fill(title);
      await dialog.getByLabel("Betrag (€)").fill(amount);
      await dialog.getByRole("button", { name: "Erstellen" }).click();
      if (ok) {
        await expect(dialog).toBeHidden();
        await expect.poll(() => db.deal.count({ where: { title } })).toBe(1);
      } else {
        await expect(toast(seedRule!.errorMessage)).toBeVisible();
        await expect(dialog).toBeVisible();
        expect(await db.deal.count({ where: { title } })).toBe(0);
        await page.keyboard.press("Escape");
      }
    }
  } finally {
    await db.validationRule.updateMany({ where: { id: { in: ruleIds } }, data: { isActive: false } });
  }
});

// ---------------------------------------------------------------------------
// 6. Sequences
// ---------------------------------------------------------------------------

const seq = {
  id: "",
  name: `${PREFIX} Seq <img src=x onerror=alert(1)> ${"Sehr-langer-Sequenzname-ohne-Leerzeichen-".repeat(6)}Ende`,
  html: `<b>fett</b><script>alert(2)</script>`,
};

test("Sequenz (UI): Schritte an Tag 0, sehr langer HTML-Name wird escaped angezeigt", async () => {
  await page.goto("/sequences");
  await page.locator("#sequence-name").fill(seq.name);
  await page.locator("#sequence-step-0-day").fill("0");
  await page.locator("#sequence-step-0-content").fill(seq.html);
  await page.getByRole("button", { name: "Schritt hinzufügen" }).click();
  await page.locator("#sequence-step-1-day").fill("0");
  await page.locator("#sequence-step-1-channel").click();
  await page.getByRole("option", { name: "LINKEDIN", exact: true }).click();
  await page.locator("#sequence-step-1-content").fill(`${PREFIX} gleicher Tag`);
  await page.getByRole("button", { name: "Sequenz erstellen" }).click();
  await expect(toast("Sequenz erstellt.")).toBeVisible();

  const row = await db.sequence.findFirstOrThrow({ where: { name: seq.name }, include: { steps: true } });
  seq.id = row.id;
  created.sequenceIds.add(row.id);
  expect(row.steps.map((s) => [s.dayOffset, s.channel, s.content]).sort()).toEqual(
    [
      [0, "EMAIL", seq.html],
      [0, "LINKEDIN", `${PREFIX} gleicher Tag`],
    ].sort()
  );

  await page.reload();
  const card = page.locator('[data-slot="card"]').filter({ hasText: `${PREFIX} Seq` });
  await expect(card.locator('[data-slot="card-title"]')).toHaveText(seq.name);
  await expect(card).toContainText("2 Schritte");
  await expect(card.getByText("Tag 0")).toHaveCount(2);
  await expect(card.getByText(seq.html, { exact: true })).toBeVisible();
  expect(await card.locator("img, b, script").count()).toBe(0);
  expect(dialogs).toEqual([]);
});

test("Sequenz: langer Name ohne Leerzeichen bricht in der Karte um (kein Überlauf)", async () => {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/sequences");
    const title = page.locator('[data-slot="card-title"]').filter({ hasText: `${PREFIX} Seq` });
    await expect(title).toBeVisible();
    const overflow = await title.evaluate((t) => {
      const c = t.closest('[data-slot="card"]')!.getBoundingClientRect();
      const r = t.getBoundingClientRect();
      return { titleRight: Math.round(r.right), cardRight: Math.round(c.right), scroll: t.scrollWidth, client: t.clientWidth };
    });
    note(`seq-title-${width}`, JSON.stringify(overflow));
    expect(overflow.titleRight, `@${width}`).toBeLessThanOrEqual(overflow.cardRight + 1);
    expect(overflow.scroll, `@${width}`).toBeLessThanOrEqual(overflow.client + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `@${width}`).toBeLessThanOrEqual(width + 1);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
});

test("Sequenz: 3 Personen einschreiben (tRPC) → Zähler „3 Kontakte eingeschrieben“", async () => {
  const ids = [svPeople.mu1.id, svPeople.mu2.id, svPeople.mu3.id];
  for (const personId of ids) {
    const res = await trpcMutation("sequence.enroll", { sequenceId: seq.id, personId });
    expect(res.status, res.error?.message).toBe(200);
  }
  const enrollments = await db.sequenceEnrollment.findMany({ where: { sequenceId: seq.id } });
  expect(enrollments.map((e) => e.personId).sort()).toEqual([...ids].sort());
  expect(enrollments.every((e) => e.status === "ACTIVE" && e.currentStepIndex === 0)).toBe(true);
  await page.goto("/sequences");
  await expect(page.locator('[data-slot="card"]').filter({ hasText: `${PREFIX} Seq` })).toContainText("3 Kontakte eingeschrieben");
  note("missing-feature", "Einschreiben weiterhin nur per tRPC, keine UI (bekannt, #36).");
});

// ---------------------------------------------------------------------------
// 7. Lead Scoring
// ---------------------------------------------------------------------------

test("Lead Score: inaktive Regel zählt nicht; Score nach Löschen einer Aktivität (dokumentiert)", async () => {
  const personId = await createPerson(`${PREFIX}-LS`);
  // Inactive QA rule (cannot affect anyone): NOTE would be worth 100 points.
  const rule = await db.leadScoreRule.create({
    data: { eventType: "NOTE", points: 100, description: `${PREFIX} inaktive Notiz-Regel`, isActive: false },
  });
  created.leadScoreRuleIds.add(rule.id);
  const notePts = await rulePoints("NOTE");
  const emailP = await rulePoints("EMAIL");

  const create = (type: string) =>
    trpcMutation("activityEvent.create", { type, entityType: "PERSON", entityId: personId, payload: { text: `${PREFIX} ${type}` } });
  expect((await create("NOTE")).status).toBe(200);
  const score = async () => (await db.person.findUniqueOrThrow({ where: { id: personId } })).leadScore;
  expect(await score()).toBe(notePts);
  expect(await score()).not.toBeGreaterThanOrEqual(100);

  const e1 = await create("EMAIL");
  expect(e1.status).toBe(200);
  expect(await score()).toBe(notePts + emailP);
  await page.goto(`/contacts/${personId}`);
  await expect(page.locator("div.flex.justify-between").filter({ hasText: "Lead Score" })).toContainText(String(notePts + emailP));

  // No API/UI to delete an activity → delete our own event directly.
  expect((await trpcMutation("activityEvent.delete", { id: (e1.data as { id: string }).id })).status).toBe(404);
  await db.activityEvent.delete({ where: { id: (e1.data as { id: string }).id } });
  const afterDelete = await score();
  // The next activity recomputes the score from the remaining events.
  expect((await create("NOTE")).status).toBe(200);
  const afterRecalc = await score();
  expect(afterRecalc).toBe(2 * notePts);
  note(
    "lead-score-delete",
    `Score vor Löschen ${notePts + emailP}, direkt nach Löschen ${afterDelete} (nicht neu berechnet), nach nächster Aktivität ${afterRecalc}. ` +
      "Aktivitäten lassen sich weder per UI noch tRPC löschen; der Score wird nur bei neuen Events neu berechnet (auch Regeländerungen wirken erst dann)."
  );
  expect(afterDelete).toBe(notePts + emailP);
});

// ---------------------------------------------------------------------------
// 8. Seiten bei 1440 / 390 px (mit den QA-Daten dieses Laufs)
// ---------------------------------------------------------------------------

for (const path of ["/workflows", "/sequences", "/smart-views", "/settings/data-model"]) {
  test(`Seite ${path} @1440/390: < 3 s, keine Konsolenfehler/5xx, nichts horizontal abgeschnitten`, async () => {
    const report: Record<number, unknown> = {};
    for (const width of [1440, 390]) {
      const errors: string[] = [];
      const fivexx: string[] = [];
      const ctx = await context.browser()!.newContext({
        baseURL: test.info().project.use.baseURL,
        viewport: { width, height: width === 390 ? 844 : 900 },
        storageState: await context.storageState(),
      });
      try {
        const p = await ctx.newPage();
        track(p, errors, fivexx);
        const start = Date.now();
        const res = await p.goto(path);
        await expect(p.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await p.waitForLoadState("networkidle");
        const ms = Date.now() - start;
        await p.screenshot({ path: `/tmp/qa-a2d${path.replaceAll("/", "-")}-${width}.png`, fullPage: true });
        const problems = await p.evaluate((viewport) => {
          const out: string[] = [];
          const doc = document.documentElement;
          if (doc.scrollWidth > viewport + 1) out.push(`page scrollWidth ${doc.scrollWidth}`);
          const scrollable = (el: Element) => {
            for (let n = el.parentElement; n; n = n.parentElement) {
              const o = getComputedStyle(n).overflowX;
              if (o === "auto" || o === "scroll") return true;
            }
            return false;
          };
          for (const el of document.querySelectorAll(
            'main input:not([type=hidden]), main textarea, main button, main [data-slot="select-trigger"], main [data-slot="card-title"], main h1'
          )) {
            const r = el.getBoundingClientRect();
            if (r.width <= 1 || r.height <= 1 || scrollable(el)) continue;
            const name = `${el.tagName.toLowerCase()}[${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)}]`;
            if (r.left < -1 || r.right > viewport + 1) out.push(`${name} outside viewport (${Math.round(r.left)}–${Math.round(r.right)})`);
            const card = el.closest('[data-slot="card"]');
            if (card && r.right > card.getBoundingClientRect().right + 1) out.push(`${name} wider than its card`);
          }
          return out;
        }, width);
        report[width] = { status: res?.status(), ms, problems, errors, fivexx };
        expect(res?.status(), `${path} @${width}`).toBeLessThan(400);
        expect(ms, `load ${path} @${width}`).toBeLessThan(3000);
        expect(problems, `${path} @${width}`).toEqual([]);
        expect(errors, `console ${path} @${width}`).toEqual([]);
        expect(fivexx, `5xx ${path} @${width}`).toEqual([]);
      } finally {
        await ctx.close();
      }
    }
    note("page", `${path}: ${JSON.stringify(report)}`);
  });
}

test("keine Konsolenfehler, pageerrors, Dialoge oder HTTP-5xx im Haupt-Browser", async () => {
  expect(consoleErrors, "console errors").toEqual([]);
  expect(serverErrors, "HTTP 5xx").toEqual([]);
  expect(dialogs, "alert/confirm dialogs").toEqual([]);
});
