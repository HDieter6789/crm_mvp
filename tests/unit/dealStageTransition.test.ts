import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Deal, DealStage, PrismaClient } from "@prisma/client";
import {
  closedAtForStage,
  runDealStageSideEffects,
  type StageTransitionDeps,
} from "../../src/server/deals/stageTransition";

// Run with: npm run test:unit
// Fake dependencies only — these tests never touch the database or network.

const db = {} as PrismaClient;

function deal(stage: DealStage): Deal {
  return {
    id: "deal-1",
    title: "QA deal",
    amount: 60000,
    stage,
    companyId: null,
    personId: null,
    closedAt: stage === "CLOSED_WON" || stage === "CLOSED_LOST" ? new Date() : null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as Deal;
}

/** Records every side effect; `wonBefore` / `fail` steer the fakes. */
function fakeDeps(opts: { wonBefore?: boolean; fail?: boolean } = {}) {
  const calls: string[] = [];
  const events: unknown[] = [];
  const deps: StageTransitionDeps = {
    hasBeenClosedWon: async () => {
      calls.push("hasBeenClosedWon");
      if (opts.fail) throw new Error("win check down");
      return opts.wonBefore ?? false;
    },
    runWorkflowsForEvent: async (_db, params) => {
      calls.push(`workflows:${params.event}`);
      events.push(params);
      if (opts.fail) throw new Error("engine down");
      return { matchedWorkflows: 0, executedActions: 0, failedActions: 0 };
    },
    exportDealToErp: async () => {
      calls.push("erp");
      if (opts.fail) throw new Error("erp down");
    },
  };
  return { deps, calls, events };
}

let errors: string[];
const origError = console.error;
const origInfo = console.info;
beforeEach(() => {
  errors = [];
  console.error = (msg: string) => errors.push(msg);
  console.info = () => {};
});
afterEach(() => {
  console.error = origError;
  console.info = origInfo;
});

describe("closedAtForStage", () => {
  it("now for closing stages, null for open ones, undefined without stage", () => {
    for (const stage of ["CLOSED_WON", "CLOSED_LOST"] as const) {
      assert.ok(closedAtForStage(stage) instanceof Date, stage);
    }
    for (const stage of ["LEAD", "QUALIFIED", "PROPOSAL", "NEGOTIATION"] as const) {
      assert.equal(closedAtForStage(stage), null, stage);
    }
    assert.equal(closedAtForStage(undefined), undefined);
  });
});

describe("runDealStageSideEffects — create (#106)", () => {
  it("created as CLOSED_WON: workflows (STATUS_CHANGED, no before) + ERP export", async () => {
    const { deps, calls, events } = fakeDeps();
    const after = deal("CLOSED_WON");
    await runDealStageSideEffects(db, { before: null, after, source: "deal.create" }, deps);
    assert.deepEqual(calls, ["hasBeenClosedWon", "workflows:STATUS_CHANGED", "erp"]);
    assert.deepEqual(events[0], { entity: "DEAL", event: "STATUS_CHANGED", before: undefined, after });
  });

  it("created as CLOSED_LOST: workflows, no ERP export", async () => {
    const { deps, calls } = fakeDeps();
    await runDealStageSideEffects(db, { before: null, after: deal("CLOSED_LOST"), source: "deal.create" }, deps);
    assert.deepEqual(calls, ["workflows:STATUS_CHANGED"]);
  });

  it("created with an open stage: nothing runs", async () => {
    for (const stage of ["LEAD", "QUALIFIED", "PROPOSAL", "NEGOTIATION"] as const) {
      const { deps, calls } = fakeDeps();
      await runDealStageSideEffects(db, { before: null, after: deal(stage), source: "deal.create" }, deps);
      assert.deepEqual(calls, [], stage);
    }
  });
});

describe("runDealStageSideEffects — update (unchanged behaviour)", () => {
  it("stage change to CLOSED_WON: workflows with before/after + ERP export", async () => {
    const { deps, calls, events } = fakeDeps();
    const before = deal("NEGOTIATION");
    const after = deal("CLOSED_WON");
    await runDealStageSideEffects(db, { before, after, source: "deal.update" }, deps);
    assert.deepEqual(calls, ["hasBeenClosedWon", "workflows:STATUS_CHANGED", "erp"]);
    assert.equal((events[0] as { before: unknown }).before, before);
  });

  it("stage change between open stages: workflows only", async () => {
    const { deps, calls } = fakeDeps();
    await runDealStageSideEffects(db, { before: deal("LEAD"), after: deal("QUALIFIED"), source: "deal.update" }, deps);
    assert.deepEqual(calls, ["workflows:STATUS_CHANGED"]);
  });

  it("same stage: nothing runs", async () => {
    const { deps, calls } = fakeDeps();
    await runDealStageSideEffects(db, { before: deal("CLOSED_WON"), after: deal("CLOSED_WON"), source: "deal.update" }, deps);
    assert.deepEqual(calls, []);
  });

  it("re-entering CLOSED_WON (#9): workflows skipped, ERP export still called (retries FAILED only)", async () => {
    const { deps, calls } = fakeDeps({ wonBefore: true });
    await runDealStageSideEffects(db, { before: deal("CLOSED_LOST"), after: deal("CLOSED_WON"), source: "deal.update" }, deps);
    assert.deepEqual(calls, ["hasBeenClosedWon", "erp"]);
  });
});

describe("runDealStageSideEffects — error isolation (#23)", () => {
  it("failing win check, workflows and ERP export never throw and don't stop each other", async () => {
    const { deps, calls } = fakeDeps({ fail: true });
    await runDealStageSideEffects(db, { before: null, after: deal("CLOSED_WON"), source: "deal.create" }, deps);
    assert.deepEqual(calls, ["hasBeenClosedWon", "workflows:STATUS_CHANGED", "erp"]);
    assert.equal(errors.length, 3);
    assert.ok(errors.every((e) => e.startsWith("[deal.create] ") && e.includes("deal-1")), errors.join("\n"));
  });
});
