import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CustomFieldValueError,
  toCustomFieldColumns,
} from "../../src/server/customFields/values";

// Run with: npm run test:unit

const EMPTY = { valueText: null, valueNumber: null, valueDate: null, valueBoolean: null };

function rejects(type: Parameters<typeof toCustomFieldColumns>[0], raw: unknown, pattern: RegExp) {
  assert.throws(
    () => toCustomFieldColumns(type, raw, "Feld"),
    (err: unknown) => err instanceof CustomFieldValueError && pattern.test(err.message)
  );
}

describe("toCustomFieldColumns (#28)", () => {
  it("clears the value for null/undefined and blank non-text input", () => {
    for (const type of ["TEXT", "NUMBER", "DATE", "BOOLEAN", "RELATION", "FORMULA"] as const) {
      assert.deepEqual(toCustomFieldColumns(type, null, "Feld"), EMPTY);
      assert.deepEqual(toCustomFieldColumns(type, undefined, "Feld"), EMPTY);
    }
    for (const type of ["NUMBER", "DATE", "BOOLEAN"] as const) {
      assert.deepEqual(toCustomFieldColumns(type, "  ", "Feld"), EMPTY);
    }
  });

  it("stores text-like types as text", () => {
    assert.equal(toCustomFieldColumns("TEXT", "Hallo", "Feld").valueText, "Hallo");
    assert.equal(toCustomFieldColumns("RELATION", "cuid123", "Feld").valueText, "cuid123");
    assert.equal(toCustomFieldColumns("FORMULA", 42, "Feld").valueText, "42");
    rejects("TEXT", { a: 1 }, /muss ein Text sein/);
  });

  it("parses BOOLEAN strings instead of using Boolean(value)", () => {
    const bool = (raw: unknown) => toCustomFieldColumns("BOOLEAN", raw, "Feld").valueBoolean;
    assert.equal(bool("false"), false);
    assert.equal(bool("0"), false);
    assert.equal(bool("Nein"), false);
    assert.equal(bool(false), false);
    assert.equal(bool(0), false);
    assert.equal(bool("true"), true);
    assert.equal(bool(" TRUE "), true);
    assert.equal(bool(1), true);
    rejects("BOOLEAN", "vielleicht", /kein gültiger Ja\/Nein-Wert/);
    rejects("BOOLEAN", 2, /kein gültiger Ja\/Nein-Wert/);
  });

  it("parses NUMBER strictly", () => {
    const num = (raw: unknown) => toCustomFieldColumns("NUMBER", raw, "Feld").valueNumber;
    assert.equal(num(42.5), 42.5);
    assert.equal(num("42.5"), 42.5);
    assert.equal(num("42,5"), 42.5);
    assert.equal(num("-1e3"), -1000);
    rejects("NUMBER", "abc", /^Feld: „abc“ ist keine gültige Zahl\.$/);
    rejects("NUMBER", "12abc", /keine gültige Zahl/);
    rejects("NUMBER", "0x10", /keine gültige Zahl/);
    rejects("NUMBER", "Infinity", /keine gültige Zahl/);
    rejects("NUMBER", Number.NaN, /keine gültige Zahl/);
    rejects("NUMBER", true, /keine gültige Zahl/);
  });

  it("parses DATE as calendar day or ISO timestamp", () => {
    const date = (raw: unknown) => toCustomFieldColumns("DATE", raw, "Feld").valueDate?.toISOString();
    assert.equal(date("2026-12-24"), "2026-12-24T00:00:00.000Z");
    assert.equal(date("2026-12-24T10:30:00.000Z"), "2026-12-24T10:30:00.000Z");
    assert.equal(date("2028-02-29"), "2028-02-29T00:00:00.000Z");
    rejects("DATE", "kein-datum", /„kein-datum“ ist kein gültiges Datum/);
    rejects("DATE", "2026-02-31", /kein gültiges Datum/);
    rejects("DATE", "2026-13-01", /kein gültiges Datum/);
    rejects("DATE", "24.12.2026", /kein gültiges Datum/);
    rejects("DATE", 1766534400000, /kein gültiges Datum/);
  });
});
