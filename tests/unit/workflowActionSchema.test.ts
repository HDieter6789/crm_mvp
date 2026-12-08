import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { germanZodErrorMap } from "../../src/lib/zodGerman";
import { actionSchema } from "../../src/server/workflow-engine/actionSchema";
import { actionRegistry } from "../../src/server/workflow-engine/actionRegistry";

// Run with: npm run test:unit

z.config({ customError: germanZodErrorMap });

function issues(input: unknown) {
  const result = actionSchema.safeParse(input);
  assert.equal(result.success, false, "expected the action to be rejected");
  return result.error!.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

describe("workflow actionSchema (#27)", () => {
  it("accepts every registered action type with a valid config", () => {
    const valid = {
      assignTask: { title: "Kickoff", assignedToId: "user-1" },
      createRecord: { model: "OnboardingProject" },
      sendWebhook: { url: "https://example.com/hook" },
    };
    assert.deepEqual(Object.keys(valid).sort(), Object.keys(actionRegistry).sort());
    for (const [type, config] of Object.entries(valid)) {
      assert.equal(actionSchema.safeParse({ type, config }).success, true, type);
    }
  });

  it("keeps the seed/UI defaults valid (optional assignee, empty webhook URL)", () => {
    assert.equal(actionSchema.safeParse({ type: "assignTask", config: { title: "Follow-up" } }).success, true);
    assert.equal(actionSchema.safeParse({ type: "assignTask" }).success, true);
    assert.equal(actionSchema.safeParse({ type: "sendWebhook", config: { url: "" } }).success, true);
  });

  it("rejects unknown action types with a readable message", () => {
    const [issue] = issues({ type: "doesNotExist", config: {} });
    assert.equal(issue.path, "type");
    assert.match(issue.message, /unbekannter Aktionstyp „doesNotExist“/);
    assert.match(issue.message, /createRecord, assignTask, sendWebhook/);
  });

  it("does not treat Object.prototype keys as action types", () => {
    assert.equal(issues({ type: "toString", config: {} })[0].path, "type");
  });

  it("requires a supported model for createRecord", () => {
    assert.deepEqual(issues({ type: "createRecord", config: {} }), [
      { path: "config.model", message: "ist erforderlich" },
    ]);
    assert.match(issues({ type: "createRecord", config: { model: "Invoice" } })[0].message, /„Invoice“ wird nicht unterstützt/);
  });

  it("type-checks assignTask and sendWebhook config values", () => {
    assert.equal(issues({ type: "assignTask", config: { assignedToId: 42 } })[0].path, "config.assignedToId");
    assert.equal(issues({ type: "assignTask", config: { title: "  " } })[0].path, "config.title");
    assert.equal(issues({ type: "sendWebhook", config: { url: 1 } })[0].path, "config.url");
  });
});
