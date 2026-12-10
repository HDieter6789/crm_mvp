// German default messages for Zod issues (#25). Installed globally on the
// server via `z.config({ customError: germanZodErrorMap })` in
// src/server/api/trpc.ts. Messages deliberately omit the field name — the
// client prefixes it from the issue path (see src/lib/formatTrpcError.ts),
// e.g. "Schritt 1 – Tag: muss ≥ 0 sein". Messages set explicitly on a schema
// (`.min(1, "…")`) take precedence over this map.

import type { z } from "zod";

type Issue = Parameters<z.core.$ZodErrorMap>[0];

const TYPE_LABELS: Record<string, string> = {
  string: "ein Text",
  number: "eine Zahl",
  int: "eine ganze Zahl",
  boolean: "Ja/Nein",
  date: "ein Datum",
  array: "eine Liste",
  object: "ein Objekt",
  bigint: "eine Zahl",
};

const FORMAT_LABELS: Record<string, string> = {
  email: "keine gültige E-Mail-Adresse",
  url: "keine gültige URL",
  uuid: "keine gültige UUID",
  cuid: "keine gültige ID",
  datetime: "kein gültiger Zeitpunkt",
  date: "kein gültiges Datum",
};

const NUMBER_FORMAT = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 20 });

/** German digit grouping, e.g. 1e12 → "1.000.000.000.000" (#89). */
function num(n: number | bigint): string {
  return typeof n === "number" && !Number.isFinite(n) ? String(n) : NUMBER_FORMAT.format(n);
}

function size(origin: string, n: number | bigint): string {
  if (origin === "string") return `${n} Zeichen`;
  if (origin === "array" || origin === "set") return `${n} ${n === 1 ? "Eintrag" : "Einträge"}`;
  return num(n);
}

export function germanZodMessage(issue: Issue): string | undefined {
  switch (issue.code) {
    case "invalid_type":
      if (issue.input === undefined) return "ist erforderlich";
      return `muss ${TYPE_LABELS[issue.expected] ?? issue.expected} sein`;
    case "too_small": {
      const { origin, minimum, inclusive } = issue;
      if (origin === "string" && minimum === 1) return "darf nicht leer sein";
      if (origin === "string" || origin === "array" || origin === "set") {
        return `muss mindestens ${size(origin, minimum)} haben`;
      }
      return `muss ${inclusive ? "≥" : ">"} ${num(minimum)} sein`;
    }
    case "too_big": {
      const { origin, maximum, inclusive } = issue;
      if (origin === "string" || origin === "array" || origin === "set") {
        return `darf höchstens ${size(origin, maximum)} haben`;
      }
      return `muss ${inclusive ? "≤" : "<"} ${num(maximum)} sein`;
    }
    case "invalid_format":
      return `ist ${FORMAT_LABELS[issue.format] ?? "ungültig formatiert"}`;
    case "invalid_value":
      return issue.values.length === 1
        ? `muss ${JSON.stringify(issue.values[0])} sein`
        : `muss einer der Werte ${issue.values.map(String).join(", ")} sein`;
    case "not_multiple_of":
      return `muss ein Vielfaches von ${num(issue.divisor)} sein`;
    case "unrecognized_keys":
      return `unbekannte Felder: ${issue.keys.join(", ")}`;
    case "invalid_union":
    case "invalid_key":
    case "invalid_element":
      return "ist ungültig";
    default:
      return undefined;
  }
}

export const germanZodErrorMap: z.core.$ZodErrorMap = (issue) => germanZodMessage(issue);
