import fs from "node:fs";
import { expect, test, type APIRequestContext, type BrowserContext } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { deleteEntityCascade } from "../../../src/server/entities/deleteCascade";

// Regression #106: a deal created directly as CLOSED_WON / CLOSED_LOST
// (deal.create, e.g. the "Neuer Deal" dialog with its stage select) must get
// the same close handling as a stage change via deal.update: closedAt, the
// ERP export on a win (exactly one ErpExportLog + POST to the local catcher)
// and the STATUS_CHANGED workflows. Every check compares against a reference
// deal that reaches the same stage through deal.update.
//
// Runs against BASE_URL backed by the LIVE database and needs the local
// webhook catcher on 127.0.0.1:4999 (ERP_WEBHOOK_URL = …:4999/erp). Every
// record carries the per-run prefix QA-DCC-<ts>; the QA workflows only match
// titles containing that prefix, so they never fire on real deals. afterAll
// removes everything by ID/prefix and checks that nothing is left.

const TS = Date.now();
const PREFIX = `QA-DCC-${TS}`;
const WEBHOOK_LOG = "/tmp/webhook-catcher.log";
const HOOK_WON = `/qa-dcc-${TS}-won`;
const HOOK_LOST = `/qa-dcc-${TS}-lost`;
const hookUrl = (path: string) => `http://127.0.0.1:4999${path}`;
// > 50000 also matches the seed workflow "Onboarding bei Gewinn eines
// Großdeals" and needs the decision maker (seed validation rule).
const BIG = { amount: 60000, customFields: { decisionMaker: `${PREFIX} DM` } };

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

const db = new PrismaClient();
const created = { dealIds: new Set<string>(), workflowIds: new Set<string>() };

let context: BrowserContext;
let api: APIRequestContext;

const wfWon = { name: `${PREFIX} WF Gewinn`, task: `${PREFIX} WF-Task Gewinn` };
const wfLost = { name: `${PREFIX} WF Verlust`, task: `${PREFIX} WF-Task Verlust` };

type TrpcResult = { status: number; data: unknown; error: { message?: string } | null };

async function trpcMutation(path: string, input: unknown): Promise<TrpcResult> {
  const res = await api.post(`/api/trpc/${path}`, { data: { json: input } });
  const body = await res.json();
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

function webhookPayloads(path: string, needle = ""): Record<string, unknown>[] {
  if (!fs.existsSync(WEBHOOK_LOG)) return [];
  return fs
    .readFileSync(WEBHOOK_LOG, "utf8")
    .split("\n")
    .filter((l) => l.includes(` POST ${path} `) && l.includes(needle))
    .map((l) => JSON.parse(l.slice(l.indexOf("{"))) as Record<string, unknown>);
}

async function createDeal(title: string, input: Record<string, unknown>) {
  const res = await trpcMutation("deal.create", { title, ...input });
  expect(res.status, res.error?.message).toBe(200);
  const id = (res.data as { id: string }).id;
  created.dealIds.add(id);
  return id;
}

async function updateStage(id: string, stage: string) {
  const res = await trpcMutation("deal.update", { id, stage });
  expect(res.status, res.error?.message).toBe(200);
}

async function createWorkflow(name: string, stage: string, task: string, hook: string) {
  const res = await trpcMutation("workflow.create", {
    name,
    triggerEntity: "DEAL",
    triggerEvent: "STATUS_CHANGED",
    conditions: [
      { field: "stage", operator: "equals", value: stage },
      { field: "title", operator: "contains", value: PREFIX },
    ],
    actions: [
      { type: "assignTask", config: { title: task } },
      { type: "sendWebhook", config: { url: hookUrl(hook) } },
    ],
  });
  expect(res.status, res.error?.message).toBe(200);
  created.workflowIds.add((res.data as { id: string }).id);
}

/** Side effects of closing a deal, in a shape comparable across deals. */
async function closeEffects(id: string) {
  const deal = await db.deal.findUniqueOrThrow({ where: { id } });
  const tasks = await db.task.findMany({ where: { relatedEntityType: "DEAL", relatedEntityId: id } });
  return {
    closedAtSet: deal.closedAt !== null,
    tasks: tasks.map((t) => t.title).sort(),
    onboarding: await db.onboardingProject.count({ where: { dealId: id } }),
    erpLogs: await db.erpExportLog.count({ where: { dealId: id } }),
    erpPosts: webhookPayloads("/erp", `"dealId":"${id}"`).length,
    hookWon: webhookPayloads(HOOK_WON, id).length,
    hookLost: webhookPayloads(HOOK_LOST, id).length,
  };
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  context = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  const page = await context.newPage();
  api = context.request;
  await page.goto("/login");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });

  await createWorkflow(wfWon.name, "CLOSED_WON", wfWon.task, HOOK_WON);
  await createWorkflow(wfLost.name, "CLOSED_LOST", wfLost.task, HOOK_LOST);
});

