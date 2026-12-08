import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Deal, PrismaClient } from "@prisma/client";
import { runWorkflowsForEvent } from "../../src/server/workflow-engine/engine";
import { exportDealToErp } from "../../src/server/erp/exportDeal";
import { describeError } from "../../src/server/describeError";
import { createRecord } from "../../src/server/workflow-engine/actions/createRecord";
import { hasBeenClosedWon } from "../../src/server/deals/closedWon";

// Run with: npm run test:unit
// Fake Prisma clients only — these tests never touch the database or network.

const SECRET = "QA-secret-title";
const after = { id: "deal-1", title: SECRET, stage: "CLOSED_WON" };

function fkError() {
  return Object.assign(
    new Error(
      "\nInvalid `ctx.db.task.create()` invocation:\n\n  data: { title: \"" +
        SECRET +
        "\" }\n\nForeign key constraint violated on the constraint: `Task_assignedToId_fkey`"
    ),
    { name: "PrismaClientKnownRequestError", code: "P2003" }
  );
}

let errors: string[];
let infos: string[];
let savedError: typeof console.error;
let savedWarn: typeof console.warn;
let savedInfo: typeof console.info;

beforeEach(() => {
  errors = [];
  infos = [];
  savedError = console.error;
  savedWarn = console.warn;
  savedInfo = console.info;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  console.warn = () => {};
  console.info = (...args: unknown[]) => void infos.push(args.map(String).join(" "));
});

afterEach(() => {
  console.error = savedError;
  console.warn = savedWarn;
  console.info = savedInfo;
});

describe("describeError", () => {
  it("keeps only name, code and the last message line", () => {
    assert.equal(
      describeError(fkError()),
      "PrismaClientKnownRequestError P2003: Foreign key constraint violated on the constraint: `Task_assignedToId_fkey`"
    );
  });

  it("bounds the length and handles non-Error values", () => {
    assert.equal(describeError(new Error("x".repeat(1000))).length, 300);
    assert.equal(describeError("boom"), "boom");
  });
});

describe("runWorkflowsForEvent", () => {
  it("isolates a failing action: later actions, other workflows and the caller continue", async () => {
    const ran: string[] = [];
    const db = {
      workflowDefinition: {
        findMany: async () => [
          {
            id: "wf-a",
            name: "A",
            conditions: [],
            actions: [
              { type: "assignTask", config: { assignedToId: "no-such-user" } },
              { type: "createRecord", config: { model: "OnboardingProject" } },
            ],
          },
          {
            id: "wf-b",
            name: "B",
            conditions: [],
            actions: [{ type: "createRecord", config: { model: "OnboardingProject" } }],
          },
        ],
      },
      task: {
        create: async () => {
          throw fkError();
        },
      },
      onboardingProject: {
        findFirst: async () => null,
        create: async ({ data }: { data: { dealId: string } }) => {
          ran.push(data.dealId);
          return {};
        },
      },
    } as unknown as PrismaClient;

    const result = await runWorkflowsForEvent(db, { entity: "DEAL", event: "STATUS_CHANGED", after });

    assert.deepEqual(result, { matchedWorkflows: 2, executedActions: 2, failedActions: 1 });
    assert.deepEqual(ran, ["deal-1", "deal-1"]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Workflow wf-a action "assignTask" failed on DEAL deal-1/);
    assert.match(errors[0], /P2003: Foreign key constraint violated/);
    assert.doesNotMatch(errors[0], new RegExp(SECRET));
  });

  it("does not throw when loading workflows fails", async () => {
    const db = {
      workflowDefinition: {
        findMany: async () => {
          throw new Error("connection lost");
        },
      },
    } as unknown as PrismaClient;

    const result = await runWorkflowsForEvent(db, { entity: "DEAL", event: "STATUS_CHANGED", after });

    assert.deepEqual(result, { matchedWorkflows: 0, executedActions: 0, failedActions: 0 });
    assert.match(errors[0], /Loading workflows for DEAL\/STATUS_CHANGED failed/);
  });

  it("skips unknown and prototype action types and tolerates non-array actions", async () => {
    const db = {
      workflowDefinition: {
        findMany: async () => [
          { id: "wf-c", name: "C", conditions: [], actions: [{ type: "constructor", config: {} }, { type: "nope" }] },
          { id: "wf-d", name: "D", conditions: [], actions: { type: "assignTask" } },
        ],
      },
    } as unknown as PrismaClient;

    const result = await runWorkflowsForEvent(db, { entity: "DEAL", event: "STATUS_CHANGED", after });

    assert.deepEqual(result, { matchedWorkflows: 2, executedActions: 0, failedActions: 0 });
    assert.deepEqual(errors, []);
  });
});

