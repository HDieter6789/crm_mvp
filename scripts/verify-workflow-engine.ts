/**
 * Standalone verification script for the workflow engine's PURE / DB-FREE
 * logic. Run with: `npx tsx scripts/verify-workflow-engine.ts`
 * (also available as `npm run verify:workflow-engine`).
 *
 * This does NOT touch a real database. It exercises:
 *   1. `evaluateConditions` (src/lib/conditions.ts) against several
 *      hand-built entity states, asserting true/false.
 *   2. `runWorkflowsForEvent` (src/server/workflow-engine/engine.ts) end to
 *      end, but with `db` replaced by an in-memory mock object that records
 *      which Prisma calls the action executors would have made, instead of
 *      hitting Postgres. This proves the condition-matching +
 *      action-dispatch wiring (which workflow fires, which executors run,
 *      in what order, with what config) actually works.
 *
 * What this does NOT prove (needs a real database, see README.md):
 *   - That WorkflowDefinition rows round-trip through Postgres correctly.
 *   - That the Deal tRPC router actually calls this engine in a live
 *     request/response cycle.
 *   - Real HTTP delivery of the sendWebhook action (a local http server is
 *     spun up for ONE of the test cases below specifically to prove the
 *     fetch() call is real and not just a mock; it's closed immediately
 *     after).
 */
import * as http from "node:http";
import { evaluateConditions, type Condition } from "../src/lib/conditions";
import { runWorkflowsForEvent } from "../src/server/workflow-engine/engine";

let passed = 0;
let failed = 0;

function assert(description: string, condition: boolean) {
  if (condition) {
    passed++;
    console.log(`  PASS: ${description}`);
  } else {
    failed++;
    console.error(`  FAIL: ${description}`);
  }
}

async function testEvaluateConditions() {
  console.log("\n[1] evaluateConditions — pure condition logic");

  const dealClosedWonBig: Record<string, unknown> = {
    stage: "CLOSED_WON",
    amount: 75000,
    title: "Jahresvertrag Beispiel GmbH",
  };
  const dealClosedWonSmall: Record<string, unknown> = {
    stage: "CLOSED_WON",
    amount: 1200,
  };
  const dealNegotiation: Record<string, unknown> = {
    stage: "NEGOTIATION",
    amount: 75000,
  };

  const matchesExactBrief: Condition[] = [
    { field: "stage", operator: "equals", value: "CLOSED_WON" },
    { field: "amount", operator: "greaterThan", value: 50000 },
  ];

  assert(
    "CLOSED_WON + amount 75000 matches the brief's exact example conditions",
    evaluateConditions(matchesExactBrief, dealClosedWonBig) === true
  );
  assert(
    "CLOSED_WON + amount 1200 does NOT match (amount too low)",
    evaluateConditions(matchesExactBrief, dealClosedWonSmall) === false
  );
  assert(
    "NEGOTIATION stage does NOT match even with amount 75000",
    evaluateConditions(matchesExactBrief, dealNegotiation) === false
  );

  assert(
    "notEquals operator",
    evaluateConditions(
      [{ field: "stage", operator: "notEquals", value: "LEAD" }],
      dealClosedWonBig
    ) === true
  );
  assert(
    "lessThan operator",
    evaluateConditions(
      [{ field: "amount", operator: "lessThan", value: 2000 }],
      dealClosedWonSmall
    ) === true
  );
  assert(
    "contains operator on a string field",
    evaluateConditions(
      [{ field: "title", operator: "contains", value: "beispiel" }],
      dealClosedWonBig
    ) === true
  );
  assert(
    "empty condition list is treated as always-true",
    evaluateConditions([], dealClosedWonSmall) === true
  );
}

// --- In-memory mock Prisma client ------------------------------------------
// Only implements the methods the engine + built-in action executors touch.
function createMockDb(workflowRows: unknown[]) {
  const calls = {
    onboardingProjectCreate: [] as unknown[],
    taskCreate: [] as unknown[],
  };

  const db = {
    workflowDefinition: {
      findMany: async (_args: unknown) => workflowRows,
    },
    onboardingProject: {
      findFirst: async (_args: unknown) => null,
      create: async (args: { data: unknown }) => {
        calls.onboardingProjectCreate.push(args.data);
        return { id: "mock-onboarding-id", ...(args.data as object) };
      },
    },
    task: {
      create: async (args: { data: unknown }) => {
        calls.taskCreate.push(args.data);
        return { id: "mock-task-id", ...(args.data as object) };
      },
    },
  };

  return { db, calls };
}

