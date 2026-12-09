import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TRPCError } from "@trpc/server";
import { appRouter } from "../../src/server/api/root";
import type { TRPCContext } from "../../src/server/api/trpc";
import { canManageConfig, CONFIG_ROLES } from "../../src/lib/permissions";

// Run with: npm run test:unit
// #57: every tRPC mutation is classified here. A new mutation fails this test
// until it is added to CONFIG or OPEN — so nobody ships a config endpoint
// without a role decision. No database, no network: the db stub throws, and
// inputs are invalid on purpose, so a call either stops at the role gate
// (FORBIDDEN) or right behind it (BAD_REQUEST).

/** Configuration: data model, validation rules, workflows, integrations. */
const CONFIG = [
  "customField.createDefinition",
  "validationRule.create",
  "workflow.create",
  "workflow.toggleActive",
  "sipgate.sync",
] as const;

/** Day-to-day CRM work, open to every logged-in role (auth.* is public). */
const OPEN = [
  "auth.login",
  "auth.logout",
  "person.create",
  "person.update",
  "company.create",
  "company.update",
  "deal.create",
  "deal.update",
  "task.create",
  "task.toggleDone",
  "calls.create",
  "activityEvent.create",
  "smartView.create",
  "customField.upsertValue",
  "sequence.create",
  "sequence.enroll",
  "document.create",
] as const;

const ROLES = ["ADMIN", "SALES_MANAGER", "SALES_REP"] as const;

const dbStub = new Proxy(
  {},
  {
    get() {
      throw new Error("db must not be touched in this test");
    },
  }
) as TRPCContext["db"];

function caller(role: string) {
  return appRouter.createCaller({
    db: dbStub,
    session: { userId: "u-57", email: "qa@example.com", name: "QA", role, tokenVersion: 0 },
  });
}

/** No zod schema in this app accepts a symbol → BAD_REQUEST once past the gate. */
const INVALID_INPUT = Symbol("invalid");

async function callMutation(role: string, path: string): Promise<TRPCError> {
  const [router, proc] = path.split(".");
  const fn = (caller(role) as unknown as Record<string, Record<string, (i: unknown) => Promise<unknown>>>)[
    router
  ][proc];
  try {
    await fn(INVALID_INPUT);
  } catch (err) {
    assert.ok(err instanceof TRPCError, `${path}: expected TRPCError, got ${String(err)}`);
    return err;
  }
  assert.fail(`${path} unexpectedly succeeded`);
}

const mutations = Object.entries(appRouter._def.procedures as unknown as Record<string, { _def: { type: string } }>)
  .filter(([, p]) => p._def.type === "mutation")
  .map(([path]) => path)
  .sort();

describe("role matrix (#57)", () => {
  it("classifies every mutation exactly once", () => {
    assert.deepEqual(mutations, [...CONFIG, ...OPEN].sort());
  });

  it("only ADMIN may manage configuration (SALES_MANAGER pending founder decision)", () => {
    assert.deepEqual([...CONFIG_ROLES], ["ADMIN"]);
    assert.deepEqual(
      ROLES.filter((r) => canManageConfig(r)),
      ["ADMIN"]
    );
    assert.equal(canManageConfig(undefined), false);
    assert.equal(canManageConfig("admin"), false);
  });

  for (const role of ["SALES_MANAGER", "SALES_REP"]) {
    for (const path of CONFIG) {
      it(`${role}: ${path} → FORBIDDEN`, async () => {
        const err = await callMutation(role, path);
        assert.equal(err.code, "FORBIDDEN");
      });
    }
  }

  // sipgate.sync takes no input, so ADMIN would really run it (network) —
  // covered by tests/e2e/live/b-sipgate.spec.ts instead.
  for (const path of CONFIG.filter((p) => p !== "sipgate.sync")) {
    it(`ADMIN: ${path} passes the role gate`, async () => {
      const err = await callMutation("ADMIN", path);
      assert.equal(err.code, "BAD_REQUEST");
    });
  }

  for (const role of ["SALES_REP", "SALES_MANAGER"]) {
    for (const path of OPEN.filter((p) => !p.startsWith("auth."))) {
      it(`${role}: ${path} passes the role gate`, async () => {
        const err = await callMutation(role, path);
        assert.equal(err.code, "BAD_REQUEST", `${path}: ${err.message}`);
      });
    }
  }
});
