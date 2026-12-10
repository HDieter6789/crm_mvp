import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { formatTrpcError, labelForPath } from "../../src/lib/formatTrpcError";
import { germanZodErrorMap } from "../../src/lib/zodGerman";

// Run with: npm run test:unit
// #25: readable German toast texts instead of raw Zod JSON.

z.config({ customError: germanZodErrorMap });

/** Mirrors the errorFormatter in src/server/api/trpc.ts. */
function trpcErrorFor(schema: z.ZodType, input: unknown) {
  const result = schema.safeParse(input);
  assert.equal(result.success, false);
  const error = result.error!;
  return {
    message: JSON.stringify(error.issues, null, 2),
    data: {
      zodError: {
        ...z.flattenError(error),
        issues: error.issues.map((i) => ({ path: i.path as (string | number)[], message: i.message })),
      },
    },
  };
}

describe("labelForPath", () => {
  it("translates keys and numbers array entries from 1", () => {
    assert.equal(labelForPath(["steps", 0, "dayOffset"]), "Schritt 1 – Tag");
    assert.equal(labelForPath(["filterConfig", "conditions", 1, "value"]), "Bedingung 2 – Wert");
    assert.equal(labelForPath(["amount"]), "Betrag");
    assert.equal(labelForPath(["unknownKey"]), "unknownKey");
    assert.equal(labelForPath([]), "");
  });
});

describe("formatTrpcError", () => {
  it("formats nested issues with label and German default message", () => {
    const schema = z.object({ steps: z.array(z.object({ dayOffset: z.number().int().min(0) })) });
    const err = trpcErrorFor(schema, { steps: [{ dayOffset: 0 }, { dayOffset: -1 }] });
    assert.equal(formatTrpcError(err), "Schritt 2 – Tag: muss ≥ 0 sein");
  });

  it("joins several issues and never returns JSON", () => {
    const schema = z.object({ title: z.string().min(1), amount: z.number().nonnegative() });
    const text = formatTrpcError(trpcErrorFor(schema, { title: "", amount: -5 }));
    assert.equal(text, "Titel: darf nicht leer sein; Betrag: muss ≥ 0 sein");
    assert.doesNotMatch(text, /"code"|\[/);
  });

  it("formats number limits with German digit grouping (#89 deal amount limit)", () => {
    const schema = z.object({ amount: z.number().nonnegative().max(1e12) });
    assert.equal(formatTrpcError(trpcErrorFor(schema, { amount: 1e308 })), "Betrag: muss ≤ 1.000.000.000.000 sein");
    assert.equal(formatTrpcError(trpcErrorFor(schema, { amount: 1e12 + 0.5 })), "Betrag: muss ≤ 1.000.000.000.000 sein");
    assert.equal(
      formatTrpcError(trpcErrorFor(z.object({ amount: z.number().gt(0.5) }), { amount: 0 })),
      "Betrag: muss > 0,5 sein"
    );
  });

  it("does not repeat the field name when the schema message already names it", () => {
    const schema = z.object({ fieldKey: z.string().regex(/^[a-z]+$/, "fieldKey muss klein geschrieben sein.") });
    assert.equal(formatTrpcError(trpcErrorFor(schema, { fieldKey: "1-X" })), "fieldKey muss klein geschrieben sein.");
  });

  it("covers type, enum and format issues in German", () => {
    const schema = z.object({
      name: z.string(),
      stage: z.enum(["LEAD", "QUALIFIED"]),
      email: z.email(),
      dayOffset: z.number().int(),
    });
    const text = formatTrpcError(trpcErrorFor(schema, { stage: "X", email: "kaputt", dayOffset: 1.5 }));
    assert.equal(
      text,
      "Name: ist erforderlich; Phase: muss einer der Werte LEAD, QUALIFIED sein; " +
        "E-Mail: ist keine gültige E-Mail-Adresse; Tag: muss eine ganze Zahl sein"
    );
  });

  it("falls back to a JSON issue array in message (no zodError)", () => {
    const raw = JSON.stringify([{ code: "too_small", path: ["amount"], message: "muss ≥ 0 sein" }]);
    assert.equal(formatTrpcError({ message: raw, data: { zodError: null } }), "Betrag: muss ≥ 0 sein");
  });

  it("passes non-validation messages through", () => {
    assert.equal(formatTrpcError({ message: "Person nicht gefunden.", data: { zodError: null } }), "Person nicht gefunden.");
    assert.equal(formatTrpcError({ message: "[kein JSON" }), "[kein JSON");
    assert.equal(formatTrpcError({ message: "" }), "Unbekannter Fehler.");
  });
});