async function testActionDispatchWithoutWebhook() {
  console.log("\n[2] runWorkflowsForEvent — action dispatch (createRecord + assignTask)");

  // Exactly the brief's example WorkflowDefinition shape.
  const workflowRow = {
    id: "wf-1",
    name: "Onboarding bei Gewinn eines Großdeals",
    triggerEntity: "DEAL",
    triggerEvent: "STATUS_CHANGED",
    isActive: true,
    conditions: [
      { field: "stage", operator: "equals", value: "CLOSED_WON" },
      { field: "amount", operator: "greaterThan", value: 50000 },
    ],
    actions: [
      { type: "createRecord", config: { model: "OnboardingProject" } },
      { type: "assignTask", config: { title: "Kickoff-Call mit Kunde planen" } },
    ],
  };

  const { db, calls } = createMockDb([workflowRow]);

  const result = await runWorkflowsForEvent(db as never, {
    entity: "DEAL",
    event: "STATUS_CHANGED",
    before: { stage: "NEGOTIATION", amount: 75000 },
    after: { id: "deal-123", title: "Jahresvertrag Beispiel GmbH", stage: "CLOSED_WON", amount: 75000 },
  });

  assert("exactly one workflow matched", result.matchedWorkflows === 1);
  assert("exactly two actions executed", result.executedActions === 2);
  assert(
    "createRecord action actually called db.onboardingProject.create once",
    calls.onboardingProjectCreate.length === 1
  );
  assert(
    "the created OnboardingProject is linked to the triggering deal",
    (calls.onboardingProjectCreate[0] as { dealId: string }).dealId === "deal-123"
  );
  assert(
    "assignTask action actually called db.task.create once",
    calls.taskCreate.length === 1
  );
  assert(
    "the created Task has the configured title",
    (calls.taskCreate[0] as { title: string }).title === "Kickoff-Call mit Kunde planen"
  );
}

async function testWorkflowDoesNotFireWhenConditionsDontMatch() {
  console.log("\n[3] runWorkflowsForEvent — no match means no actions run");

  const workflowRow = {
    id: "wf-1",
    name: "Onboarding bei Gewinn eines Großdeals",
    triggerEntity: "DEAL",
    triggerEvent: "STATUS_CHANGED",
    isActive: true,
    conditions: [
      { field: "stage", operator: "equals", value: "CLOSED_WON" },
      { field: "amount", operator: "greaterThan", value: 50000 },
    ],
    actions: [{ type: "createRecord", config: { model: "OnboardingProject" } }],
  };
  const { db, calls } = createMockDb([workflowRow]);

  const result = await runWorkflowsForEvent(db as never, {
    entity: "DEAL",
    event: "STATUS_CHANGED",
    before: { stage: "NEGOTIATION", amount: 1000 },
    after: { id: "deal-456", stage: "CLOSED_WON", amount: 1000 }, // too small
  });

  assert("no workflow matched (amount too low)", result.matchedWorkflows === 0);
  assert("no actions executed", result.executedActions === 0);
  assert("db.onboardingProject.create was never called", calls.onboardingProjectCreate.length === 0);
}

async function testSendWebhookActionFiresARealHttpRequest() {
  console.log("\n[4] runWorkflowsForEvent — sendWebhook performs a real HTTP POST");

  // Spin up a throwaway local HTTP server so we can prove the engine's
  // sendWebhook action performs an actual fetch() call end-to-end, not a
  // mocked/fake one.
  let receivedBody: string | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      receivedBody = Buffer.concat(chunks).toString("utf-8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/webhook`;

  // The SSRF guard (#22) blocks loopback targets unless allowlisted. Allow
  // exactly this script's random port, in-process only (never via .env), and
  // restore the previous value afterwards.
  const savedAllowedHosts = process.env.WEBHOOK_ALLOWED_HOSTS;
  process.env.WEBHOOK_ALLOWED_HOSTS = [savedAllowedHosts, `127.0.0.1:${port}`]
    .filter(Boolean)
    .join(",");

  const workflowRow = {
    id: "wf-2",
    name: "Webhook-Test",
    triggerEntity: "DEAL",
    triggerEvent: "STATUS_CHANGED",
    isActive: true,
    conditions: [],
    actions: [{ type: "sendWebhook", config: { url } }],
  };
  const { db } = createMockDb([workflowRow]);

  let result: Awaited<ReturnType<typeof runWorkflowsForEvent>>;
  try {
    result = await runWorkflowsForEvent(db as never, {
      entity: "DEAL",
      event: "STATUS_CHANGED",
      after: { id: "deal-789", stage: "CLOSED_WON", amount: 99999 },
    });
  } finally {
    if (savedAllowedHosts === undefined) delete process.env.WEBHOOK_ALLOWED_HOSTS;
    else process.env.WEBHOOK_ALLOWED_HOSTS = savedAllowedHosts;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert("workflow with no conditions always matches", result.matchedWorkflows === 1);
  assert("sendWebhook action executed", result.executedActions === 1);
  assert("the local test server actually received the POST body", receivedBody !== null);
  if (receivedBody) {
    const parsed = JSON.parse(receivedBody);
    assert("posted payload contains the triggering entityId", parsed.entityId === "deal-789");
  }
}

async function testUnknownActionTypeIsSkippedGracefully() {
  console.log("\n[5] runWorkflowsForEvent — unknown action type is skipped, not thrown");

  const workflowRow = {
    id: "wf-3",
    name: "Broken workflow",
    triggerEntity: "PERSON",
    triggerEvent: "CREATED",
    isActive: true,
    conditions: [],
    actions: [{ type: "thisActionDoesNotExist", config: {} }],
  };
  const { db } = createMockDb([workflowRow]);

  const result = await runWorkflowsForEvent(db as never, {
    entity: "PERSON",
    event: "CREATED",
    after: { id: "person-1" },
  });

  assert("workflow matched (empty conditions)", result.matchedWorkflows === 1);
  assert("unknown action type executed 0 actions (skipped, no throw)", result.executedActions === 0);
}

async function main() {
  await testEvaluateConditions();
  await testActionDispatchWithoutWebhook();
  await testWorkflowDoesNotFireWhenConditionsDontMatch();
  await testSendWebhookActionFiresARealHttpRequest();
  await testUnknownActionTypeIsSkippedGracefully();

  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main();
