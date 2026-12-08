import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConditionValue, parseNumber } from "../../src/lib/conditionValue";
import { evaluateCondition, evaluateConditions } from "../../src/lib/conditions";

// Run with: npm run test:unit
// #26: condition values are typed per field, comparison follows the field type.

describe("parseConditionValue", () => {
  it("keeps numeric-looking text as string for text fields", () => {
    assert.equal(parseConditionValue("PERSON", "jobTitle", "4711"), "4711");
    assert.equal(parseConditionValue("PERSON", "phone", "0301234"), "0301234");
    assert.equal(parseConditionValue("DEAL", "title", "2026"), "2026");
    assert.equal(parseConditionValue("COMPANY", "name", "42"), "42");
    // Custom/unknown fields: no guessing.
    assert.equal(parseConditionValue("PERSON", "qaCustomKey", "1"), "1");
  });

  it("converts numeric columns to numbers", () => {
    assert.equal(parseConditionValue("PERSON", "leadScore", "50"), 50);
    assert.equal(parseConditionValue("DEAL", "amount", " 50000 "), 50000);
    assert.equal(parseConditionValue("DEAL", "amount", "1234,5"), 1234.5);
  });

  it("leaves unparsable input of numeric columns as text (server rejects/never matches)", () => {
    assert.equal(parseConditionValue("PERSON", "leadScore", "viel"), "viel");
    assert.equal(parseConditionValue("PERSON", "leadScore", ""), "");
  });

  it("entity matters: amount is numeric only for deals", () => {
    assert.equal(parseConditionValue("PERSON", "amount", "5"), "5");
  });

  it("parseNumber rejects non-finite and empty input", () => {
    assert.equal(parseNumber("Infinity"), null);
    assert.equal(parseNumber("  "), null);
    assert.equal(parseNumber("1e3"), 1000);
  });
});

describe("evaluateCondition (typed comparison)", () => {
  const person = { jobTitle: "4711", leadScore: 30, firstName: "QA", active: true };

  it("matches string fields against string and legacy number values", () => {
    assert.equal(evaluateCondition({ field: "jobTitle", operator: "equals", value: "4711" }, person), true);
    // Stored by the old form as a number.
    assert.equal(evaluateCondition({ field: "jobTitle", operator: "equals", value: 4711 }, person), true);
    assert.equal(evaluateCondition({ field: "jobTitle", operator: "notEquals", value: 4711 }, person), false);
    assert.equal(evaluateCondition({ field: "jobTitle", operator: "equals", value: "471" }, person), false);
  });

  it("compares number fields numerically, also with numeric strings", () => {
    assert.equal(evaluateCondition({ field: "leadScore", operator: "greaterThan", value: 10 }, person), true);
    assert.equal(evaluateCondition({ field: "leadScore", operator: "greaterThan", value: "10" }, person), true);
    assert.equal(evaluateCondition({ field: "leadScore", operator: "lessThan", value: "10" }, person), false);
    assert.equal(evaluateCondition({ field: "leadScore", operator: "equals", value: "30" }, person), true);
    assert.equal(evaluateCondition({ field: "leadScore", operator: "greaterThan", value: "abc" }, person), false);
  });

  it("handles booleans and missing values", () => {
    assert.equal(evaluateCondition({ field: "active", operator: "equals", value: "true" }, person), true);
    assert.equal(evaluateCondition({ field: "missing", operator: "equals", value: "x" }, person), false);
    assert.equal(evaluateCondition({ field: "missing", operator: "notEquals", value: "x" }, person), true);
  });

  it("evaluateConditions is still a logical AND", () => {
    const conds = [
      { field: "firstName", operator: "contains" as const, value: "qa" },
      { field: "leadScore", operator: "greaterThan" as const, value: 0 },
    ];
    assert.equal(evaluateConditions(conds, person), true);
    assert.equal(evaluateConditions([...conds, { field: "jobTitle", operator: "equals", value: "x" }], person), false);
  });
});
