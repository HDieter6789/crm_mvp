import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clearable, definedOnly } from "../../src/server/api/clearable";

// Run with: npm run test:unit

describe("clearable", () => {
  it("keeps undefined so Prisma leaves the column unchanged", () => {
    assert.equal(clearable(undefined), undefined);
  });

  it("turns null, empty and blank strings into null", () => {
    assert.equal(clearable(null), null);
    assert.equal(clearable(""), null);
    assert.equal(clearable("   "), null);
  });

  it("passes real values through untouched", () => {
    assert.equal(clearable("qa+1@example.com"), "qa+1@example.com");
    assert.equal(clearable(" x "), " x ");
    assert.equal(clearable(0), 0);
    assert.equal(clearable(false), false);
  });
});

describe("definedOnly", () => {
  it("drops undefined keys but keeps null so a stored row overlay clears fields", () => {
    const stored = { email: "qa+1@example.com", phone: "1", jobTitle: "QA" };
    const overlay = definedOnly({ email: null, phone: undefined, jobTitle: "Lead" });
    assert.deepEqual(overlay, { email: null, jobTitle: "Lead" });
    assert.deepEqual({ ...stored, ...overlay }, { email: null, phone: "1", jobTitle: "Lead" });
  });
});