test.afterAll(async () => {
  await context?.close();
  const deals = await db.deal.findMany({ where: { title: { startsWith: PREFIX } }, select: { id: true } });
  deals.forEach((d) => created.dealIds.add(d.id));
  const workflows = await db.workflowDefinition.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } });
  workflows.forEach((w) => created.workflowIds.add(w.id));
  const dealIds = [...created.dealIds];

  for (const id of dealIds) await db.$transaction((tx) => deleteEntityCascade(tx, "DEAL", id));
  await db.workflowDefinition.deleteMany({ where: { id: { in: [...created.workflowIds] } } });

  const leftovers = {
    deals: await db.deal.count({ where: { OR: [{ id: { in: dealIds } }, { title: { startsWith: PREFIX } }] } }),
    tasks: await db.task.count({
      where: { OR: [{ relatedEntityId: { in: dealIds } }, { title: { startsWith: PREFIX } }] },
    }),
    erpExportLogs: await db.erpExportLog.count({ where: { dealId: { in: dealIds } } }),
    onboardingProjects: await db.onboardingProject.count({ where: { dealId: { in: dealIds } } }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: dealIds } } }),
    workflows: await db.workflowDefinition.count({ where: { name: { startsWith: PREFIX } } }),
  };
  await db.$disconnect();
  console.log(
    `[deal-create-closed-cleanup] ${PREFIX}: deleted deals=${dealIds.length} ` +
      `workflows=${created.workflowIds.size}; leftovers=${JSON.stringify(leftovers)}`
  );
  expect(Object.values(leftovers).every((n) => n === 0), JSON.stringify(leftovers)).toBe(true);
});

test("Deal direkt als 'Gewonnen' angelegt → closedAt, genau 1 ERP-Export, Workflows wie beim Stage-Wechsel", async () => {
  // Reference: LEAD → CLOSED_WON through deal.update.
  const refId = await createDeal(`${PREFIX} Ref Gewinn`, { ...BIG, stage: "LEAD" });
  await updateStage(refId, "CLOSED_WON");
  await expect.poll(async () => (await closeEffects(refId)).erpPosts).toBe(1);
  await expect.poll(async () => (await closeEffects(refId)).hookWon).toBe(1);
  const reference = await closeEffects(refId);
  expect(reference).toMatchObject({ closedAtSet: true, erpLogs: 1, erpPosts: 1, hookWon: 1, hookLost: 0, onboarding: 1 });
  expect(reference.tasks).toContain(wfWon.task);

  const title = `${PREFIX} Direkt Gewonnen`;
  const id = await createDeal(title, { ...BIG, stage: "CLOSED_WON" });
  await expect.poll(async () => (await closeEffects(id)).erpPosts, { timeout: 5_000 }).toBe(1);
  await expect.poll(async () => (await closeEffects(id)).hookWon, { timeout: 5_000 }).toBe(1);
  // Give a (wrong) second export / webhook the chance to land before counting.
  await new Promise((r) => setTimeout(r, 1000));
  expect(await closeEffects(id)).toEqual(reference);

  const deal = await db.deal.findUniqueOrThrow({ where: { id } });
  const log = await db.erpExportLog.findFirstOrThrow({ where: { dealId: id } });
  const expectedPayload = {
    dealId: id,
    title,
    amount: BIG.amount,
    stage: "CLOSED_WON",
    companyId: null,
    personId: null,
    closedAt: deal.closedAt!.toISOString(),
  };
  expect(log).toMatchObject({ status: "SENT", responseStatus: 200, webhookUrl: "http://127.0.0.1:4999/erp" });
  expect(log.payloadJson).toEqual(expectedPayload);
  expect(webhookPayloads("/erp", `"dealId":"${id}"`)[0]).toEqual(expectedPayload);

  const [hook] = webhookPayloads(HOOK_WON, id);
  expect(hook).toMatchObject({ entity: "DEAL", entityId: id });
  expect(hook.after).toMatchObject({ id, title, stage: "CLOSED_WON", closedAt: deal.closedAt!.toISOString() });
});

test("Deal direkt als 'Verloren' angelegt → closedAt, kein ERP-Export, Workflows wie beim Stage-Wechsel", async () => {
  const refId = await createDeal(`${PREFIX} Ref Verlust`, { amount: 100, stage: "LEAD" });
  await updateStage(refId, "CLOSED_LOST");
  await expect.poll(async () => (await closeEffects(refId)).hookLost).toBe(1);
  const reference = await closeEffects(refId);
  expect(reference).toEqual({
    closedAtSet: true,
    tasks: [wfLost.task],
    onboarding: 0,
    erpLogs: 0,
    erpPosts: 0,
    hookWon: 0,
    hookLost: 1,
  });

  const id = await createDeal(`${PREFIX} Direkt Verloren`, { amount: 100, stage: "CLOSED_LOST" });
  await expect.poll(async () => (await closeEffects(id)).hookLost, { timeout: 5_000 }).toBe(1);
  await new Promise((r) => setTimeout(r, 1000));
  expect(await closeEffects(id)).toEqual(reference);
});

test("Deal offen angelegt (Lead) → kein closedAt, kein ERP-Export, keine Workflows", async () => {
  // Creating an open deal is not a status change: STATUS_CHANGED stays reserved
  // for real transitions and closing stages on create.
  const id = await createDeal(`${PREFIX} Direkt Lead`, { ...BIG, stage: "LEAD" });
  await new Promise((r) => setTimeout(r, 1000));
  expect(await closeEffects(id)).toEqual({
    closedAtSet: false,
    tasks: [],
    onboarding: 0,
    erpLogs: 0,
    erpPosts: 0,
    hookWon: 0,
    hookLost: 0,
  });
});