describe("exportDealToErp", () => {
  const deal = {
    id: "deal-1",
    title: SECRET,
    amount: 1,
    stage: "CLOSED_WON",
    companyId: null,
    personId: null,
    closedAt: new Date("2026-12-08T10:00:00Z"),
  } as unknown as Deal;

  let savedUrl: string | undefined;
  let savedFetch: typeof fetch;
  beforeEach(() => {
    savedUrl = process.env.ERP_WEBHOOK_URL;
    savedFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = savedFetch;
    if (savedUrl === undefined) delete process.env.ERP_WEBHOOK_URL;
    else process.env.ERP_WEBHOOK_URL = savedUrl;
  });

  it("does not throw when the log row cannot be created", async () => {
    const db = {
      erpExportLog: {
        findFirst: async () => null,
        create: async () => {
          throw new Error("db down");
        },
      },
    } as unknown as PrismaClient;

    await exportDealToErp(db, deal);

    assert.match(errors[0], /Could not create ErpExportLog for deal deal-1/);
  });

  it("marks the log FAILED on a network error and never throws", async () => {
    const updates: Record<string, unknown>[] = [];
    const db = {
      erpExportLog: {
        findFirst: async () => null,
        create: async () => ({ id: "log-1" }),
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          return {};
        },
      },
    } as unknown as PrismaClient;
    process.env.ERP_WEBHOOK_URL = "http://erp.invalid/unit";
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    await exportDealToErp(db, deal);

    assert.equal(updates.length, 1);
    assert.equal(updates[0].status, "FAILED");
  });

  it("does not throw when marking the log FAILED fails too", async () => {
    const db = {
      erpExportLog: {
        findFirst: async () => null,
        create: async () => ({ id: "log-1" }),
        update: async () => {
          throw new Error("db down");
        },
      },
    } as unknown as PrismaClient;
    process.env.ERP_WEBHOOK_URL = "http://erp.invalid/unit";
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    await exportDealToErp(db, deal);

    assert.match(errors.at(-1) ?? "", /Could not mark ErpExportLog log-1 as FAILED/);
  });

  it("skips the export when a SENT or PENDING log already exists", async () => {
    let where: unknown;
    let created = 0;
    let fetched = 0;
    const db = {
      erpExportLog: {
        findFirst: async (args: { where: unknown }) => {
          where = args.where;
          return { id: "log-0", status: "SENT" };
        },
        create: async () => {
          created += 1;
          return { id: "log-1" };
        },
      },
    } as unknown as PrismaClient;
    process.env.ERP_WEBHOOK_URL = "http://erp.invalid/unit";
    globalThis.fetch = (async () => {
      fetched += 1;
      return new Response("ok");
    }) as typeof fetch;

    await exportDealToErp(db, deal);

    assert.deepEqual(where, { dealId: "deal-1", status: { in: ["SENT", "PENDING"] } });
    assert.equal(created, 0);
    assert.equal(fetched, 0);
    assert.match(infos[0], /Deal deal-1 already exported \(ErpExportLog log-0, SENT\)/);
  });

  it("retries when only FAILED logs exist", async () => {
    const updates: Record<string, unknown>[] = [];
    let fetched = 0;
    const db = {
      erpExportLog: {
        // The status filter excludes FAILED rows, so the lookup finds nothing.
        findFirst: async () => null,
        create: async () => ({ id: "log-2" }),
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          return {};
        },
      },
    } as unknown as PrismaClient;
    process.env.ERP_WEBHOOK_URL = "http://erp.invalid/unit";
    globalThis.fetch = (async () => {
      fetched += 1;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await exportDealToErp(db, deal);

    assert.equal(fetched, 1);
    assert.equal(updates[0].status, "SENT");
  });

  it("does not throw and does not export when the lookup fails", async () => {
    let created = 0;
    const db = {
      erpExportLog: {
        findFirst: async () => {
          throw new Error("db down");
        },
        create: async () => {
          created += 1;
          return { id: "log-1" };
        },
      },
    } as unknown as PrismaClient;

    await exportDealToErp(db, deal);

    assert.equal(created, 0);
    assert.match(errors[0], /Could not check previous exports for deal deal-1/);
  });
});

describe("createRecord(OnboardingProject)", () => {
  it("creates no second project for the same deal", async () => {
    const createdFor: string[] = [];
    let existing: { id: string } | null = null;
    const db = {
      onboardingProject: {
        findFirst: async ({ where }: { where: { dealId: string } }) =>
          where.dealId === "deal-1" ? existing : null,
        create: async ({ data }: { data: { dealId: string } }) => {
          createdFor.push(data.dealId);
          existing = { id: "op-1" };
          return existing;
        },
      },
    } as unknown as PrismaClient;
    const ctx = { db, entity: "DEAL" as const, entityId: "deal-1", after };

    await createRecord({ model: "OnboardingProject" }, ctx);
    await createRecord({ model: "OnboardingProject" }, ctx);

    assert.deepEqual(createdFor, ["deal-1"]);
    assert.match(infos[0], /OnboardingProject op-1 already exists for deal deal-1/);
  });
});

describe("hasBeenClosedWon", () => {
  function fakeDb(exports: number, projects: number) {
    return {
      erpExportLog: { count: async () => exports },
      onboardingProject: { count: async () => projects },
    } as unknown as PrismaClient;
  }

  it("is true once any export log (even FAILED) or onboarding project exists", async () => {
    assert.equal(await hasBeenClosedWon(fakeDb(0, 0), "deal-1"), false);
    assert.equal(await hasBeenClosedWon(fakeDb(1, 0), "deal-1"), true);
    assert.equal(await hasBeenClosedWon(fakeDb(0, 1), "deal-1"), true);
  });
});
