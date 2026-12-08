import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runWorkflowsForEvent } from "../../src/server/workflow-engine/engine";
import { POST as trackPost } from "../../src/app/api/track/route";

// Run with: npm run test:unit
// #41: server log lines must not contain whole records or personal data.

const EMAIL = "qa+logprivacy@example.com";
const PHONE = "+49 30 1234567";
const after = { id: "person-1", firstName: "QA-Geheim", email: EMAIL, phone: PHONE };

let logs: string[];
const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };

beforeEach(() => {
  logs = [];
  const capture = (...args: unknown[]) =>
    void logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  console.log = console.info = console.warn = console.error = capture;
});

afterEach(() => Object.assign(console, saved));

function assertNoPersonalData() {
  const all = logs.join("\n");
  for (const secret of [EMAIL, PHONE, "QA-Geheim", "token=s3cr3t"]) {
    assert.ok(!all.includes(secret), `log contains ${secret}: ${all}`);
  }
}

function dbWith(actions: unknown[]) {
  return {
    workflowDefinition: {
      findMany: async () => [{ id: "wf-41", name: "QA-Geheim Workflow", conditions: [], actions }],
    },
  };
}

describe("sendWebhook logging (#41)", () => {
  it("without URL logs only workflow id and 'keine URL', not the record", async () => {
    const result = await runWorkflowsForEvent(dbWith([{ type: "sendWebhook", config: {} }]) as never, {
      entity: "PERSON",
      event: "CREATED",
      after,
    });

    assert.equal(result.executedActions, 1);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Workflow wf-41 sendWebhook \(PERSON person-1\): keine URL konfiguriert/);
    assertNoPersonalData();
  });

  it("a blocked target logs neither the record nor the URL's path/query", async () => {
    await runWorkflowsForEvent(
      dbWith([{ type: "sendWebhook", config: { url: "http://10.0.0.1/hook?token=s3cr3t" } }]) as never,
      { entity: "PERSON", event: "CREATED", after }
    );

    assert.equal(logs.length, 1);
    assert.match(logs[0], /Workflow wf-41 sendWebhook \(PERSON person-1\): Ziel blockiert/);
    assertNoPersonalData();
  });

  it("an unknown action type logs the workflow id, not its name", async () => {
    await runWorkflowsForEvent(dbWith([{ type: "nope", config: {} }]) as never, {
      entity: "PERSON",
      event: "CREATED",
      after,
    });

    assert.match(logs[0], /Workflow wf-41 references unknown action type "nope"/);
    assertNoPersonalData();
  });
});

describe("/api/track logging (#41)", () => {
  it("logs only the beacon's field names", async () => {
    const res = await trackPost(
      new Request("http://localhost/api/track", {
        method: "POST",
        body: JSON.stringify({ email: EMAIL, phone: PHONE, url: "https://example.com/?token=s3cr3t" }),
      })
    );

    assert.equal(res.status, 501);
    assert.match(logs[0], /fields: email, phone, url/);
    assertNoPersonalData();
  });
});
